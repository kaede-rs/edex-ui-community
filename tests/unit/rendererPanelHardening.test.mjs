// Renderer panel hardening: focus-region cycle, panel semantics,
// shell-kind-aware joinShellArgs, native paste sanitization,
// fullscreen control reveal, error states.
import { test, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
    createComponentHarness,
    stubEscapeHtml,
    closeAllModals as closeModals,
    stubWebSocket,
    restoreWebSocketStub,
} from "./componentMount.mjs";
import { waitFor } from "./waitFor.mjs";
import { clampLongTimers } from "./fakeTimers.mjs";

const { normalizeShellArgs } = require("../../src/lib/settingsNormalize.ts");

let dom;
let bundle;
let mountInto;
let unmountInto;

afterEach(restoreWebSocketStub);

const harness = createComponentHarness({
    name: "renderer-panel-hardening",
    entry: ({ component, src }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { Modal } from ${component("modalApi.ts")};`,
        `export { default as Toplist } from ${component("Toplist.svelte")};`,
        `export { default as FuzzyFinder } from ${component("FuzzyFinder.svelte")};`,
        `export { default as HardwareInspector } from ${component("HardwareInspector.svelte")};`,
        `export { default as RamWatcher } from ${component("RamWatcher.svelte")};`,
        `export { default as MediaPlayer } from ${component("MediaPlayer.svelte")};`,
        `export { default as TerminalClient } from ${component("TerminalClient.svelte")};`,
        `export { joinShellArgs } from ${component("SettingsEditor.svelte")};`,
        `export { cycleFocusRegion } from ${src("src/renderer/appShortcut.ts")};`,
    ],
    setup(w) {
        w.theme = { r: 1, g: 2, b: 3, colors: { light_black: "#000" }, terminal: {} };
        w.settings = { shell: "/bin/bash", excludeThreadsFromToplist: false, termFontSize: 15 };
        w.shortcuts = [];
        w.edexAppInfo = { platform: "linux", resolvedShell: "/bin/bash" };
        w.edexPaths = { userData: "/data", themesDir: "/data/themes", keyboardsDir: "/data/keyboards" };
        stubEscapeHtml(w);
        w._delay = async () => {};
        w.audioManager = Object.fromEntries(
            ["folder", "info", "denied", "error", "alarm", "stdin", "granted", "stdout"].map((name) => [
                name,
                { play() {} },
            ])
        );
        w.keyboard = { detach() {}, attach() {}, container: { dataset: {} } };
        w.currentTerm = 0;
        w.term = { 0: { term: { focus() {} }, cwd: "/home", write() {}, writelr() {} } };
        w.si = {
            mem: async () => ({
                free: 1,
                used: 3,
                total: 4,
                active: 2,
                available: 3,
                swapused: 1,
                swaptotal: 2,
            }),
            processesTop: async () => ({ list: [] }),
            processes: async () => ({ list: [] }),
            system: async () => ({ manufacturer: "Acme", model: "Box" }),
            chassis: async () => ({ type: "Desktop" }),
        };
        w.passwordMode = "true";
        w.mods = { netstat: { iface: "eth0", offline: false }, globe: { addTemporaryConnectedMarker: async () => {} } };
        w.fsDisp = { cwd: [], dirpath: "/home" };
        w.edex = {
            assets: { getIcons: async () => ({}), matchIcons: async (names) => names.map(() => "") },
            fs: {
                resolvePath: async (base, file) => `${base}/${file}`,
                mediaUrl: async () => "http://127.0.0.1/media?token=x",
            },
            terminal: { send() {}, onMessage: () => () => {}, getConnection: async () => ({ port: 3000, token: "x" }) },
            clipboard: { readText: async () => "", writeText: async () => {} },
            log: { log() {} },
        };
    },
    afterSetup(w, loaded) {
        w.Modal = loaded.Modal;
    },
});

before(
    async () => {
        ({ dom, bundle, mountInto, unmountInto } = await harness.ensure());
    },
    { timeout: 120000 }
);

const icons = Object.fromEntries(
    ["play", "pause", "volume", "mute", "fullscreen", "fullscreen-exit"].map((name) => [
        name,
        { width: 24, height: 24, svg: "<path/>" },
    ])
);

test("joinShellArgs round-trips per shell kind", () => {
    const bothQuotes = ["a'b\"c", "'lead\"x", "trail'\"", "plain", "", "two words"];
    // POSIX (incl. Git-Bash on Windows: backslash escapes there).
    for (const [platform, shell] of [
        ["linux", "/bin/bash"],
        ["win32", "C:\\Git\\bin\\bash.exe"],
    ]) {
        const args = [...bothQuotes, "back\\slash", "C:\\Program Files\\run.sh"];
        assert.deepEqual(normalizeShellArgs(bundle.joinShellArgs(args, platform, shell), platform, shell), args, shell);
    }
    // PowerShell: backslash is a separator, both-quotes arg concatenates.
    for (const shell of ["powershell.exe", "pwsh", undefined]) {
        const args = [...bothQuotes, "C:\\Program Files\\run.bat"];
        assert.deepEqual(normalizeShellArgs(bundle.joinShellArgs(args, "win32", shell), "win32", shell), args, shell);
    }
    // cmd: single quotes are literal, never grouping.
    const cmdArgs = ["it's fine", "'quoted'", "C:\\Program Files\\run.bat", "--flag=a b", "plain"];
    const joined = bundle.joinShellArgs(cmdArgs, "win32", "cmd.exe");
    assert.ok(!joined.includes("'it"), `no single-quote grouping for cmd: ${joined}`);
    assert.deepEqual(normalizeShellArgs(joined, "win32", "cmd.exe"), cmdArgs);
    // cmd has no literal double-quote form in the splitter:
    // fail loudly on save instead of silently dropping quotes.
    assert.throws(() => normalizeShellArgs(bundle.joinShellArgs(["a'b\"c"], "win32", "cmd.exe"), "win32", "cmd.exe"));
});

test("cycleFocusRegion walks terminal -> tabs -> filesystem -> toplist -> terminal", () => {
    const w = dom.window;
    const fixture = document.createElement("div");
    // eslint-disable-next-line no-restricted-syntax -- static test fixture markup
    fixture.innerHTML =
        `<ul id="main_shell_tabs"><li data-shell-tab="0" tabindex="-1">A</li>` +
        `<li data-shell-tab="1" tabindex="0">B</li></ul>` +
        `<div id="fs_disp_container"><div tabindex="0" id="fs-row">f</div></div>` +
        `<div id="mod_toplist"><button type="button">top</button></div>` +
        `<textarea id="term-focus"></textarea>`;
    document.body.appendChild(fixture);
    let termFocused = 0;
    const prevTerm = w.term;
    w.term = { 0: { term: { focus: () => termFocused++ } } };
    try {
        document.getElementById("term-focus").focus();
        assert.equal(bundle.cycleFocusRegion(), true);
        assert.equal(document.activeElement.textContent, "B", "roving tab, not first tab");
        assert.equal(bundle.cycleFocusRegion(), true);
        assert.equal(document.activeElement.id, "fs-row");
        assert.equal(bundle.cycleFocusRegion(), true);
        assert.equal(document.activeElement.textContent, "top");
        assert.equal(bundle.cycleFocusRegion(), true);
        assert.equal(termFocused, 1, "wraps back to terminal");
        // Open modal keeps focus: cycle is a no-op.
        const modal = document.createElement("div");
        modal.className = "modal_popup";
        document.body.appendChild(modal);
        assert.equal(bundle.cycleFocusRegion(), false);
        modal.remove();
        // Missing filesystem row is skipped, not a dead stop.
        document.getElementById("fs_disp_container").remove();
        document.querySelector("#main_shell_tabs [tabindex='0']").focus();
        assert.equal(bundle.cycleFocusRegion(), true);
        assert.equal(document.activeElement.textContent, "top");
    } finally {
        w.term = prevTerm;
        fixture.remove();
    }
});

test("Toplist strip is a region with a real button; process headers sort with aria-sort", async () => {
    const w = dom.window;
    w.si.processes = async () => ({
        list: [
            { pid: 1, name: "proc", user: "u", cpu: 1, mem: 1, state: "running", started: new Date().toISOString() },
        ],
    });
    const mounted = mountInto(bundle.Toplist);
    try {
        const strip = mounted.target.querySelector("#mod_toplist");
        assert.equal(strip.getAttribute("role"), "region");
        assert.equal(strip.querySelector("h1").getAttribute("role"), "presentation");
        const button = strip.querySelector("button");
        assert.ok(button, "real button opens the list");
        assert.equal(button.querySelector("table"), null, "table not nested in the button");
        assert.ok(strip.querySelector("table"), "table stays readable in the region");
        mounted.instance.processList();
        await waitFor(() => document.querySelector("#processList td.name"), "process rows rendered");
        const headers = [...document.querySelectorAll("#processContainer th.header")];
        assert.equal(headers.length, 8);
        for (const header of headers) {
            assert.equal(header.getAttribute("scope"), "col");
            assert.equal(header.getAttribute("aria-sort"), "none");
        }
        assert.equal(document.querySelector("#processContainer").getAttribute("role"), "table");
        assert.equal(document.querySelector("#processList tr").getAttribute("role"), "row");
        assert.equal(document.querySelector("#processList td.name").getAttribute("role"), "cell");
        headers[0].click();
        assert.equal(headers[0].getAttribute("aria-sort"), "descending");
        headers[0].click();
        assert.equal(headers[0].getAttribute("aria-sort"), "ascending");
        headers[0].click();
        assert.equal(headers[0].getAttribute("aria-sort"), "none", "third click clears the sort");
    } finally {
        await unmountInto(mounted);
        await closeModals(dom);
    }
});

test("FuzzyFinder no-results row is presentation with a live status", async () => {
    const w = dom.window;
    w.fsDisp = { cwd: [{ name: "alpha.txt", type: "file" }], dirpath: "/home" };
    const handle = {};
    w.activeFuzzyFinder = handle;
    const mounted = mountInto(bundle.FuzzyFinder, { handle });
    try {
        handle.search("zzz-no-match");
        await waitFor(
            () => document.querySelector(".fuzzyFinderStatus")?.textContent === "No results",
            "live status announces no results"
        );
        const row = [...document.querySelectorAll("#fuzzyFinder-results li")].find(
            (li) => li.textContent === "No results"
        );
        assert.equal(row.getAttribute("role"), "presentation");
        assert.equal(document.querySelector(".fuzzyFinderStatus").getAttribute("aria-live"), "polite");
        handle.search("alpha");
        await waitFor(
            () => document.querySelector(".fuzzyFinderStatus")?.textContent === "1 result",
            "live status announces the count"
        );
    } finally {
        await unmountInto(mounted);
        delete w.activeFuzzyFinder;
        await closeModals(dom);
    }
});

test("HardwareInspector si failure shows ERROR, not stuck NONE", async () => {
    const w = dom.window;
    const realSystem = w.si.system;
    w.si.system = async () => {
        throw new Error("si down");
    };
    const mounted = mountInto(bundle.HardwareInspector);
    try {
        await waitFor(
            () => mounted.target.querySelector("#mod_hardwareInspector_manufacturer")?.textContent === "ERROR",
            "error state shown"
        );
        assert.equal(mounted.target.querySelector("#mod_hardwareInspector").getAttribute("role"), "region");
        for (const heading of mounted.target.querySelectorAll("h1, h2")) {
            assert.equal(heading.getAttribute("role"), "presentation");
        }
    } finally {
        w.si.system = realSystem;
        await unmountInto(mounted);
    }
});

test("RamWatcher point map is decorative, swap progress is labelled", async () => {
    const mounted = mountInto(bundle.RamWatcher);
    try {
        await waitFor(() => mounted.target.querySelector("#mod_ramwatcher_swapbar")?.value === 50, "swap poll landed");
        assert.equal(mounted.target.querySelector("#mod_ramwatcher_pointmap").getAttribute("aria-hidden"), "true");
        const bar = mounted.target.querySelector("#mod_ramwatcher_swapbar");
        assert.equal(bar.getAttribute("aria-label"), "Swap usage");
        assert.match(bar.getAttribute("aria-valuetext"), /50%/);
        assert.equal(mounted.target.querySelector("#mod_ramwatcher").getAttribute("aria-label"), "Memory");
    } finally {
        await unmountInto(mounted);
    }
});

test("MediaPlayer fullscreen controls reveal on focusin and keydown", async () => {
    // The 2s hide timer runs immediately (clamped, delay still
    // asserted below) instead of costing 2s of wall clock.
    const clamp = clampLongTimers(2000);
    const mounted = mountInto(bundle.MediaPlayer, { type: "video", path: "/home/v.mp4", icons });
    try {
        for (const svg of mounted.target.querySelectorAll("svg")) {
            assert.equal(svg.getAttribute("aria-hidden"), "true");
            assert.equal(svg.getAttribute("focusable"), "false");
        }
        const container = mounted.target.querySelector(".media_container");
        const controls = mounted.target.querySelector(".media_controls");
        Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => container });
        document.dispatchEvent(new dom.window.Event("fullscreenchange"));
        assert.ok(controls.classList.contains("fullscreen_hidden"), "hidden on fullscreen entry");
        mounted.target.querySelector(".playpause").dispatchEvent(new dom.window.Event("focusin", { bubbles: true }));
        assert.ok(!controls.classList.contains("fullscreen_hidden"), "focusin reveals controls");
        await waitFor(() => controls.classList.contains("fullscreen_hidden"), "hide timer re-armed", 4000);
        assert.ok(clamp.clamped.includes(2000), "hide delay is 2000ms");
        container.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
        assert.ok(!controls.classList.contains("fullscreen_hidden"), "keydown reveals controls");
    } finally {
        Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => null });
        document.dispatchEvent(new dom.window.Event("fullscreenchange"));
        await unmountInto(mounted);
        clamp.restore();
    }
});

test("TerminalClient native paste is sanitized and not double-pasted with the shortcut", async () => {
    const w = dom.window;
    const sent = [];
    stubWebSocket(
        class {
            static OPEN = 1;
            constructor() {
                this.readyState = 1;
                queueMicrotask(() => this.onopen?.());
            }
            addEventListener() {}
            removeEventListener() {}
            send(data) {
                sent.push(data);
            }
            close() {}
        }
    );
    w.Terminal = class {
        constructor() {
            this.cols = 80;
            this.rows = 24;
            this.options = {};
            this.modes = { bracketedPasteMode: false };
        }
        loadAddon() {}
        open(element) {
            const textarea = document.createElement("textarea");
            textarea.className = "xterm-helper-textarea";
            element.appendChild(textarea);
        }
        focus() {}
        attachCustomKeyEventHandler() {}
        resize() {}
        writeln() {}
        write(data, callback) {
            if (callback) callback();
        }
        onData() {
            return { dispose() {} };
        }
        onBinary() {
            return { dispose() {} };
        }
        scrollLines() {}
        hasSelection() {
            return false;
        }
        getSelection() {
            return "";
        }
        clearSelection() {}
    };
    w.FitAddon = {
        FitAddon: class {
            proposeDimensions() {
                return { cols: 80, rows: 24 };
            }
        },
    };
    let confirms = 0;
    w.confirm = () => {
        confirms++;
        return true;
    };
    const parent = document.createElement("pre");
    parent.id = "terminal7";
    document.body.appendChild(parent);
    const handle = {};
    const mounted = bundle.flushSync(() =>
        bundle.mount(bundle.TerminalClient, {
            target: parent,
            props: { options: { role: "client", parentId: "terminal7", port: 3007 }, handle },
        })
    );
    try {
        await waitFor(() => handle.socket, "socket connected");
        const pasteEvent = (text) => {
            const event = new dom.window.Event("paste", { bubbles: true, cancelable: true });
            event.clipboardData = { getData: () => text };
            return event;
        };
        // Bracketed-paste terminator + C0 stripped on the native path.
        parent.querySelector("textarea").dispatchEvent(pasteEvent("echo hi\u001b[201~\u0003"));
        assert.deepEqual(sent, ["echo hi"]);
        // Same text via the app shortcut right after: deduped.
        w.edex.clipboard.readText = async () => "echo hi\u001b[201~\u0003";
        await handle.clipboard.paste();
        assert.deepEqual(sent, ["echo hi"], "no double paste across sources");
        // Multiline native paste goes through the confirm.
        parent.querySelector("textarea").dispatchEvent(pasteEvent("one\ntwo"));
        assert.equal(confirms, 1);
        assert.equal(sent[sent.length - 1], "one\ntwo");
    } finally {
        handle.destroy();
        await bundle.unmount(mounted);
        parent.remove();
    }
});

test("theme color validation does not skip non-strings (source guard)", () => {
    const boot = fs.readFileSync(new URL("../../src/renderer/boot.ts", import.meta.url), "utf8");
    assert.ok(!boot.includes('typeof colors[key] === "string"'), "colors validated regardless of type");
    assert.ok(!boot.includes('typeof globe[key] === "string"'), "globe validated regardless of type");
    assert.match(boot, /delete colors\[key\]/);
    assert.match(boot, /delete globe\[key\]/);
    assert.match(boot, /"FOCUS_REGION"/, "F6 action wired");
    assert.match(boot, /e\.key === "F6"/, "F6 key bound");
});
