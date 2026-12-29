// Renderer round 13: portrait side panels, fullscreen focus,
// Cpuinfo failure state, icon aspect boxes, settings loading,
// color-scheme, ticker aliasing, paste dedupe order, hidden
// filesystem suspension, on-screen keyboard a11y, vendor hashes.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { createComponentHarness, stubEscapeHtml } from "./componentMount.mjs";
import { attachFilesystem } from "./filesystemHarness.mjs";
import { installFakeTimers } from "./fakeTimers.mjs";
import { waitFor } from "./waitFor.mjs";

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
const MOUNT_TIMEOUT = { timeout: 60000 };

let dom;
let bundle;
let mountInto;
let unmountInto;
const harness = createComponentHarness({
    name: "renderer-round13",
    stubLazyScripts: true,
    entry: ({ component, src }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { default as MediaPlayer } from ${component("MediaPlayer.svelte")};`,
        `export { default as Cpuinfo } from ${component("Cpuinfo.svelte")};`,
        `export { default as Keyboard } from ${component("Keyboard.svelte")};`,
        `export { keyboardApi } from ${component("keyboardState.ts")};`,
        `export { FilesystemState } from ${component("filesystemState.ts")};`,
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
        w.mods = { netstat: { iface: "eth0" }, globe: { addTemporaryConnectedMarker() {} } };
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
            app: { getAllDisplays: async () => [{}], relaunch() {}, quit() {} },
            fs: {
                mediaUrl: async () => "http://127.0.0.1:9/media?token=x",
                onFsChanged: () => () => {},
                watchDir() {},
                unwatch() {},
                listDir: async () => [],
            },
            log: { log() {} },
            shell: { openPath: async () => "" },
            window: { minimize: async () => {} },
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

test("portrait: side panels widen, shell narrows, fixed-width panel bits scale with vw", () => {
    const extra = read("src/assets/css/extra_ratios.css");
    const bandStart = extra.indexOf("@media (aspect-ratio <= 1/1)");
    const band = extra.slice(bandStart, extra.indexOf("@media", bandStart + 1));
    assert.match(band, /section\.mod_column \{\s*width: 24%;/);
    assert.match(band, /section#main_shell \{\s*width: 50%;/);
    assert.match(band, /div#mod_clock h2 \{\s*font-size: [0-9.]+vw;/);
    assert.match(band, /div#mod_ramwatcher_pointmap \{[^}]*grid-gap: [0-9.]+vw;/);
    assert.match(band, /div#mod_globe canvas \{\s*width: 100%;/);
    assert.match(band, /div#mod_netstat_innercontainer \{[^}]*grid-template-columns: 1fr 1fr;/);
});

test("MediaPlayer: entering fullscreen with focus in controls keeps them visible", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    const icons = Object.fromEntries(
        ["play", "pause", "volume", "mute", "fullscreen", "fullscreen-exit"].map((name) => [
            name,
            { width: 24, height: 24, svg: `<path data-icon="${name}"/>` },
        ])
    );
    const mounted = mountInto(bundle.MediaPlayer, { type: "video", path: "/home/clip.mp4", icons });
    const media = mounted.target.querySelector("video");
    media.pause = () => {};
    media.load = () => {};
    const container = mounted.target.querySelector(".media_container");
    container.requestFullscreen = () => Promise.resolve();
    try {
        await waitFor(() => media.getAttribute("src"), "src assigned");
        media.dispatchEvent(new w.Event("loadedmetadata"));
        const button = mounted.target.querySelector(".fs");
        await waitFor(() => button.getAttribute("tabindex") === "0", "controls live");
        button.focus();
        assert.equal(document.activeElement, button);
        Object.defineProperty(document, "fullscreenElement", { value: container, configurable: true });
        document.dispatchEvent(new w.Event("fullscreenchange"));
        assert.equal(container.getAttribute("data-fullscreen"), "true");
        assert.ok(
            !mounted.target.querySelector(".media_controls").classList.contains("fullscreen_hidden"),
            "focused controls stay visible on fullscreen entry"
        );
        assert.notEqual(container.style.cursor, "none");
        Object.defineProperty(document, "fullscreenElement", { value: null, configurable: true });
        document.dispatchEvent(new w.Event("fullscreenchange"));
    } finally {
        await unmountInto(mounted);
    }
});

test("Cpuinfo: persistent cpu() failure shows UNAVAILABLE instead of loading forever", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    let cpuCalls = 0;
    w.si = {
        ...w.si,
        cpu: async () => {
            cpuCalls++;
            return { cores: 0, manufacturer: "", brand: "" };
        },
    };
    const timers = installFakeTimers();
    const mounted = mountInto(bundle.Cpuinfo);
    try {
        assert.equal(mounted.target.querySelector("#mod_cpuinfo").getAttribute("aria-busy"), "true");
        await timers.advance(10000);
        bundle.flushSync(() => {});
        assert.ok(cpuCalls >= 3, `retried cpu() (${cpuCalls} calls)`);
        assert.match(mounted.target.textContent, /UNAVAILABLE/);
        assert.equal(mounted.target.querySelector("#mod_cpuinfo").getAttribute("aria-busy"), "false");
    } finally {
        timers.restore();
        await unmountInto(mounted);
    }
});

test("filesystem icons: tall/wide icons clamp into the existing square box", () => {
    const css = read("src/assets/css/filesystem.css");
    assert.match(css, /div#fs_disp_container > \* > svg \{[^}]*width: 5vh;[^}]*max-height: 5vh;/);
    assert.match(
        css,
        /section#filesystem\.list-view > div#fs_disp_container:not\(\.disks\) > div > svg \{[^}]*height: 2vh;[^}]*max-width: 2vh;/
    );
});

test("settings modal: loading state shown and Save disabled until the editor mounts", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    let attachCount = 0;
    w.keyboard = { detach() {}, attach: () => attachCount++ };
    let releaseKeyboards;
    w.edex.assets.listKeyboards = () =>
        new Promise((resolve) => {
            releaseKeyboards = () => resolve(["en-US"]);
        });
    const opening = w.openSettings();
    try {
        await waitFor(() => document.querySelector('[id^="modal_"]'), "settings modal appears before IPC resolves");
        const modal = document.querySelector('[id^="modal_"]');
        assert.match(modal.textContent, /Loading settings/);
        const save = [...modal.querySelectorAll("button")].find((b) => b.textContent === "Save to Disk");
        assert.ok(save, "save button present");
        assert.equal(save.disabled, true, "save disabled while loading");
        await waitFor(() => typeof releaseKeyboards === "function", "IPC in flight");
        releaseKeyboards();
        await opening;
        bundle.flushSync(() => {});
        assert.ok(document.getElementById("settingsEditor"), "editor mounted");
        assert.equal(save.disabled, false, "save enabled after mount");
        assert.doesNotMatch(modal.textContent, /Loading settings/);
    } finally {
        w.edex.assets.listKeyboards = async () => ["en-US"];
        const modal = document.querySelector('[id^="modal_"]');
        const close = modal && [...modal.querySelectorAll("button")].find((b) => b.textContent === "Close");
        close?.click();
        await waitFor(
            () =>
                document.querySelectorAll('[id^="modal_"]').length === 0 && !document.getElementById("settingsEditor"),
            "settings modal removed"
        );
        assert.ok(attachCount >= 1, "keyboard re-attached");
    }
});

test("color-scheme follows the theme background lightness", async () => {
    const { colorSchemeForBackground } = await import("../../src/renderer/cssPurify.ts");
    assert.equal(colorSchemeForBackground("#05080d"), "dark");
    assert.equal(colorSchemeForBackground("#dedede"), "light");
    assert.equal(colorSchemeForBackground("rgb(240, 240, 240)"), "light");
    assert.equal(colorSchemeForBackground("#2E3440"), "dark");
    assert.equal(colorSchemeForBackground("white"), "light");
    assert.equal(colorSchemeForBackground(undefined), "dark");
    const boot = read("src/renderer/boot.ts");
    assert.match(boot, /color-scheme: \$\{colorSchemeForBackground\(/);
});

const previousDocument = globalThis.document;
after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
});

test("second ticker: subscribing the same function twice keeps both subscriptions", async () => {
    const listeners = new Map();
    const realDocument = globalThis.document;
    globalThis.document = {
        hidden: false,
        addEventListener: (type, fn) => {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(fn);
        },
        removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
    };
    const { subscribeSecondTicker } = await import("../../src/renderer/secondTicker.ts");
    const timers = installFakeTimers();
    try {
        let calls = 0;
        const fn = () => calls++;
        const first = subscribeSecondTicker(fn);
        const second = subscribeSecondTicker(fn);
        await timers.advance(1000);
        assert.equal(calls, 2, "both subscriptions fire");
        first.clear();
        await timers.advance(1000);
        assert.equal(calls, 3, "clearing one leaves the other");
        second.clear();
        await timers.advance(2000);
        assert.equal(calls, 3, "last clear stops the ticker");
    } finally {
        timers.restore();
        globalThis.document = realDocument;
    }
});

test("terminal paste: dedupe is recorded only after the multiline confirm passes", () => {
    const term = read("src/renderer/components/TerminalClient.svelte");
    const pasteFn = term.slice(term.indexOf("function pasteText"), term.indexOf("const onNativePaste"));
    const confirmAt = pasteFn.indexOf("window.confirm");
    const recordAt = pasteFn.indexOf("lastPaste =");
    assert.ok(confirmAt !== -1 && recordAt > confirmAt, "lastPaste assigned after confirm");
});

test("filesystem: hidden panel stops listing/watching and refreshes on re-show", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    const state = attachFilesystem(bundle);
    let listCalls = 0;
    const watchCalls = [];
    let unwatchCalls = 0;
    let fsChangedSubs = 0;
    w.edex.fs.listDir = async () => {
        listCalls++;
        return [{ name: "a.txt", path: "/home/a.txt", kind: 2, size: 3, mtimeMs: 0 }];
    };
    w.edex.fs.watchDir = (dir) => watchCalls.push(dir);
    w.edex.fs.unwatch = () => unwatchCalls++;
    w.edex.fs.onFsChanged = () => {
        fsChangedSubs++;
        return () => {};
    };
    // Narrow-ratio / tron-fulltype hiding is display:none on the section.
    const container = document.getElementById("filesystem");
    container.style.display = "none";
    const mqlListeners = new Set();
    const realMatchMedia = w.matchMedia;
    w.matchMedia = (query) => ({
        media: query,
        matches: true,
        addEventListener: (type, fn) => mqlListeners.add(fn),
        removeEventListener: (type, fn) => mqlListeners.delete(fn),
    });
    try {
        state.start();
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(listCalls, 0, "no listing while hidden");
        assert.equal(watchCalls.length, 0, "no watcher while hidden");

        // cwd moves while hidden: recorded, not listed.
        state.followTab();
        w.term[0].oncwdchange("/home/other");
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(listCalls, 0, "cwd change does not list while hidden");

        container.style.display = "";
        for (const fn of [...mqlListeners]) fn({ matches: false });
        await waitFor(() => listCalls >= 1, "listing resumes on re-show");
        assert.deepEqual(watchCalls, ["/home/other"], "watcher resumes on the latest cwd");
        assert.ok(fsChangedSubs >= 1, "fs-changed subscription resumes");
        void unwatchCalls;
    } finally {
        w.matchMedia = realMatchMedia;
        state.destroy();
        document.body.replaceChildren();
    }
});

test("on-screen keyboard: labelled buttons, roving tabindex, Enter activates, arrows move", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    const written = [];
    w.term = [{ term: { focus() {} }, cwd: "/home", write: (text) => written.push(text), writelr() {} }];
    w.currentTerm = 0;
    const layout = {
        row_main: [
            { name: "A", cmd: "a" },
            { name: "B", cmd: "b" },
            { name: "CTRL", cmd: "ESCAPED|-- CTRL: LEFT" },
        ],
        row_space: [{ name: "", cmd: " " }],
    };
    const mounted = mountInto(bundle.Keyboard, { layout, initialStyle: "" });
    try {
        const section = mounted.target.querySelector("section#keyboard");
        assert.notEqual(section.getAttribute("aria-hidden"), "true", "keyboard is in the a11y tree");
        assert.equal(section.getAttribute("aria-label"), "On-screen keyboard");
        const keys = [...mounted.target.querySelectorAll(".keyboard_key")];
        assert.equal(keys.length, 4);
        assert.ok(keys.every((key) => key.getAttribute("role") === "button"));
        assert.deepEqual(
            keys.map((key) => key.getAttribute("aria-label")),
            ["A", "B", "Ctrl left", "Space"]
        );
        assert.deepEqual(
            keys.map((key) => key.tabIndex),
            [0, -1, -1, -1],
            "one Tab stop"
        );
        keys[0].focus();
        keys[0].dispatchEvent(new w.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
        assert.equal(document.activeElement, keys[1], "arrow moves focus");
        assert.deepEqual(
            keys.map((key) => key.tabIndex),
            [-1, 0, -1, -1],
            "roving tabindex follows focus"
        );
        keys[1].dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        assert.deepEqual(written, ["b"], "Enter presses the focused key");
        // Modifier keys latch and announce pressed state.
        keys[2].focus();
        keys[2].dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        assert.equal(keys[2].getAttribute("aria-pressed"), "true");
        assert.equal(section.dataset.isCtrlOn, "true");
        keys[2].dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        assert.equal(keys[2].getAttribute("aria-pressed"), "false");
        assert.equal(section.dataset.isCtrlOn, "false");
    } finally {
        await unmountInto(mounted);
    }
});

test("vendor README hashes match the shipped files", () => {
    const readme = read("src/assets/vendor/README.md");
    for (const rel of ["src/assets/vendor/encom-globe.js", "src/assets/misc/file-icons-match.js"]) {
        const hash = createHash("sha256")
            .update(fs.readFileSync(new URL(`../../${rel}`, import.meta.url)))
            .digest("hex");
        assert.ok(readme.includes(hash), `${rel} sha256 recorded in vendor README`);
    }
});
