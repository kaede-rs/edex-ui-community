// Renderer round 14: unsaved-editor discard confirmation,
// reconnect notice, stale panel values after repeated failures,
// RAM invariant relaxation, keyboard region/Enter/modifier a11y,
// row heading semantics, toplist sort button, media name/play
// failure, full-text titles, settings CSS failure, update modal
// focus, hidden-filesystem hint, disrupted portrait guard,
// extracted entry sort.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createComponentHarness, stubEscapeHtml, closeAllModals } from "./componentMount.mjs";
import { attachFilesystem } from "./filesystemHarness.mjs";
import { waitFor } from "./waitFor.mjs";

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
const theme = (name) => JSON.parse(read(`src/assets/themes/${name}.json`));
const MOUNT_TIMEOUT = { timeout: 60000 };

let dom;
let bundle;
let mountInto;
let unmountInto;
const harness = createComponentHarness({
    name: "renderer-round14",
    stubLazyScripts: true,
    entry: ({ component, src }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { default as RamWatcher } from ${component("RamWatcher.svelte")};`,
        `export { default as Sysinfo } from ${component("Sysinfo.svelte")};`,
        `export { default as Conninfo } from ${component("Conninfo.svelte")};`,
        `export { default as Cpuinfo } from ${component("Cpuinfo.svelte")};`,
        `export { default as HardwareInspector } from ${component("HardwareInspector.svelte")};`,
        `export { default as Keyboard } from ${component("Keyboard.svelte")};`,
        `export { default as MediaPlayer } from ${component("MediaPlayer.svelte")};`,
        `export { default as Toplist } from ${component("Toplist.svelte")};`,
        `export { FilesystemState } from ${component("filesystemState.ts")};`,
        `export { cycleFocusRegion } from ${src("src/renderer/appShortcut.ts")};`,
        `export { UpdateChecker } from ${src("src/renderer/updateChecker.ts")};`,
        `export { runtime } from ${src("src/renderer/context.ts")};`,
        `import ${src("src/renderer/panels.ts")};`,
    ],
    setup(w) {
        w.settings = {
            iface: false,
            externalIpLookup: true,
            pingAddr: "1.1.1.1",
            keyboard: "en-US",
            theme: "tron",
            monitor: 0,
            shell: "/bin/bash",
            shellArgs: "",
            cwd: "/home",
            env: "",
            username: "user",
            termFontSize: 15,
            audio: true,
            audioVolume: 1,
            disableFeedbackAudio: false,
            clockHours: 24,
            port: 3000,
            nointro: false,
            nocursor: false,
            allowWindowed: true,
            keepGeometry: false,
            excludeThreadsFromToplist: false,
            hideDotfiles: false,
            fsListView: false,
            experimentalGlobeFeatures: false,
            experimentalFeatures: false,
            geoIpLookup: false,
            maxmindAccountId: "",
            maxmindLicenseKey: "",
        };
        w.theme = { r: 170, g: 207, b: 209, colors: { light_black: "#05080d" }, terminal: {} };
        w.mods = { netstat: { iface: "eth0", offline: false }, globe: { addTemporaryConnectedMarker() {} } };
        w.edexState = { skipAnimation: true };
        w.edexAppInfo = { platform: "linux", version: "4.0.0" };
        w.edexPaths = { userData: "/data", themesDir: "/data/themes", keyboardsDir: "/data/keyboards" };
        w.audioManager = Object.fromEntries(
            [
                "stdin",
                "stdout",
                "granted",
                "denied",
                "alarm",
                "error",
                "info",
                "keyboard",
                "panels",
                "scan",
                "theme",
                "folder",
                "expand",
            ].map((name) => [name, { play() {} }])
        );
        stubEscapeHtml(w);
        w._delay = async () => {};
        w.shortcuts = [];
        w.term = [{ term: { focus() {} }, cwd: "/home", write() {}, writelr() {} }];
        w.currentTerm = 0;
        w.keyboard = { detach() {}, attach() {}, container: { dataset: {} } };
        w.si = {
            networkInterfaces: async () => [
                { iface: "eth0", operstate: "up", internal: false, ip4: "192.168.1.2", mac: "aa:bb" },
            ],
            fsSize: async () => [],
            blockDevices: async () => [],
        };
        w.edex = {
            assets: {
                listKeyboards: async () => ["en-US"],
                listThemes: async () => ["tron"],
                getIcons: async (names) =>
                    Object.fromEntries(names.map((name) => [name, { width: 24, height: 24, svg: "<path/>" }])),
                matchIcons: async (names) => names.map(() => ""),
            },
            app: { getAllDisplays: async () => [{}], relaunch() {}, quit() {}, getUptime: async () => 90061 },
            fs: {
                mediaUrl: async () => "http://127.0.0.1:9/media?token=x",
                onFsChanged: () => () => {},
                watchDir() {},
                unwatch() {},
                listDir: async () => [],
            },
            log: { log() {} },
            settings: { saveSettings: async () => {} },
            shell: { openPath: async () => "", openExternal: async () => {} },
            window: { minimize: async () => {} },
            update: { checkForUpdate: async () => ({ status: "latest" }) },
        };
    },
});

before(
    async () => {
        ({ dom, bundle, mountInto, unmountInto } = await harness.ensure());
        bundle.runtime.appInfo = { version: "4.0.0", platform: "linux" };
    },
    { timeout: 120000 }
);

const modalButton = (modalEl, label) =>
    [...modalEl.querySelectorAll("button")].find((button) => button.textContent === label);

// Runs first: panel CSS success is cached per bundle afterwards,
// so the failure path must be exercised before any settings open.
test("settings: panel CSS failure shows an error instead of opening silently", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    const head = document.head;
    const realAppend = head.appendChild.bind(head);
    head.appendChild = (node) => {
        if (node.tagName === "LINK") {
            queueMicrotask(() => node.onerror?.(new w.Event("error")));
            return node;
        }
        return realAppend(node);
    };
    try {
        await w.openSettings();
    } finally {
        head.appendChild = realAppend;
    }
    bundle.flushSync(() => {});
    const modals = [...document.querySelectorAll(".modal_popup")];
    assert.equal(modals.length, 1, "one error modal");
    assert.match(modals[0].textContent, /panel styles failed/i);
    assert.equal(document.getElementById("settingsEditor"), null, "editor did not open");
    await closeAllModals(dom);
});

test("file editor: Escape/Close with unsaved changes asks before discarding", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    const state = attachFilesystem(bundle);
    state.cwd = [{ name: "a.txt", path: "/home/a.txt", type: "file" }];
    w.edex.fs.lookupMime = async () => "text/plain";
    w.edex.fs.getMimeCharset = async () => "UTF-8";
    w.edex.fs.readFile = async () => "AAA";
    w.edex.fs.writeFile = async () => {};
    w.keyboard = { detach() {}, attach() {} };
    await state.openFile(0);
    const textarea = document.querySelector("textarea");
    assert.ok(textarea, "editor open");
    const editorModal = textarea.closest(".modal_popup");

    // Clean close needs no confirmation: reopen after.
    textarea.value = "edited";
    textarea.dispatchEvent(new w.Event("input", { bubbles: true }));
    textarea.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    bundle.flushSync(() => {});
    let modals = [...document.querySelectorAll(".modal_popup")];
    assert.equal(modals.length, 2, "discard confirmation stacked over the editor");
    const confirm = modals.find((modal) => modal !== editorModal);
    assert.match(confirm.textContent, /unsaved/i);
    // Keep editing: confirmation closes, editor and text survive.
    modalButton(confirm, "Keep editing").click();
    await waitFor(() => document.querySelectorAll(".modal_popup").length === 1, "confirmation closed");
    assert.equal(textarea.value, "edited");

    // Close button asks too; Discard drops the editor.
    modalButton(editorModal, "Close").click();
    bundle.flushSync(() => {});
    modals = [...document.querySelectorAll(".modal_popup")];
    assert.equal(modals.length, 2, "Close also confirms");
    modalButton(
        modals.find((modal) => modal !== editorModal),
        "Discard changes"
    ).click();
    await waitFor(() => document.querySelectorAll(".modal_popup").length === 0, "editor discarded");

    // Unmodified editor closes straight away.
    await state.openFile(0);
    const clean = document.querySelector("textarea");
    clean.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await waitFor(() => document.querySelectorAll(".modal_popup").length === 0, "clean editor closed at once");
    state.destroy();
    document.body.replaceChildren();
});

test("settings editor: dirty close asks, saved close does not", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    w.keyboard = { detach() {}, attach() {} };
    await w.openSettings();
    bundle.flushSync(() => {});
    const shell = document.getElementById("settingsEditor-shell");
    assert.ok(shell, "settings editor open");
    const editorModal = shell.closest(".modal_popup");
    shell.value = "/bin/zsh";
    shell.dispatchEvent(new w.Event("input", { bubbles: true }));
    modalButton(editorModal, "Close").click();
    bundle.flushSync(() => {});
    const modals = [...document.querySelectorAll(".modal_popup")];
    assert.equal(modals.length, 2, "discard confirmation over settings");
    modalButton(
        modals.find((modal) => modal !== editorModal),
        "Keep editing"
    ).click();
    await waitFor(() => document.querySelectorAll(".modal_popup").length === 1, "confirmation closed");

    // Save, then close: no confirmation for the saved values.
    modalButton(editorModal, "Save to Disk").click();
    await waitFor(
        () => document.getElementById("settingsEditorStatus")?.textContent.includes("New values written"),
        "settings saved"
    );
    modalButton(editorModal, "Close").click();
    await waitFor(() => document.querySelectorAll(".modal_popup").length === 0, "saved settings closed at once");
});

test(
    "RamWatcher: free+used != total still renders; GiB divisor exact; stale after repeats",
    MOUNT_TIMEOUT,
    async () => {
        const w = dom.window;
        const GiB = 1073741824;
        let fail = false;
        w.si.mem = async () => {
            if (fail) throw new Error("si down");
            // free+used (5+9) != total (16): must not throw the frame away.
            return {
                free: 5 * GiB,
                used: 9 * GiB,
                total: 16 * GiB,
                active: 8 * GiB,
                available: 10 * GiB,
                swapused: 1 * GiB,
                swaptotal: 4 * GiB,
            };
        };
        const mounted = mountInto(bundle.RamWatcher, {});
        try {
            await waitFor(
                () => mounted.target.querySelector("#mod_ramwatcher_info")?.textContent.includes("USING 8"),
                "ram values rendered"
            );
            assert.equal(mounted.target.querySelector("#mod_ramwatcher_info").textContent, "USING 8 OUT OF 16 GiB");
            // Two failures keep the last frame; the third marks it stale.
            fail = true;
            mounted.instance.updateInfo();
            await new Promise((resolve) => setTimeout(resolve, 20));
            mounted.instance.updateInfo();
            await new Promise((resolve) => setTimeout(resolve, 20));
            assert.match(mounted.target.querySelector("#mod_ramwatcher_info").textContent, /USING 8/);
            mounted.instance.updateInfo();
            await waitFor(
                () => mounted.target.querySelector("#mod_ramwatcher_info").textContent === "UNAVAILABLE",
                "stale ram marked unavailable"
            );
            // Recovery restores values.
            fail = false;
            mounted.instance.updateInfo();
            await waitFor(
                () => mounted.target.querySelector("#mod_ramwatcher_info").textContent.includes("USING 8"),
                "ram recovered"
            );
        } finally {
            await unmountInto(mounted);
        }
    }
);

test("Sysinfo/Conninfo/Cpuinfo: repeated failures replace stale values with placeholders", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    // Sysinfo battery + uptime.
    let batteryFail = false;
    w.si.battery = async () => {
        if (batteryFail) throw new Error("down");
        return { hasBattery: true, isCharging: false, acConnected: false, percent: 55 };
    };
    let uptimeFail = false;
    w.edex.app.getUptime = async () => {
        if (uptimeFail) throw new Error("down");
        return 90061;
    };
    const sysinfo = mountInto(bundle.Sysinfo, {});
    try {
        await waitFor(() => sysinfo.target.textContent.includes("55%"), "battery shown");
        batteryFail = true;
        uptimeFail = true;
        for (let i = 0; i < 3; i++) {
            await sysinfo.instance.updateBattery();
            await sysinfo.instance.updateUptime();
        }
        bundle.flushSync(() => {});
        assert.ok(!sysinfo.target.textContent.includes("55%"), "stale battery replaced");
        assert.ok(!sysinfo.target.textContent.includes("01d"), "stale uptime replaced");
    } finally {
        await unmountInto(sysinfo);
    }

    // Conninfo network stats (smoothie stubbed by the harness script stub).
    w.TimeSeries = class {
        append() {}
    };
    w.SmoothieChart = class {
        addTimeSeries() {}
        streamTo() {}
        stop() {}
    };
    let netFail = false;
    w.si.networkStats = async () => {
        if (netFail) throw new Error("down");
        return [{ tx_sec: 125000, rx_sec: 250000, tx_bytes: 1000, rx_bytes: 2000 }];
    };
    const conninfo = mountInto(bundle.Conninfo, {});
    try {
        await waitFor(() => conninfo.target.textContent.includes("UP 1.00"), "traffic shown");
        netFail = true;
        for (let i = 0; i < 3; i++) {
            conninfo.instance.updateInfo();
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        bundle.flushSync(() => {});
        assert.match(conninfo.target.textContent, /UNAVAILABLE/, "stale traffic marked");
        assert.ok(!conninfo.target.textContent.includes("UP 1.00"), "old rates gone");
    } finally {
        await unmountInto(conninfo);
    }

    // Cpuinfo load/speed/tasks (init needs cpu() + smoothie).
    w.si.cpu = async () => ({ cores: 4, manufacturer: "Acme ", brand: "SuperChip 9000 Ultra Edition X" });
    let cpuFail = false;
    w.si.currentLoad = async () => {
        if (cpuFail) throw new Error("down");
        return { cpus: [{ load: 10 }, { load: 20 }, { load: 30 }, { load: 40 }] };
    };
    w.si.cpuCurrentSpeed = async () => {
        if (cpuFail) throw new Error("down");
        return { avg: 3.5, max: 4.5 };
    };
    w.si.processesCount = async () => {
        if (cpuFail) throw new Error("down");
        return { all: 123 };
    };
    w.si.cpuTemperature = async () => ({ max: 60 });
    const cpuinfo = mountInto(bundle.Cpuinfo, {});
    try {
        await waitFor(() => cpuinfo.target.textContent.includes("Avg. 15%"), "cpu load shown");
        assert.ok(cpuinfo.target.textContent.includes("123"), "tasks shown");
        // Full CPU name in the title, truncated text on screen.
        const nameEl = cpuinfo.target.querySelector("h2 i");
        assert.equal(nameEl.getAttribute("title"), "Acme SuperChip 9000 Ultra Edition X");
        cpuFail = true;
        for (let i = 0; i < 3; i++) {
            cpuinfo.instance.updateCPUload();
            cpuinfo.instance.updateCPUspeed();
            cpuinfo.instance.updateCPUtasks();
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        bundle.flushSync(() => {});
        assert.ok(!cpuinfo.target.textContent.includes("Avg. 15%"), "stale load replaced");
        assert.match(cpuinfo.target.textContent, /Avg\. --%/);
        assert.ok(!cpuinfo.target.textContent.includes("3.5GHz"), "stale speed replaced");
        assert.ok(!cpuinfo.target.textContent.includes("123"), "stale tasks replaced");
    } finally {
        await unmountInto(cpuinfo);
    }
});

test("HardwareInspector: title carries the full string, text stays trimmed", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    w.si.system = async () => ({
        manufacturer: "Acme Corporation International",
        model: "Acme RoadRunner 9000 Deluxe",
    });
    w.si.chassis = async () => ({ type: "Laptop" });
    const mounted = mountInto(bundle.HardwareInspector, {});
    try {
        await waitFor(
            () =>
                mounted.target.querySelector("#mod_hardwareInspector_manufacturer")?.textContent === "Acme Corporation",
            "trimmed manufacturer shown"
        );
        assert.equal(
            mounted.target.querySelector("#mod_hardwareInspector_manufacturer").getAttribute("title"),
            "Acme Corporation International"
        );
        assert.equal(
            mounted.target.querySelector("#mod_hardwareInspector_model").getAttribute("title"),
            "Acme RoadRunner 9000 Deluxe"
        );
    } finally {
        await unmountInto(mounted);
    }
});

test("keyboard: split Enter is one button; physical modifier syncs aria-pressed", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    w.term = [{ term: { focus() {} }, cwd: "/home", write() {}, writelr() {} }];
    w.currentTerm = 0;
    const layout = {
        row_1: [
            { name: "A", cmd: "a" },
            { name: "ENTER", cmd: "\r" },
        ],
        row_2: [
            { name: "CTRL", cmd: "ESCAPED|-- CTRL: LEFT" },
            { name: "CTRL", cmd: "ESCAPED|-- CTRL: RIGHT" },
            { name: "ENTER", cmd: "\r" },
        ],
    };
    const mounted = mountInto(bundle.Keyboard, { layout, initialStyle: "" });
    try {
        const enters = [...mounted.target.querySelectorAll(".keyboard_enter")];
        assert.equal(enters.length, 2, "both visual halves render");
        const enterButtons = enters.filter((el) => el.getAttribute("role") === "button");
        assert.equal(enterButtons.length, 1, "one Enter button in the a11y tree");
        assert.equal(enters[1].getAttribute("aria-hidden"), "true");
        assert.equal(enters[1].tabIndex, -1);
        // Arrow navigation skips the decorative half.
        enterButtons[0].focus();
        enterButtons[0].dispatchEvent(new w.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        assert.notEqual(document.activeElement, enters[1], "arrows never land on the duplicate Enter");

        // Physical Ctrl press lights both on-screen Ctrl keys.
        const ctrls = [...mounted.target.querySelectorAll(".keyboard_key")].filter((el) =>
            (el.dataset.cmd ?? "").includes("CTRL")
        );
        document.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Control", code: "ControlLeft", bubbles: true }));
        assert.deepEqual(
            ctrls.map((el) => el.getAttribute("aria-pressed")),
            ["true", "true"],
            "both Ctrl keys pressed"
        );
        document.dispatchEvent(new w.KeyboardEvent("keyup", { key: "Control", code: "ControlLeft", bubbles: true }));
        assert.deepEqual(
            ctrls.map((el) => el.getAttribute("aria-pressed")),
            ["false", "false"]
        );
        // Blur after a latched on-screen modifier clears aria-pressed too.
        ctrls[0].focus();
        ctrls[0].dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        assert.equal(ctrls[0].getAttribute("aria-pressed"), "true");
        w.dispatchEvent(new w.Event("blur"));
        assert.equal(ctrls[0].getAttribute("aria-pressed"), "false", "blur clears pressed state");
    } finally {
        await unmountInto(mounted);
    }
});

test("F6 cycle includes the on-screen keyboard, skipping hidden keyboards", () => {
    const w = dom.window;
    const fixture = document.createElement("div");
    // eslint-disable-next-line no-restricted-syntax -- static test fixture markup
    fixture.innerHTML =
        `<ul id="main_shell_tabs"><li data-shell-tab="0" tabindex="0">A</li></ul>` +
        `<div id="fs_disp_container"><div tabindex="0" id="fs-row">f</div></div>` +
        `<div id="mod_toplist"><button type="button">top</button></div>` +
        `<section id="keyboard"><div class="keyboard_key" role="button" tabindex="0" id="kb-key">Q</div></section>` +
        `<textarea id="term-focus"></textarea>`;
    document.body.appendChild(fixture);
    let termFocused = 0;
    const prevTerm = w.term;
    w.term = { 0: { term: { focus: () => termFocused++ } } };
    try {
        document.getElementById("term-focus").focus();
        bundle.cycleFocusRegion();
        assert.equal(document.activeElement.textContent, "A");
        bundle.cycleFocusRegion();
        assert.equal(document.activeElement.id, "fs-row");
        bundle.cycleFocusRegion();
        assert.equal(document.activeElement.textContent, "top");
        bundle.cycleFocusRegion();
        assert.equal(document.activeElement.id, "kb-key", "keyboard is a cycle stop");
        bundle.cycleFocusRegion();
        assert.equal(termFocused, 1, "wraps to terminal");
        // Hidden keyboard (notype/cyborg-focus display:none keys) is skipped.
        document.getElementById("keyboard").style.display = "none";
        document.querySelector("#mod_toplist button").focus();
        bundle.cycleFocusRegion();
        assert.equal(termFocused, 2, "hidden keyboard skipped, back to terminal");
    } finally {
        w.term = prevTerm;
        fixture.remove();
    }
});

test("Toplist sort headers: column name survives, button carries the action", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    w.si.processesTop = async () => ({ list: [] });
    w.si.processes = async () => ({ list: [] });
    w.keyboard = { detach() {}, attach() {} };
    const mounted = mountInto(bundle.Toplist, {});
    try {
        mounted.instance.processList();
        bundle.flushSync(() => {});
        const headers = [...document.querySelectorAll("#processContainer .header")];
        assert.ok(headers.length > 0, "process modal open");
        for (const header of headers) {
            assert.equal(header.getAttribute("aria-label"), null, "columnheader name not overwritten");
            const button = header.querySelector("button");
            assert.ok(button, "sort button inside header");
            assert.equal(button.textContent, header.textContent);
        }
        const cpu = headers.find((header) => header.textContent === "CPU");
        cpu.querySelector("button").click();
        assert.equal(cpu.textContent, "CPU▼");
        assert.equal(cpu.getAttribute("aria-sort"), "descending");
        await closeAllModals(dom);
    } finally {
        await unmountInto(mounted);
    }
});

test("MediaPlayer: accessible name from file name; play() failure is shown", MOUNT_TIMEOUT, async () => {
    const icons = Object.fromEntries(
        ["play", "pause", "volume", "mute", "fullscreen", "fullscreen-exit"].map((name) => [
            name,
            { width: 24, height: 24, svg: `<path data-icon="${name}"/>` },
        ])
    );
    const mounted = mountInto(bundle.MediaPlayer, { type: "audio", path: "/home/music/song one.mp3", icons });
    try {
        const media = mounted.target.querySelector("audio");
        assert.match(media.getAttribute("aria-label") ?? "", /song one\.mp3/);
        media.dispatchEvent(new dom.window.Event("loadedmetadata"));
        media.play = () => Promise.reject(new Error("nope"));
        Object.defineProperty(media, "paused", { value: true, configurable: true });
        const playButton = mounted.target.querySelector(".playpause");
        await waitFor(() => playButton.getAttribute("tabindex") === "0", "controls live");
        playButton.click();
        await waitFor(() => mounted.target.querySelector('[role="alert"]'), "play failure shown");
        assert.match(mounted.target.querySelector('[role="alert"]').textContent, /Playback failed/);
        // Controls stay usable after a transient play failure.
        assert.equal(playButton.getAttribute("tabindex"), "0");
    } finally {
        await unmountInto(mounted);
    }
});

test("update modal does not steal focus or inert the background", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    w.edex.update.checkForUpdate = async () => ({
        status: "available",
        tag: "v9.9.9",
        url: "https://example.com/release",
    });
    const anchor = document.createElement("button");
    anchor.textContent = "anchor";
    document.body.appendChild(anchor);
    anchor.focus();
    try {
        new bundle.UpdateChecker();
        await waitFor(() => document.querySelector(".modal_popup"), "update modal shown");
        bundle.flushSync(() => {});
        assert.equal(document.activeElement, anchor, "focus stays where it was");
        assert.equal(anchor.inert, false, "background not inert");
        assert.equal(document.querySelector(".modal_popup").getAttribute("aria-modal"), "false");
        await closeAllModals(dom);
    } finally {
        anchor.remove();
        w.edex.update.checkForUpdate = async () => ({ status: "latest" });
    }
});

test("filesystem rows: no headings inside the row button", async () => {
    const { buildRowInnerHTML } = await import("../../src/renderer/components/filesystemRows.ts");
    const previous = globalThis.window;
    globalThis.window = { _escapeHtml: (value) => String(value) };
    try {
        const html = buildRowInnerHTML(
            {
                name: "a.txt",
                type: "file",
                size: 12,
                mtimeMs: 0,
                icon: { width: 24, height: 24, svg: "<path/>" },
            },
            "rgb(1,2,3)",
            (bytes) => `${bytes} B`
        );
        assert.doesNotMatch(html, /<h[34][ >]/, "no h3/h4 in row markup");
        assert.match(html, /class="fs_row_name"/);
        assert.match(html, /class="fs_row_meta fs_row_type"/);
    } finally {
        if (previous === undefined) delete globalThis.window;
        else globalThis.window = previous;
    }
    // CSS follows the classes, cyborg-focus injectCSS included.
    const css = read("src/assets/css/filesystem.css");
    assert.doesNotMatch(css, /> h[34] \{/, "row heading selectors gone");
    assert.doesNotMatch(theme("cyborg-focus").injectCSS, />div>h4/);
});

test("hidden filesystem: hint in the narrow band, suppressed where themes restore it", () => {
    const extra = read("src/assets/css/extra_ratios.css");
    assert.match(
        extra,
        /@media \(aspect-ratio > 1\/1\) and \(aspect-ratio <= 27\/20\) \{\s*section#filesystem \{\s*display: none;\s*\}\s*p#fs_hidden_hint \{\s*display: block;/
    );
    assert.match(
        extra,
        /@media \(aspect-ratio <= 1\/1\) \{\s*section#filesystem \{\s*display: none;\s*\}\s*p#fs_hidden_hint \{/
    );
    const fsCss = read("src/assets/css/filesystem.css");
    assert.match(fsCss, /p#fs_hidden_hint \{[^}]*display: none;/, "hint hidden by default");
    const filesystem = read("src/renderer/components/Filesystem.svelte");
    assert.match(filesystem, /id="fs_hidden_hint"/);
    assert.match(filesystem, /Fuzzy Search/);
    for (const name of [
        "apollo-notype",
        "chalkboard-notype",
        "navy-notype",
        "tron-notype",
        "cyborg-focus",
        "tron-fulltype",
    ]) {
        assert.match(theme(name).injectCSS, /p#fs_hidden_hint\{display:none\}/, `${name} suppresses the hint`);
    }
});

test("disrupted themes: portrait band resets the shifted layout", () => {
    for (const name of ["navy-disrupted", "tron-disrupted"]) {
        const css = theme(name).injectCSS;
        const portrait = css.slice(css.indexOf("@media (aspect-ratio <= 1/1)"));
        assert.ok(portrait.length > 0, `${name} has a portrait guard`);
        assert.match(portrait, /section#main_shell\{left:0\}/, name);
        assert.match(portrait, /section#mod_column_right\{left:auto!important\}/, name);
        assert.match(portrait, /section#main_shell>h3\.title\{left:24vw!important;width:51%!important\}/, name);
    }
});

test("entry sort extraction: category then name, stable past the slice threshold", async () => {
    const { sortEntriesSliced } = await import("../../src/renderer/components/filesystemSort.ts");
    const entries = [
        { name: "b.txt", category: "file" },
        { name: "zdir", category: "dir" },
        { name: "a.txt", category: "file" },
        { name: "adir", category: "dir" },
        { name: "link", category: "symlink" },
    ];
    const sorted = await sortEntriesSliced([...entries]);
    assert.deepEqual(
        sorted.map((entry) => entry.name),
        ["adir", "zdir", "link", "a.txt", "b.txt"]
    );
    const many = Array.from({ length: 5000 }, (_, i) => ({
        name: `f${String(5000 - i).padStart(5, "0")}`,
        category: "file",
    }));
    const sortedMany = await sortEntriesSliced(many);
    assert.equal(sortedMany[0].name, "f00001");
    assert.equal(sortedMany.at(-1).name, "f05000");
    // The state class no longer carries the sort implementation.
    assert.doesNotMatch(read("src/renderer/components/filesystemState.ts"), /function sortEntriesSliced/);
});

test("abbreviation renames landed in owned renderer code", () => {
    const keyboard = read("src/renderer/components/Keyboard.svelte");
    assert.doesNotMatch(keyboard, /\bctrlseq\b|\b_shortcuts\b|\bscut\b|\bncut\b/);
    assert.doesNotMatch(read("src/renderer/components/Conninfo.svelte"), /\b_pb\b/);
});
