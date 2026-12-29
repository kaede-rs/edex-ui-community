import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createComponentHarness, modalTerminalWindowSetup, closeAllModals as closeModals } from "./componentMount.mjs";
import { attachFilesystem } from "./filesystemHarness.mjs";
import { waitFor, assertStays } from "./waitFor.mjs";
import { clampLongTimers } from "./fakeTimers.mjs";

let dom;
let bundle;
// WebSocket stubs must not leak into later files (they drive a
// real TerminalServer socket); restore even when a test fails.
const harness = createComponentHarness({
    name: "modal-filesystem",
    entry: ({ component, src }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { Modal } from ${component("modalApi.ts")};`,
        `export { FilesystemState } from ${component("filesystemState.ts")};`,
        `export { writeFile } from ${component("SettingsEditor.svelte")};`,
        `export { default as TerminalClient } from ${component("TerminalClient.svelte")};`,
        `export { default as Clock } from ${component("Clock.svelte")};`,
        `export { default as LocationGlobe } from ${component("LocationGlobe.svelte")};`,
        `export { loadPanelClasses } from ${src("src/renderer/panels.ts")};`,
    ],
    ...modalTerminalWindowSetup,
});

// Explicit timeout: the bundle build is the slow step and must
// not trip a default hook timeout under full-suite load.
before(
    async () => {
        ({ dom, bundle } = await harness.ensure());
    },
    { timeout: 120000 }
);

const closeAllModals = () => closeModals(dom);

test("Modal onclose assigned after construction fires on close and can unmount a child", async () => {
    const { Modal, mount, unmount, flushSync, Clock } = bundle;
    dom.window.settings.clockHours = 24;
    const modal = new Modal({ type: "custom", title: "t", html: "" });
    const modalEl = document.getElementById(`modal_${modal.id}`);
    const clock = flushSync(() => mount(Clock, { target: modalEl, anchor: modalEl.lastElementChild }));
    assert.ok(modalEl.querySelector("#mod_clock"), "child mounted into modal");
    let closed = 0;
    modal.onclose = () => {
        closed++;
        void unmount(clock);
    };
    modal.close();
    await waitFor(() => modalEl.querySelector("#mod_clock") === null, "child unmounted at close");
    assert.equal(closed, 1);
    assert.equal(modalEl.querySelector("#mod_clock"), null, "child unmounted at close");
    await closeAllModals();
});

test("Modal constructor onclose still fires; assignment replaces it via the handle", async () => {
    const { Modal } = bundle;
    let ctorCalls = 0;
    const first = new Modal({ type: "info", title: "t", message: "m" }, () => ctorCalls++);
    first.close();
    assert.equal(ctorCalls, 1);

    let replacedCalls = 0;
    const second = new Modal({ type: "info", title: "t", message: "m" }, () => ctorCalls++);
    second.onclose = () => replacedCalls++;
    second.close();
    assert.equal(ctorCalls, 1, "replaced constructor onclose does not fire");
    assert.equal(replacedCalls, 1);
    await closeAllModals();
});

test("Modal close is idempotent: onclose and denied sound fire once, closed set during blink", async () => {
    const { Modal } = bundle;
    let denied = 0;
    const originalDenied = dom.window.audioManager.denied;
    dom.window.audioManager.denied = { play: () => denied++ };
    try {
        let closedCalls = 0;
        const modal = new Modal({ type: "info", title: "t", message: "m" }, () => closedCalls++);
        assert.equal(modal.closed, false);
        modal.close();
        // Still connected during the 100ms blink, but already
        // closed: async mounters must key off this, not the DOM.
        assert.equal(modal.closed, true);
        assert.ok(document.getElementById(`modal_${modal.id}`), "blink element still connected");
        modal.close();
        modal.close();
        assert.equal(closedCalls, 1, "onclose fires exactly once");
        assert.equal(denied, 1, "denied sound plays exactly once");
        // Focus sweep from another modal must not strip the blink.
        modal.unfocus();
        assert.match(document.getElementById(`modal_${modal.id}`).getAttribute("class"), /blink/);
    } finally {
        dom.window.audioManager.denied = originalDenied;
    }
    await closeAllModals();
});

test("readFS failure keeps the skeleton and a retry recovers", async () => {
    const state = attachFilesystem(bundle);
    const filesContainer = document.getElementById("fs_disp_container");
    let fail = true;
    dom.window.edex.fs.listDir = async () => {
        if (fail) throw new Error("gone");
        return [{ name: "a.txt", path: "/home/a.txt", kind: 2, size: 3, mtimeMs: 0 }];
    };

    assert.equal(await state.readFS("/home"), false);
    assert.equal(state.failed, true);
    assert.equal(state._reading, false, "_reading reset after failure");
    assert.equal(document.getElementById("fs_disp_container"), filesContainer, "skeleton node kept");
    assert.ok(document.getElementById("fs_space_bar"), "space bar kept");
    assert.ok(document.getElementById("fs_disp_error"), "failed display shown");
    assert.equal(document.getElementById("fs_disp_title_dir").innerText, "EXECUTION FAILED");

    fail = false;
    await state.readFS("/home");
    await waitFor(
        () => !document.getElementById("fs_disp_error") && /a\.txt/.test(filesContainer.textContent),
        "recovery renders listing"
    );
    assert.equal(state.failed, false, "retry clears failed");
    assert.equal(state._reading, false);
    assert.equal(document.getElementById("fs_disp_error"), null, "error display replaced");
    assert.match(filesContainer.textContent, /a\.txt/, "listing rendered after recovery");
});

test("failed state restores old layout chrome and recovery undoes all of it", async () => {
    const state = attachFilesystem(bundle);
    state._noTracking = true;
    const title = document.querySelector("section#filesystem > h3.title > p:first-of-type");
    title.textContent = "FILESYSTEM - TRACKING FAILED, RUNNING DETACHED FROM TTY";
    const spaceBar = document.getElementById("fs_space_bar");
    const filesContainer = document.getElementById("fs_disp_container");
    let fail = true;
    dom.window.edex.fs.listDir = async () => {
        if (fail) throw new Error("gone");
        return [{ name: "a.txt", path: "/home/a.txt", kind: 2, size: 3, mtimeMs: 0 }];
    };

    assert.equal(await state.readFS("/home"), false);
    assert.equal(title.textContent, "FILESYSTEM", "title back to plain FILESYSTEM while failed");
    assert.equal(document.getElementById("fs_disp_title_dir").innerText, "EXECUTION FAILED");
    assert.equal(spaceBar.style.display, "none", "space bar hidden while failed");
    assert.equal(filesContainer.style.display, "block", "container out of grid so error is full-width");
    const error = document.getElementById("fs_disp_error");
    assert.ok(error);
    assert.equal(error.style.width, "auto", "error not clipped to a grid cell");
    assert.equal(error.style.height, "auto");
    assert.equal(error.style.overflow, "visible");
    // Cancel the container's top:1.5vh/left:0.35vw so the h2
    // sits at the old full-width position, without row chrome.
    assert.equal(error.style.position, "relative");
    assert.equal(error.style.top, "-1.5vh");
    assert.equal(error.style.left, "-0.35vw");
    assert.equal(error.style.cursor, "default", "no row pointer cursor on the error");
    assert.equal(error.style.animationName, "none", "row :active blink disabled on the error");
    assert.ok(state._detachedRetryTimer, "detached retry scheduled while failed");

    fail = false;
    await state.readFS("/home");
    await waitFor(
        () => !document.getElementById("fs_disp_error") && /a\.txt/.test(filesContainer.textContent),
        "recovery renders listing"
    );
    assert.equal(state.failed, false);
    assert.equal(state._detachedRetryTimer, null, "recovery cancels the detached retry");
    assert.equal(spaceBar.style.display, "", "space bar restored");
    assert.equal(filesContainer.style.display, "", "grid container restored");
    assert.equal(document.getElementById("fs_disp_error"), null, "error node and its inline styles gone");
    assert.equal(
        title.textContent,
        "FILESYSTEM - TRACKING FAILED, RUNNING DETACHED FROM TTY",
        "detached title restored on recovery"
    );
    assert.match(filesContainer.textContent, /a\.txt/);
});

test("fsSize with no matching mount shows the failure display, not a stuck Calculating", async () => {
    const state = attachFilesystem(bundle);
    const text = document.getElementById("sb_text");
    const bar = document.getElementById("sb_bar");
    const originalFsSize = dom.window.si.fsSize;
    try {
        // siProxy's shape-safe fallback on a sysinfo failure.
        dom.window.si.fsSize = async () => [];
        await state.reCalculateDiskUsage("/home");
        await waitFor(() => text.innerHTML === "Could not calculate mountpoint usage.", "failure display");
        assert.equal(text.innerHTML, "Could not calculate mountpoint usage.");
        assert.equal(bar.value, 0);
        assert.equal(bar.getAttribute("aria-valuetext"), "Unavailable");

        // Blocks exist but none contains the path: same display.
        dom.window.si.fsSize = async () => [{ mount: "/elsewhere", use: 10, size: 100, used: 10 }];
        text.textContent = "sentinel";
        await state.reCalculateDiskUsage("/home");
        await waitFor(() => text.innerHTML === "Could not calculate mountpoint usage.", "failure display repainted");
        assert.equal(text.innerHTML, "Could not calculate mountpoint usage.");
        assert.equal(bar.value, 0);
        assert.equal(bar.getAttribute("aria-valuetext"), "Unavailable");

        // A matching mount paints usage again (failure not sticky).
        dom.window.si.fsSize = async () => [{ mount: "/", use: 42.4, size: 100, used: 42 }];
        await state.reCalculateDiskUsage("/home");
        await waitFor(() => /used <strong>42%<\/strong>/.test(text.innerHTML), "usage repainted");
        assert.match(text.innerHTML, /Mount <strong>\/<\/strong> used <strong>42%<\/strong>/);
        assert.equal(bar.value, 42);

        // Rejection keeps the same failure display as before.
        dom.window.si.fsSize = async () => {
            throw new Error("sysinfo down");
        };
        await state.reCalculateDiskUsage("/home");
        await waitFor(
            () => text.innerHTML === "Could not calculate mountpoint usage.",
            "failure display after rejection"
        );
        assert.equal(text.innerHTML, "Could not calculate mountpoint usage.");
        assert.equal(bar.value, 0);
        assert.equal(bar.getAttribute("aria-valuetext"), "Unavailable");
    } finally {
        dom.window.si.fsSize = originalFsSize;
    }
});

test("reCalculateDiskUsage: stale fsSize resolution/rejection does not overwrite the latest path", async () => {
    const state = attachFilesystem(bundle);
    const text = document.getElementById("sb_text");
    const bar = document.getElementById("sb_bar");
    const originalFsSize = dom.window.si.fsSize;
    const blocks = [
        { mount: "/a", use: 10, size: 100, used: 10 },
        { mount: "/b", use: 90, size: 100, used: 90 },
    ];
    try {
        // Two calculations in flight; the newer path resolves
        // first, the older one after — it must not repaint.
        const resolvers = [];
        dom.window.si.fsSize = () => new Promise((resolve) => resolvers.push(resolve));
        void state.reCalculateDiskUsage("/a/dir");
        void state.reCalculateDiskUsage("/b/dir");
        resolvers[1](blocks);
        await waitFor(
            () => /Mount <strong>\/b<\/strong> used <strong>90%<\/strong>/.test(text.innerHTML),
            "latest path painted"
        );
        assert.match(text.innerHTML, /Mount <strong>\/b<\/strong> used <strong>90%<\/strong>/);
        assert.equal(bar.value, 90);
        resolvers[0](blocks);
        await assertStays(() => /used <strong>90%<\/strong>/.test(text.innerHTML), "stale result ignored", 50);
        assert.match(text.innerHTML, /Mount <strong>\/b<\/strong> used <strong>90%<\/strong>/, "stale result ignored");
        assert.equal(bar.value, 90);
        assert.equal(state.fsBlock.mount, "/b");

        // A stale rejection after a newer success must not
        // replace the usage display with the failure text.
        let rejectStale;
        let call = 0;
        dom.window.si.fsSize = () => {
            call++;
            return call === 1
                ? new Promise((_, reject) => {
                      rejectStale = reject;
                  })
                : Promise.resolve(blocks);
        };
        text.textContent = "sentinel";
        void state.reCalculateDiskUsage("/a/dir");
        void state.reCalculateDiskUsage("/b/dir");
        await waitFor(() => /used <strong>90%<\/strong>/.test(text.innerHTML), "newer success painted");
        rejectStale(new Error("sysinfo down"));
        await assertStays(() => /used <strong>90%<\/strong>/.test(text.innerHTML), "stale failure ignored", 50);
        assert.match(text.innerHTML, /used <strong>90%<\/strong>/, "stale failure ignored");
        assert.equal(bar.value, 90);
    } finally {
        dom.window.si.fsSize = originalFsSize;
    }
});

test("readFS during a read queues the latest dir and re-runs for it", async () => {
    const state = attachFilesystem(bundle);
    const listed = [];
    const resolvers = new Map();
    dom.window.edex.fs.listDir = (dir) => {
        listed.push(dir);
        return new Promise((resolve) => resolvers.set(dir, resolve));
    };
    const entry = (name, dir) => [{ name, path: `${dir}/${name}`, kind: 2, size: 1, mtimeMs: 0 }];

    const first = state.readFS("/home");
    // Two cds while /home is still listing: only the latest
    // dir is remembered, neither call is dropped silently.
    assert.equal(await state.readFS("/other"), false);
    assert.equal(await state.readFS("/latest"), false);
    assert.deepEqual(listed, ["/home"]);

    resolvers.get("/home")(entry("home.txt", "/home"));
    await first;
    await waitFor(() => listed.length === 2, "queued latest dir re-runs");
    assert.deepEqual(listed, ["/home", "/latest"], "queued latest dir re-runs, superseded /other never lists");
    assert.equal(state._reading, true, "re-run in flight");

    resolvers.get("/latest")(entry("latest.txt", "/latest"));
    await waitFor(
        () => state._reading === false && /latest\.txt/.test(document.getElementById("fs_disp_container").textContent),
        "latest listing rendered"
    );
    assert.equal(state._reading, false);
    assert.equal(state.dirpath, "/latest");
    assert.match(document.getElementById("fs_disp_container").textContent, /latest\.txt/);
});

test("readFS queued behind a failing read still runs and recovers", async () => {
    const state = attachFilesystem(bundle);
    let rejectFirst;
    dom.window.edex.fs.listDir = (dir) =>
        dir === "/gone"
            ? new Promise((_, reject) => {
                  rejectFirst = reject;
              })
            : Promise.resolve([{ name: "back.txt", path: "/home/back.txt", kind: 2, size: 1, mtimeMs: 0 }]);

    const first = state.readFS("/gone");
    assert.equal(await state.readFS("/home"), false, "queued while the failing read is in flight");
    rejectFirst(new Error("gone"));
    assert.equal(await first, false);
    await waitFor(
        () => state.failed === false && /back\.txt/.test(document.getElementById("fs_disp_container").textContent),
        "queued dir recovers"
    );
    assert.equal(state.failed, false, "queued dir ran after the failure and recovered the panel");
    assert.equal(state.dirpath, "/home");
    assert.match(document.getElementById("fs_disp_container").textContent, /back\.txt/);
});

test("render started before a failure does not paint over the error", async () => {
    const state = attachFilesystem(bundle);
    let resolveIcons;
    dom.window.edex.assets.matchIcons = () =>
        new Promise((resolve) => {
            resolveIcons = resolve;
        });
    try {
        const rendering = state.render([{ name: "race.txt", path: "/home/race.txt", type: "file" }]);
        await waitFor(() => typeof resolveIcons === "function", "render reached icon match");
        state.setFailedState();
        resolveIcons([""]);
        assert.equal(await rendering, false, "superseded render aborts");
        assert.equal(state.failed, true);
        assert.ok(document.getElementById("fs_disp_error"), "error display survives the stale render");
        assert.doesNotMatch(document.getElementById("fs_disp_container").textContent, /race\.txt/);
    } finally {
        dom.window.edex.assets.matchIcons = async (names) => names.map(() => "");
    }
});

test("readDevices started before a failure does not clear it; latest probe wins", async () => {
    const state = attachFilesystem(bundle);
    dom.window.edex.fs.exists = async () => true;
    let resolveBlocks;
    dom.window.si.blockDevices = () =>
        new Promise((resolve) => {
            resolveBlocks = resolve;
        });
    const probing = state.readDevices();
    await waitFor(() => typeof resolveBlocks === "function", "probe in flight");
    state.setFailedState();
    resolveBlocks([{ mount: "/", type: "disk", removable: false, label: "root", name: "sda" }]);
    assert.equal(await probing, false, "stale probe dropped");
    assert.equal(state.failed, true, "failure not cleared by pre-failure probe");
    assert.ok(document.getElementById("fs_disp_error"));

    // Overlapping probes: the later start wins even if the
    // earlier one resolves last.
    const resolvers = [];
    dom.window.si.blockDevices = () =>
        new Promise((resolve) => {
            resolvers.push(resolve);
        });
    const first = state.readDevices();
    const second = state.readDevices();
    resolvers[1]([{ mount: "/data", type: "disk", removable: false, label: "data", name: "sdb" }]);
    await second;
    await waitFor(
        () => state.failed === false && /data/.test(document.getElementById("fs_disp_container").textContent),
        "disk view recovers"
    );
    assert.equal(state.failed, false, "disk view recovers from failed state");
    assert.match(document.getElementById("fs_disp_container").textContent, /data/);
    assert.equal(document.getElementById("fs_space_bar").style.display, "", "space bar restored by disk view");
    resolvers[0]([]);
    assert.equal(await first, false, "earlier probe resolving last is dropped");
    await assertStays(
        () => /data/.test(document.getElementById("fs_disp_container").textContent),
        "disk view not overwritten",
        50
    );
    assert.match(document.getElementById("fs_disp_container").textContent, /data/, "disk view not overwritten");
});

test("readDevices normalizes Windows drive mounts from systeminformation (C: -> C:\\)", async () => {
    const state = attachFilesystem(bundle);
    const existsCalls = [];
    dom.window.edex.fs.exists = async (mount) => {
        existsCalls.push(mount);
        return true;
    };
    // si blockDevices shape on Windows: mount is the bare drive
    // letter, unmounted devices report "".
    dom.window.si.blockDevices = async () => [
        { mount: "C:", type: "disk", removable: false, label: "", name: "sda" },
        { mount: "D:", type: "disk", removable: true, label: "Data", name: "sdb" },
        { mount: "", type: "disk", removable: false, label: "", name: "sdc" },
        { mount: "E:relative", type: "disk", removable: false, label: "", name: "sdd" },
    ];
    dom.window.edexAppInfo.platform = "win32";
    try {
        await state.readDevices();
        await waitFor(() => existsCalls.length === 2 && state._renderedList.length === 2, "drive mounts rendered");
    } finally {
        dom.window.edexAppInfo.platform = "linux";
    }
    assert.deepEqual(existsCalls, ["C:\\", "D:\\"], "exists checked against drive roots");
    assert.deepEqual(
        state._renderedList.map((entry) => entry.path),
        ["C:\\", "D:\\"]
    );
    assert.match(document.getElementById("fs_disp_container").textContent, /C:\\ \(sda\)/);
    assert.match(document.getElementById("fs_disp_container").textContent, /Data \(sdb\)/);
});

test("two file editors save their own text to their own file", async () => {
    const state = attachFilesystem(bundle);
    state.cwd = [
        { name: "a.txt", path: "/home/a.txt", type: "file" },
        { name: "b.txt", path: "/home/b.txt", type: "file" },
    ];
    const writes = [];
    dom.window.edex.fs.lookupMime = async () => "text/plain";
    dom.window.edex.fs.getMimeCharset = async () => "UTF-8";
    dom.window.edex.fs.readFile = async (filePath) => (filePath.endsWith("a.txt") ? "AAA" : "BBB");
    dom.window.edex.fs.writeFile = async (filePath, content) => writes.push([filePath, content]);

    await state.openFile(0);
    await state.openFile(1);
    const textareas = [...document.querySelectorAll("textarea")];
    assert.equal(textareas.length, 2);
    assert.deepEqual(
        textareas.map((textarea) => textarea.value),
        ["AAA", "BBB"]
    );
    textareas[1].value = "BBB-edited";
    const secondModal = textareas[1].closest(".modal_popup");
    const saveButton = [...secondModal.querySelectorAll("button")].find(
        (button) => button.textContent === "Save to Disk"
    );
    saveButton.click();
    await waitFor(() => writes.length === 1, "editor saved");
    assert.deepEqual(writes, [["/home/b.txt", "BBB-edited"]]);
    assert.match(secondModal.textContent, /File saved\./);
    const firstModal = textareas[0].closest(".modal_popup");
    assert.doesNotMatch(firstModal.textContent, /File saved\./, "status goes to the saving modal only");
    await closeAllModals();
});

test("file load failure opens no editor", async () => {
    const state = attachFilesystem(bundle);
    state.cwd = [{ name: "a.txt", path: "/home/a.txt", type: "file" }];
    dom.window.edex.fs.lookupMime = async () => "text/plain";
    dom.window.edex.fs.getMimeCharset = async () => "UTF-8";
    dom.window.edex.fs.readFile = async () => {
        throw new Error("unreadable");
    };
    await state.openFile(0);
    assert.equal(document.querySelectorAll("textarea").length, 0, "no editor with undefined contents");
    assert.match(document.body.textContent, /Failed to load file/);
    await closeAllModals();
});

test("disk view: two devices on one mount render as two rows", async () => {
    const state = attachFilesystem(bundle);
    await state.render(
        [
            { name: "Alpha (sda)", type: "disk", path: "/mnt/shared" },
            { name: "Beta (sdb)", type: "disk", path: "/mnt/shared" },
        ],
        true
    );
    const container = document.getElementById("fs_disp_container");
    assert.equal(container.childNodes.length, 2, "duplicate mount rows do not collapse");
    assert.match(container.textContent, /Alpha/);
    assert.match(container.textContent, /Beta/);
});

test("stale render does not prune or merge icons over the newer listing", async () => {
    const state = attachFilesystem(bundle);
    const icon = { width: 24, height: 24, svg: "<path/>" };
    state.icons = { "icon-b": icon, file: icon, dir: icon, other: icon, disk: icon };
    let resolveStaleIcons;
    let staleFetchStarted = false;
    const realMatchIcons = dom.window.edex.assets.matchIcons;
    const realGetIcons = dom.window.edex.assets.getIcons;
    dom.window.edex.assets.matchIcons = async (names) => names.map((name) => (name === "a.txt" ? "icon-a" : "icon-b"));
    dom.window.edex.assets.getIcons = (names) => {
        if (names.includes("icon-a")) {
            staleFetchStarted = true;
            return new Promise((resolve) => {
                resolveStaleIcons = () => resolve({ "icon-a": icon });
            });
        }
        return Promise.resolve(Object.fromEntries(names.map((name) => [name, icon])));
    };
    try {
        const stale = state.render([{ name: "a.txt", path: "/home/a.txt", type: "file", category: "file" }]);
        await waitFor(() => staleFetchStarted, "stale render reached icon fetch");
        await state.render([{ name: "b.txt", path: "/home/b.txt", type: "file", category: "file" }]);
        // Fill past the icon cache cap with icon-b oldest: a stale
        // prune (keeping only a.txt's icons) would evict icon-b.
        for (let i = 0; i < 300; i++) state.icons[`dummy-${i}`] = icon;
        resolveStaleIcons();
        assert.equal(await stale, false, "stale render aborted");
        assert.ok(state.icons["icon-b"], "newer listing's icon not pruned by stale render");
        assert.equal(state.icons["icon-a"], undefined, "stale icons not merged");
        assert.deepEqual(state._iconNamesCache.names, ["b.txt"], "icon-name cache still the newer listing's");
    } finally {
        dom.window.edex.assets.matchIcons = realMatchIcons;
        dom.window.edex.assets.getIcons = realGetIcons;
    }
});

test("globe: ONLINE return clears OFFLINE overlay even when geo lookup fails", async () => {
    const w = dom.window;
    const previousMods = w.mods;
    const previousTheme = w.theme;
    w.theme = { ...previousTheme, colors: { light_black: "#000" }, globe: {}, cssvars: { font_main: "monospace" } };
    w.mods = { netstat: { offline: true, ipinfo: null } };
    // ENCOM present: no vendor script load (its failure would be an
    // unhandled rejection once unmount clears the build timer).
    const previousEncom = w.ENCOM;
    w.ENCOM = {};
    const target = document.createElement("div");
    document.body.appendChild(target);
    const globe = bundle.flushSync(() => bundle.mount(bundle.LocationGlobe, { target }));
    try {
        const api = w.mods.globe;
        assert.ok(api, "globe api published");
        api.updateLoc();
        assert.equal(document.getElementById("mod_globe").getAttribute("class"), "offline");
        // Back online but no geo record: overlay must clear now,
        // header falls back to UNKNOWN.
        w.mods.netstat.offline = false;
        api.updateLoc();
        assert.equal(document.getElementById("mod_globe").getAttribute("class"), "", "overlay cleared on ONLINE");
        await waitFor(
            () => document.querySelector(".mod_globe_headerInfo").innerText === "UNKNOWN",
            "header UNKNOWN after geo failure"
        );
        assert.equal(document.getElementById("mod_globe").getAttribute("class"), "", "overlay stays cleared");
    } finally {
        await bundle.unmount(globe);
        target.remove();
        w.mods = previousMods;
        w.theme = previousTheme;
        if (previousEncom === undefined) delete w.ENCOM;
        else w.ENCOM = previousEncom;
    }
});

test("globe: encom load failure retries; offline during lookup/list revives no pins", { timeout: 60000 }, async () => {
    const w = dom.window;
    const previousMods = w.mods;
    const previousTheme = w.theme;
    const previousEncom = w.ENCOM;
    const previousFetch = globalThis.fetch;
    const previousSi = w.si;
    w.theme = { ...previousTheme, colors: { light_black: "#000" }, globe: {}, cssvars: { font_main: "monospace" } };
    w.audioManager.scan = { play() {} };
    // Pin lookups are GeoIP opt-in only; this test exercises them.
    const previousGeoIpLookup = w.settings.geoIpLookup;
    w.settings.geoIpLookup = true;
    delete w.ENCOM;
    globalThis.fetch = async () => ({ json: async () => ({ tiles: [] }) });
    let pinCount = 0;
    class FakeGlobe {
        constructor() {
            this.domElement = document.createElement("div");
            this.markers = [];
            this.pins = [];
            this.camera = { aspect: 1, updateProjectionMatrix() {} };
            this.renderer = { setSize() {} };
        }
        init(_color, callback) {
            callback();
        }
        tick() {}
        addPin() {
            pinCount++;
            const pin = { remove() {} };
            this.pins.push(pin);
            return pin;
        }
        addMarker() {
            const marker = { remove() {} };
            this.markers.push(marker);
            return marker;
        }
        addConstellation() {}
    }
    let geoCalls = 0;
    let releaseGeo;
    w.mods = {
        netstat: {
            offline: true,
            ipinfo: null,
            geoLookup: () => {
                geoCalls++;
                return new Promise((resolve) => {
                    releaseGeo = () => resolve({ latitude: 35, longitude: 139 });
                });
            },
        },
    };
    // Capture lazy script loads: first encom attempt fails, the
    // build retry must append a fresh script (loader eviction),
    // not re-await a cached rejection.
    const scripts = [];
    const head = document.head;
    const realAppend = head.appendChild.bind(head);
    head.appendChild = (node) => {
        if (node.tagName === "SCRIPT") {
            scripts.push(node);
            return node;
        }
        return realAppend(node);
    };
    const target = document.createElement("div");
    document.body.appendChild(target);
    // FakeGlobe needs a WebGL context to exist: happy-dom
    // returns null, which now (correctly) disables the globe.
    const canvasProto = w.HTMLCanvasElement.prototype;
    const realGetContext = canvasProto.getContext;
    canvasProto.getContext = () => ({ getExtension: () => ({ loseContext() {} }) });
    // Build (2000ms), retry (3000ms) and updater (4000ms)
    // delays are asserted as scheduled, not waited out; the
    // 10s script-load timeout and poll intervals stay real.
    const timers = clampLongTimers(2000, 4000);
    const globe = bundle.flushSync(() => bundle.mount(bundle.LocationGlobe, { target }));
    try {
        const api = w.mods.globe;
        assert.ok(api, "globe api published");
        await waitFor(() => scripts.length === 1, "first encom load attempt");
        scripts[0].onerror(new Error("vendor script failed"));
        await waitFor(() => scripts.length === 2, "encom load retried after failure");
        assert.ok(timers.clamped.includes(2000), "initial build delay scheduled");
        assert.ok(timers.clamped.includes(3000), "retry delay scheduled");
        w.ENCOM = { Globe: FakeGlobe };
        scripts[1].onload(new w.Event("load"));
        await waitFor(() => api.globe, "globe built after encom retry");

        // addConn lookup resolving after OFFLINE paints: no pin.
        w.mods.netstat.offline = false;
        const adding = api.addConn("203.0.113.9");
        await waitFor(() => geoCalls === 1, "geo lookup in flight");
        w.mods.netstat.offline = true;
        api.updateLoc();
        releaseGeo();
        await adding;
        assert.equal(pinCount, 0, "pin not revived during OFFLINE");
        assert.equal(api.conns.length, 0);

        // networkConnections resolving after OFFLINE: no lookup,
        // no pins. Rejection is swallowed (next poll retries).
        let releaseList;
        w.si = {
            ...previousSi,
            networkConnections: () =>
                new Promise((resolve) => {
                    releaseList = () => resolve([{ peeraddress: "203.0.113.9", state: "ESTABLISHED" }]);
                }),
        };
        w.mods.netstat.offline = false;
        api.updateConns();
        await waitFor(() => typeof releaseList === "function", "connection list in flight");
        w.mods.netstat.offline = true;
        api.updateLoc();
        releaseList();
        await assertStays(() => geoCalls === 1 && pinCount === 0, "stale list revives nothing", 50);

        let rejectCalls = 0;
        w.si.networkConnections = async () => {
            rejectCalls++;
            throw new Error("si down");
        };
        w.mods.netstat.offline = false;
        api.updateConns();
        await waitFor(() => rejectCalls >= 1, "rejecting list called");
        await assertStays(() => pinCount === 0, "rejection handled, no pins", 50);
    } finally {
        timers.restore();
        canvasProto.getContext = realGetContext;
        head.appendChild = realAppend;
        await bundle.unmount(globe);
        target.remove();
        w.mods = previousMods;
        w.theme = previousTheme;
        w.settings.geoIpLookup = previousGeoIpLookup;
        w.si = previousSi;
        globalThis.fetch = previousFetch;
        if (previousEncom === undefined) delete w.ENCOM;
        else w.ENCOM = previousEncom;
    }
});

test("globe: no WebGL context degrades to WORLD VIEW UNAVAILABLE, never an error log", async () => {
    const w = dom.window;
    const previousMods = w.mods;
    const previousTheme = w.theme;
    const previousEncom = w.ENCOM;
    const previousFetch = globalThis.fetch;
    const previousLog = w.edex.log;
    w.theme = { ...previousTheme, colors: { light_black: "#000" }, globe: {}, cssvars: { font_main: "monospace" } };
    w.mods = { netstat: { offline: true, ipinfo: null } };
    const canvasProto = w.HTMLCanvasElement.prototype;
    const realGetContext = canvasProto.getContext;
    // Windows CI: CEF WebGL context creation returns null and
    // ENCOM dereferenced it (getExtension on null), failing
    // smoke as a renderer error. Both the probe-null path and
    // a constructor still hitting the null context must land
    // on the unavailable fallback with warn logs only.
    const scenarios = [
        {
            webgl: false,
            globeClass: class {
                constructor() {
                    throw new Error("must not construct");
                }
            },
        },
        {
            webgl: true,
            globeClass: class {
                constructor() {
                    throw new TypeError("Cannot read properties of null (reading 'getExtension')");
                }
            },
        },
    ];
    try {
        for (const { webgl, globeClass } of scenarios) {
            const logs = [];
            w.edex.log = { log: (type, message) => logs.push([type, message]) };
            let constructions = 0;
            w.ENCOM = {
                Globe: class extends globeClass {
                    constructor(...args) {
                        constructions++;
                        super(...args);
                    }
                },
            };
            let fetches = 0;
            globalThis.fetch = async () => {
                fetches++;
                return { json: async () => ({ tiles: [] }) };
            };
            canvasProto.getContext = webgl ? () => ({ getExtension: () => ({ loseContext() {} }) }) : () => null;
            const target = document.createElement("div");
            document.body.appendChild(target);
            const timers = clampLongTimers(2000, 4000);
            const globe = bundle.flushSync(() => bundle.mount(bundle.LocationGlobe, { target }));
            try {
                await waitFor(
                    () =>
                        target.querySelector("#mod_globe_canvas_placeholder span")?.textContent ===
                        "WORLD VIEW UNAVAILABLE",
                    "unavailable fallback after retry"
                );
                assert.equal(w.mods.globe.globe, undefined, "no globe built without WebGL");
                if (!webgl) {
                    assert.equal(constructions, 0, "ENCOM never constructed without a context");
                    assert.equal(fetches, 0, "grid.json not fetched without a context");
                }
                assert.ok(logs.length > 0, "unavailability is logged");
                for (const [type, message] of logs) {
                    assert.equal(type, "warn", `warn only, got ${type}: ${message}`);
                    assert.doesNotMatch(message, /TypeError|getExtension/, "no renderer-error text in the log");
                }
            } finally {
                timers.restore();
                await bundle.unmount(globe);
                target.remove();
            }
        }
    } finally {
        canvasProto.getContext = realGetContext;
        w.edex.log = previousLog;
        w.mods = previousMods;
        w.theme = previousTheme;
        globalThis.fetch = previousFetch;
        if (previousEncom === undefined) delete w.ENCOM;
        else w.ENCOM = previousEncom;
    }
});

test(
    "loadPanelClasses: failed panel CSS retries on next call, loaded sheets stay cached",
    { timeout: 60000 },
    async () => {
        const links = [];
        const head = document.head;
        const realAppend = head.appendChild.bind(head);
        head.appendChild = (node) => {
            if (node.tagName === "LINK") {
                links.push(node);
                return node;
            }
            return realAppend(node);
        };
        try {
            const first = bundle.loadPanelClasses();
            assert.ok(links.length > 1, "panel sheets appended");
            const failed = links[0];
            for (const link of links.slice(1)) link.onload();
            failed.onerror();
            const results = await first; // resolves: boot never gated on CSS
            assert.equal(results.filter((ok) => !ok).length, 1, "one sheet reported failed");

            const before = links.length;
            const second = bundle.loadPanelClasses();
            assert.equal(links.length, before + 1, "only the failed sheet is retried");
            assert.equal(links.at(-1).href, failed.href);
            links.at(-1).onload();
            assert.ok(
                (await second).every((ok) => ok),
                "retry loads every sheet"
            );

            await bundle.loadPanelClasses();
            assert.equal(links.length, before + 1, "all loaded: aggregate stays cached");
        } finally {
            head.appendChild = realAppend;
        }
    }
);
