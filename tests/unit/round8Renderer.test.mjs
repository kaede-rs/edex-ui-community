// Round 8 renderer regressions: paste queue overflow, editor
// single-flight, empty-dir title, monitor unset, extra-tab focus
// generation, remakeKeyboard serialization, re-attach tokens,
// FuzzyFinder target capture, Ctrl+Backspace shortcut, queued
// settings snapshot, visual/aria fixes, dead-mirror removal.
import { test, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
    createComponentHarness,
    stubEscapeHtml,
    closeAllModals as closeModals,
    stubWebSocket,
    restoreWebSocketStub,
    fakeXtermTerminalClass,
} from "./componentMount.mjs";
import { attachFilesystem } from "./filesystemHarness.mjs";
import { waitFor, sleep } from "./waitFor.mjs";

let dom;
let bundle;
let mountInto;
let unmountInto;

afterEach(restoreWebSocketStub);

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

const harness = createComponentHarness({
    name: "round8-renderer",
    stubLazyScripts: true,
    entry: ({ component, src }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { default as TerminalClient } from ${component("TerminalClient.svelte")};`,
        `export { FilesystemState } from ${component("filesystemState.ts")};`,
        `export { default as SettingsEditor, writeFile, writeSettingsFile } from ${component("SettingsEditor.svelte")};`,
        `export { default as FuzzyFinder } from ${component("FuzzyFinder.svelte")};`,
        `export { default as Keyboard } from ${component("Keyboard.svelte")};`,
        `export { default as Sysinfo } from ${component("Sysinfo.svelte")};`,
        `export { default as Netstat } from ${component("Netstat.svelte")};`,
        `export { default as BootLog } from ${component("BootLog.svelte")};`,
        // Side effects: publish focusShellTab (initUI), remakeKeyboard
        // + keyboardApi (keyboard), openSettings (panels).
        `export {} from ${src("src/renderer/initUI.ts")};`,
        `export {} from ${src("src/renderer/keyboard.ts")};`,
    ],
    setup(w) {
        w.theme = {
            r: 170,
            g: 207,
            b: 209,
            colors: { light_black: "#000" },
            terminal: {},
            globe: {},
            cssvars: { font_main: "monospace" },
        };
        w.settings = {
            shell: "/bin/bash",
            shellArgs: [],
            cwd: "/home",
            env: "",
            username: "u",
            keyboard: "en-US",
            theme: "tron",
            termFontSize: 15,
            audio: true,
            audioVolume: 0.5,
            disableFeedbackAudio: false,
            port: 3000,
            pingAddr: "1.1.1.1",
            monitor: undefined,
            nointro: false,
            nocursor: false,
            iface: false,
            allowWindowed: true,
            keepGeometry: true,
            excludeThreadsFromToplist: false,
            hideDotfiles: false,
            fsListView: false,
            experimentalGlobeFeatures: false,
            experimentalFeatures: false,
            externalIpLookup: true,
            geoIpLookup: false,
            updateCheck: true,
            clockHours: 24,
            maxmindAccountId: "",
            maxmindLicenseKey: "",
        };
        w.edexAppInfo = { platform: "linux", resolvedShell: "/bin/bash", version: "4.0.0" };
        w.edexPaths = { userData: "/data", themesDir: "/data/themes", keyboardsDir: "/data/keyboards" };
        stubEscapeHtml(w);
        w._delay = async () => {};
        w.audioManager = Object.fromEntries(
            [
                "folder",
                "info",
                "denied",
                "error",
                "alarm",
                "scan",
                "stdout",
                "stdin",
                "granted",
                "keyboard",
                "panels",
                "theme",
                "expand",
            ].map((name) => [name, { play() {} }])
        );
        w.shortcuts = [];
        w.currentTerm = 0;
        w.term = { 0: { term: { focus() {} }, cwd: "/home", write() {}, writelr() {} } };
        w.mods = {
            netstat: { iface: "eth0", offline: false, ipinfo: null, geoLookup: async () => null },
            globe: { addTemporaryConnectedMarker: async () => {} },
        };
        w.fsDisp = { cwd: [], dirpath: "/home", followTab() {} };
        w.si = {
            networkInterfaces: async () => [
                { iface: "eth0", operstate: "up", internal: false, ip4: "192.168.1.2", mac: "aa" },
            ],
            battery: async () => ({ hasBattery: false, isCharging: false, acConnected: true, percent: 100 }),
        };
        w.__writeln = [];
        const FakeTerm = fakeXtermTerminalClass();
        w.Terminal = class extends FakeTerm {
            writeln(data) {
                w.__writeln.push(String(data));
            }
            dispose() {}
        };
        w.FitAddon = {
            FitAddon: class {
                proposeDimensions() {
                    return { cols: 80, rows: 24 };
                }
            },
        };
        w.edex = {
            assets: {
                getIcons: async (names) =>
                    Object.fromEntries(names.map((name) => [name, { width: 24, height: 24, svg: "<path/>" }])),
                matchIcons: async (names) => names.map(() => ""),
                listKeyboards: async () => ["en-US"],
                listThemes: async () => ["tron"],
                getKeyboardLayout: async () => ({ row: [{ name: "A", cmd: "a" }] }),
            },
            fs: {
                lookupMime: async () => "text/plain",
                getMimeCharset: async () => "UTF-8",
                readFile: async () => "DATA",
                writeFile: async () => {},
                resolvePath: async (dir, file) => `${dir}/${file}`,
                listDir: async () => [],
                watchDir() {},
                unwatch() {},
                onFsChanged: () => () => {},
            },
            settings: { saveSettings: async () => {}, setKbOverride: async () => {} },
            geo: { ready: async () => true, lookup: async () => null },
            net: { getExternalIp: async () => "203.0.113.9", ping: async () => 5 },
            terminal: {
                send() {},
                onMessage: () => () => {},
                getConnection: async () => ({ port: 3000, token: "x" }),
                spawn: async () => ({ ok: true, port: 3001 }),
            },
            app: {
                getAppInfo: async () => ({ terminalPort: 3000 }),
                getAllDisplays: async () => [{}, {}],
                getUptime: async () => 90061,
                bootTiming() {},
            },
            shell: { openPath: async () => {} },
            window: { minimize: async () => {} },
            clipboard: { readText: async () => "", writeText: async () => {} },
            log: { log() {} },
        };
    },
});

before(
    async () => {
        ({ dom, bundle, mountInto, unmountInto } = await harness.ensure());
    },
    { timeout: 120000 }
);

function fakeSocketClass(sockets) {
    return class {
        static OPEN = 1;
        constructor(url) {
            this.url = url;
            this.readyState = 0;
            this.sent = [];
            this.listeners = {};
            sockets.push(this);
        }
        addEventListener(type, fn) {
            (this.listeners[type] ??= []).push(fn);
        }
        removeEventListener() {}
        send(data) {
            this.sent.push(data);
        }
        close() {
            this.readyState = 3;
            this.onclose?.({ code: 1000 });
        }
        open() {
            this.readyState = 1;
            this.onopen?.();
        }
    };
}

function stubKeyboard() {
    const counts = { detach: 0, attach: 0 };
    dom.window.keyboard = {
        detach: () => counts.detach++,
        attach: () => counts.attach++,
        container: { dataset: {} },
        linkedToTerm: true,
    };
    return counts;
}

test("disconnected paste overflow drops the whole new write, keeps queued input, notifies", async () => {
    const w = dom.window;
    const sockets = [];
    stubWebSocket(fakeSocketClass(sockets));
    let releaseConnection;
    w.edex.terminal.getConnection = () =>
        new Promise((resolve) => {
            releaseConnection = () => resolve({ port: 3000, token: "x" });
        });
    w.__writeln.length = 0;
    const parent = document.createElement("pre");
    parent.id = "terminal-paste";
    document.body.appendChild(parent);
    const handle = {};
    bundle.flushSync(() =>
        bundle.mount(bundle.TerminalClient, {
            target: parent,
            props: { options: { role: "client", parentId: "terminal-paste", port: 3000 }, handle },
        })
    );
    try {
        handle.write("echo keep\r");
        // Bracketed paste far past the 1MiB queue cap: drop-oldest
        // lost the ESC[200~ head and the tail executed on reconnect.
        handle.write("\x1b[200~" + "x".repeat(2 * 1024 * 1024) + "\rrm -rf /\r\x1b[201~");
        assert.ok(
            w.__writeln.some((line) => /dropped/i.test(line)),
            `overflow is announced, got: ${w.__writeln.join(" | ")}`
        );
        releaseConnection();
        await waitFor(() => sockets.length === 1, "socket created");
        sockets[0].open();
        assert.deepEqual(sockets[0].sent, ["echo keep\r"], "only the pre-overflow input flushes, no paste tail");
    } finally {
        handle.destroy?.();
        parent.remove();
        w.edex.terminal.getConnection = async () => ({ port: 3000, token: "x" });
    }
});

test("openFile is single-flight per path while the editor is open; other paths still open", async () => {
    const w = dom.window;
    stubKeyboard();
    const state = attachFilesystem(bundle);
    state.cwd = [
        { name: "a.txt", path: "/home/a.txt", type: "file" },
        { name: "b.txt", path: "/home/b.txt", type: "file" },
    ];
    let reads = 0;
    w.edex.fs.readFile = async (filePath) => {
        reads++;
        await sleep(20);
        return filePath.endsWith("a.txt") ? "AAA" : "BBB";
    };
    try {
        const first = state.openFile(0);
        const second = state.openFile(0);
        await Promise.all([first, second]);
        assert.equal(document.querySelectorAll("textarea").length, 1, "double open stacks one editor");
        assert.equal(reads, 1, "file read once");
        // Still claimed while the editor modal is open.
        await state.openFile(0);
        assert.equal(document.querySelectorAll("textarea").length, 1, "re-click while open is a no-op");
        assert.equal(reads, 1);
        await state.openFile(1);
        assert.equal(document.querySelectorAll("textarea").length, 2, "different path opens its own editor");
        await closeModals(dom);
        // Claim released on close: reopening works.
        await state.openFile(0);
        assert.equal(document.querySelectorAll("textarea").length, 1, "reopen after close");
        assert.equal(reads, 3);
    } finally {
        await closeModals(dom);
        w.edex.fs.readFile = async () => "DATA";
    }
});

test("moving between empty directories updates the title dir", async () => {
    const state = attachFilesystem(bundle);
    const empty = document.createElement("p");
    empty.id = "fs_disp_empty";
    document.getElementById("filesystem").appendChild(empty);
    const listing = () => [
        { name: "Show disks", type: "showDisks" },
        { name: "Go up", type: "up" },
    ];
    state.dirpath = "/empty-a";
    await state.render(listing());
    assert.equal(document.getElementById("fs_disp_title_dir").innerText, "/empty-a");
    state.dirpath = "/empty-b";
    await state.render(listing());
    assert.equal(
        document.getElementById("fs_disp_title_dir").innerText,
        "/empty-b",
        "identical empty listing still syncs the title"
    );
    assert.equal(empty.hidden, false, "empty placeholder stays visible");
});

test("monitor unset stays unset through the real openSettings path (2 displays)", async () => {
    const w = dom.window;
    stubKeyboard();
    const previousSettings = w.settings;
    w.settings = { ...previousSettings, monitor: undefined };
    const drafts = [];
    w.edex.settings.saveSettings = async (draft) => drafts.push(draft);
    w.edex.app.getAllDisplays = async () => [{}, {}];
    try {
        await w.openSettings();
        bundle.flushSync(() => {});
        const select = document.getElementById("settingsEditor-monitor");
        assert.ok(select, "monitor select rendered");
        assert.equal(select.value, "", "unset monitor shows the empty option, not display 0");
        assert.ok(
            [...select.options].some((option) => option.value === ""),
            "empty option is always present"
        );
        await bundle.writeSettingsFile();
        assert.equal(drafts.length, 1);
        assert.equal("monitor" in drafts[0], false, "save does not pin monitor 0");
        // Choosing a display still saves it; back to empty unsets.
        select.value = "1";
        await bundle.writeSettingsFile();
        assert.equal(drafts[1].monitor, 1);
        select.value = "";
        await bundle.writeSettingsFile();
        assert.equal("monitor" in drafts[2], false, "empty option unsets a set monitor");
    } finally {
        await closeModals(dom);
        await waitFor(() => !document.getElementById("settingsEditor"), "settings modal removed");
        w.settings = previousSettings;
        w.edex.settings.saveSettings = async () => {};
    }
});

test("extra terminal auto-focus does not steal a later tab move", { timeout: 30000 }, async () => {
    const w = dom.window;
    // eslint-disable-next-line no-restricted-syntax -- static test fixture markup
    document.body.innerHTML =
        `<section id="main_shell"><ul id="main_shell_tabs">` +
        [0, 1, 2, 3, 4]
            .map((i) => `<li id="shell_tab${i}" data-shell-tab="${i}" role="tab"><p>T${i}</p></li>`)
            .join("") +
        `</ul><div id="main_shell_innercontainer">` +
        [0, 1, 2, 3, 4].map((i) => `<pre id="terminal${i}"></pre>`).join("") +
        `</div></section>`;
    const main = { term: { focus() {} }, cwd: "/home", fit() {}, resendCWD() {}, write() {}, writelr() {} };
    w.term = { 0: main };
    w.currentTerm = 0;
    w.fsDisp = { cwd: [], dirpath: "/home", followTab() {} };
    w.useAppShortcut = async () => true;
    let releaseSpawn;
    let spawnCalls = 0;
    w.edex.terminal.spawn = () => {
        spawnCalls++;
        if (spawnCalls === 1) {
            return new Promise((resolve) => {
                releaseSpawn = () => resolve({ ok: true, port: 3001 });
            });
        }
        return Promise.resolve({ ok: true, port: 3002 });
    };
    // Extra terminals never connect in this test.
    w.edex.terminal.getConnection = () => new Promise(() => {});
    try {
        const spawning = w.focusShellTab(2);
        await sleep(10);
        // User moves back to the main tab while tab 2 spawns.
        await w.focusShellTab(0);
        releaseSpawn();
        await spawning;
        await sleep(650);
        assert.equal(w.currentTerm, 0, "auto-focus must not yank the user to tab 2");
        // Without an intervening move, the new tab still takes focus.
        await w.focusShellTab(3);
        await sleep(650);
        assert.equal(w.currentTerm, 3, "fresh extra tab focuses when the user stayed put");
    } finally {
        w.term[2]?.destroy?.();
        w.term[3]?.destroy?.();
        w.term = { 0: { term: { focus() {} }, cwd: "/home", write() {}, writelr() {} } };
        w.currentTerm = 0;
        w.edex.terminal.spawn = async () => ({ ok: true, port: 3001 });
        w.edex.terminal.getConnection = async () => ({ port: 3000, token: "x" });
        document.body.replaceChildren();
    }
});

test("concurrent remakeKeyboard calls serialize; last layout wins, one section", async () => {
    const w = dom.window;
    // eslint-disable-next-line no-restricted-syntax -- static test fixture markup
    document.body.innerHTML = `<section id="keyboard" aria-hidden="true" style="opacity:0; width: 0px; overflow: hidden;"></section>`;
    const overrides = [];
    w.edex.assets.getKeyboardLayout = async (name) => {
        // First call resolves last: unserialized, it would mount
        // after (and over) the second call's keyboard.
        await sleep(name === "slow-a" ? 60 : 5);
        return { row: [{ name: name === "slow-a" ? "AAA" : "BBB", cmd: "x" }] };
    };
    w.edex.settings.setKbOverride = async (name) => overrides.push(name);
    try {
        await Promise.all([w.remakeKeyboard("slow-a"), w.remakeKeyboard("fast-b")]);
        // Svelte unmount removes the old section asynchronously.
        await waitFor(() => document.querySelectorAll("section#keyboard").length === 1, "old keyboard section removed");
        const sections = document.querySelectorAll("section#keyboard");
        assert.equal(sections.length, 1, "exactly one keyboard section");
        assert.match(sections[0].textContent, /BBB/, "last requested layout is mounted");
        assert.deepEqual(overrides, ["slow-a", "fast-b"], "overrides applied in call order");
    } finally {
        w.edex.assets.getKeyboardLayout = async () => ({ row: [{ name: "A", cmd: "a" }] });
        w.edex.settings.setKbOverride = async () => {};
        document.body.replaceChildren();
    }
});

test("remakeKeyboard keeps a revealed keyboard visible; a cancelled override keeps the old layout", async () => {
    const w = dom.window;
    document.body.replaceChildren();
    w.edex.assets.getKeyboardLayout = async (name) => ({
        row: [{ name: name === "de-DE" ? "DEU" : name === "fr-FR" ? "FRA" : "AAA", cmd: "x" }],
    });
    w.edex.settings.setKbOverride = async () => {};
    try {
        // Prime a mounted keyboard, then leave it in the
        // revealed state initUI produces: empty style/class.
        await w.remakeKeyboard("en-US");
        await waitFor(() => document.querySelectorAll("section#keyboard").length === 1, "primed keyboard");
        const primed = document.querySelector("section#keyboard");
        primed.setAttribute("style", "");
        primed.setAttribute("class", "");
        await w.remakeKeyboard("de-DE");
        await waitFor(() => document.querySelectorAll("section#keyboard").length === 1, "one keyboard section");
        const section = document.querySelector("section#keyboard");
        assert.match(section.textContent, /DEU/);
        assert.doesNotMatch(section.getAttribute("style") ?? "", /opacity:\s*0/, "remade keyboard is not invisible");
        assert.doesNotMatch(section.getAttribute("style") ?? "", /width:\s*0px/);

        // Confirmation cancelled at the bridge: the working
        // keyboard must stay mounted (override is confirmed
        // before unmount, like themeChanger).
        w.edex.settings.setKbOverride = async () => {
            throw new Error("cancelled by user");
        };
        await assert.rejects(w.remakeKeyboard("fr-FR"), /cancelled by user/);
        const after = document.querySelectorAll("section#keyboard");
        assert.equal(after.length, 1, "cancel leaves exactly one keyboard");
        assert.match(after[0].textContent, /DEU/, "cancel keeps the previous layout mounted");
        assert.doesNotMatch(after[0].getAttribute("style") ?? "", /opacity:\s*0/);
    } finally {
        w.edex.assets.getKeyboardLayout = async () => ({ row: [{ name: "A", cmd: "a" }] });
        w.edex.settings.setKbOverride = async () => {};
        document.body.replaceChildren();
    }
});

test("re-attach does not reset render tokens into collision with in-flight renders", async () => {
    const w = dom.window;
    const state = attachFilesystem(bundle);
    const icon = { width: 24, height: 24, svg: "<path/>" };
    const icons = { file: icon, dir: icon, other: icon, showDisks: icon, up: icon };
    state.icons = icons;
    let releaseStale;
    let matchCalls = 0;
    w.edex.assets.matchIcons = (names) => {
        matchCalls++;
        if (matchCalls === 1) {
            return new Promise((resolve) => {
                releaseStale = () => resolve(names.map(() => ""));
            });
        }
        return Promise.resolve(names.map(() => ""));
    };
    const entry = (name) => ({ name, path: `/home/${name}`, type: "file", category: "file", hidden: false, size: 1 });
    try {
        const stale = state.render([entry("stale.txt")]);
        await waitFor(() => matchCalls === 1, "stale render in flight");
        // Re-attach the same instance (hot reload / remount).
        state.attach(
            {
                container: document.getElementById("filesystem"),
                filesContainer: document.getElementById("fs_disp_container"),
                spaceBarEl: document.getElementById("fs_space_bar"),
                spaceBarText: document.getElementById("sb_text"),
                spaceBarProgress: document.getElementById("sb_bar"),
            },
            true
        );
        state.dirpath = "/home";
        state.icons = icons;
        await state.render([entry("fresh.txt")]);
        assert.match(document.getElementById("fs_disp_container").textContent, /fresh\.txt/);
        releaseStale();
        await stale;
        const text = document.getElementById("fs_disp_container").textContent;
        assert.match(text, /fresh\.txt/, "fresh listing survives the stale render");
        assert.doesNotMatch(text, /stale\.txt/, "pre-reattach render does not paint");
    } finally {
        w.edex.assets.matchIcons = async (names) => names.map(() => "");
    }
});

test("FuzzyFinder writes to the tab captured at submit start", async () => {
    const w = dom.window;
    stubKeyboard();
    const writes0 = [];
    const writes1 = [];
    w.term = {
        0: { term: { focus() {} }, write: (text) => writes0.push(text) },
        1: { term: { focus() {} }, write: (text) => writes1.push(text) },
    };
    w.currentTerm = 0;
    w.fsDisp = { cwd: [{ name: "a.txt", type: "file" }], dirpath: "/home", followTab() {} };
    let release;
    w.edex.fs.resolvePath = () =>
        new Promise((resolve) => {
            release = () => resolve("/home/a.txt");
        });
    const handle = {};
    w.activeFuzzyFinder = handle;
    const mounted = mountInto(bundle.FuzzyFinder, { handle });
    try {
        const pending = handle.submit();
        // Tab switch lands while resolvePath is in flight.
        w.currentTerm = 1;
        release();
        await pending;
        assert.deepEqual(writes0, ["'/home/a.txt'"], "path typed into the submit-time tab");
        assert.deepEqual(writes1, [], "not into the tab current at completion");
    } finally {
        await unmountInto(mounted);
        await closeModals(dom);
        w.currentTerm = 0;
        w.edex.fs.resolvePath = async (dir, file) => `${dir}/${file}`;
    }
});

test("Ctrl+Backspace and Ctrl+Escape shortcuts dispatch (replacement order)", async () => {
    const w = dom.window;
    const actions = [];
    w.shortcuts = [
        { trigger: "Ctrl+Backspace", type: "app", action: "COPY", enabled: true },
        { trigger: "Ctrl+Escape", type: "app", action: "PASTE", enabled: true },
    ];
    w.useAppShortcut = async (action) => actions.push(action);
    const layout = {
        row: [
            { name: "BACK", cmd: "\b" },
            { name: "ESC", cmd: "\u001b" },
        ],
    };
    const mounted = mountInto(bundle.Keyboard, { layout });
    try {
        const section = mounted.target.querySelector("section#keyboard");
        section.dataset.isCtrlOn = "true";
        const keys = mounted.target.querySelectorAll(".keyboard_key");
        mounted.instance.pressKey(keys[0]);
        mounted.instance.pressKey(keys[1]);
        await sleep(0);
        assert.deepEqual(actions, ["COPY", "PASTE"]);
    } finally {
        await unmountInto(mounted);
        w.shortcuts = [];
    }
});

test("queued settings save uses the snapshot from its Save press, not later edits", async () => {
    const w = dom.window;
    const previousSettings = w.settings;
    const drafts = [];
    let releaseFirst;
    w.edex.settings.saveSettings = (draft) => {
        drafts.push(draft);
        if (drafts.length === 1) {
            return new Promise((resolve) => {
                releaseFirst = resolve;
            });
        }
        return Promise.resolve();
    };
    const first = mountInto(bundle.SettingsEditor, { keyboards: [], themes: [], monitors: [], ifaces: [] });
    try {
        const firstSave = bundle.writeSettingsFile();
        await unmountInto(first);
        // Reopened editor while the first save is still in flight.
        const second = mountInto(bundle.SettingsEditor, { keyboards: [], themes: [], monitors: [], ifaces: [] });
        try {
            document.getElementById("settingsEditor-username").value = "queued-name";
            const queuedSave = bundle.writeSettingsFile();
            // Edit after pressing Save, before the queued save runs.
            document.getElementById("settingsEditor-username").value = "later-edit";
            releaseFirst();
            await firstSave;
            await queuedSave;
            assert.equal(drafts.length, 2, "queued save ran");
            assert.equal(drafts[1].username, "queued-name", "snapshot taken at the Save press");
        } finally {
            await unmountInto(second);
        }
    } finally {
        w.settings = previousSettings;
        w.edex.settings.saveSettings = async () => {};
        document.getElementById("settingsEditor")?.remove();
    }
});

test("settings save failure marks the field aria-invalid and focuses it", async () => {
    const w = dom.window;
    const previousSettings = w.settings;
    w.edex.settings.saveSettings = async () => {
        throw new Error("settings.termFontSize must be a number 6-72");
    };
    const mounted = mountInto(bundle.SettingsEditor, { keyboards: [], themes: [], monitors: [], ifaces: [] });
    try {
        await bundle.writeSettingsFile();
        const field = document.getElementById("settingsEditor-termFontSize");
        assert.equal(field.getAttribute("aria-invalid"), "true");
        assert.equal(document.activeElement, field, "focus moves to the invalid field");
        // A later successful save clears the mark.
        w.edex.settings.saveSettings = async () => {};
        await bundle.writeSettingsFile();
        assert.notEqual(field.getAttribute("aria-invalid"), "true", "aria-invalid cleared on success");
    } finally {
        await unmountInto(mounted);
        w.settings = previousSettings;
        w.edex.settings.saveSettings = async () => {};
    }
});

test("Sysinfo and Netstat expose aria-busy until first data lands; BootLog is aria-hidden", async () => {
    const w = dom.window;
    let releaseUptime;
    let releaseBattery;
    w.edex.app.getUptime = () =>
        new Promise((resolve) => {
            releaseUptime = () => resolve(90061);
        });
    w.si.battery = () =>
        new Promise((resolve) => {
            releaseBattery = () => resolve({ hasBattery: false, isCharging: false, acConnected: true, percent: 100 });
        });
    const sys = mountInto(bundle.Sysinfo, {});
    try {
        assert.equal(sys.target.querySelector("#mod_sysinfo").getAttribute("aria-busy"), "true");
        releaseUptime();
        releaseBattery();
        await waitFor(
            () => sys.target.querySelector("#mod_sysinfo").getAttribute("aria-busy") === "false",
            "sysinfo busy clears"
        );
    } finally {
        await unmountInto(sys);
        w.edex.app.getUptime = async () => 90061;
        w.si.battery = async () => ({ hasBattery: false, isCharging: false, acConnected: true, percent: 100 });
    }

    let releaseIfaces;
    w.si.networkInterfaces = () =>
        new Promise((resolve) => {
            releaseIfaces = () =>
                resolve([{ iface: "eth0", operstate: "up", internal: false, ip4: "192.168.1.2", mac: "aa" }]);
        });
    const net = mountInto(bundle.Netstat, {});
    try {
        assert.equal(net.target.querySelector("#mod_netstat").getAttribute("aria-busy"), "true");
        await waitFor(() => typeof releaseIfaces === "function", "netstat update in flight");
        releaseIfaces();
        await waitFor(
            () => net.target.querySelector("#mod_netstat").getAttribute("aria-busy") === "false",
            "netstat busy clears"
        );
    } finally {
        await unmountInto(net);
        w.si.networkInterfaces = async () => [
            { iface: "eth0", operstate: "up", internal: false, ip4: "192.168.1.2", mac: "aa" },
        ];
    }

    const boot = mountInto(bundle.BootLog, {});
    try {
        assert.equal(boot.target.querySelector("#boot_screen").getAttribute("aria-hidden"), "true");
    } finally {
        await unmountInto(boot);
    }
});

test("visual CSS: square band, font floor, DocReader vh, ultrawide keys, xterm focus/composition", () => {
    const extra = read("src/assets/css/extra_ratios.css");
    assert.match(
        extra,
        /@media \(aspect-ratio <= 1\/1\) \{[^}]*section#filesystem \{[^}]*display: none/,
        "at/below square the filesystem hiding is explicit"
    );
    const keyboard = read("src/assets/css/keyboard.css");
    assert.match(keyboard, /height: min\(2\.7vw, 4\.8vh\)/, "ultrawide key height capped");
    const filesystem = read("src/assets/css/filesystem.css");
    assert.doesNotMatch(filesystem, /\.pdf_options button \{[^}]*\d+px/, "DocReader buttons in vh, not px");
    assert.doesNotMatch(filesystem, /\.pdf_options span \{[^}]*font-size: \d+px/, "DocReader label in vh");
    const shell = read("src/assets/css/main_shell.css");
    assert.match(shell, /\.xterm\.focus \{[^}]*outline:/, "focused terminal surface is visible");
    assert.match(
        shell,
        /\.xterm \.composition-view \{[^}]*background: var\(--color/,
        "composition view uses theme variables"
    );
    // Font floor: no bare sub-1.6vh font-size left in panel CSS.
    for (const file of fs.readdirSync(new URL("../../src/assets/css", import.meta.url))) {
        const css = read(`src/assets/css/${file}`);
        for (const match of css.matchAll(/font-size: ([\d.]+)vh/g)) {
            assert.ok(Number(match[1]) >= 1.6, `${file}: font-size ${match[1]}vh needs the max(..., 9px) floor`);
        }
    }
});

test("quality: dead edexState mirrors, lastAccessed, duplicate Icon/Smoothie types are gone", () => {
    assert.doesNotMatch(read("src/renderer/boot.ts"), /edexState\.(settings|theme) =/);
    assert.doesNotMatch(read("src/renderer/panels.ts"), /edexState\.mods =/);
    assert.doesNotMatch(read("src/renderer/context.ts"), /settings\?: RendererSettings|theme\?: Theme|mods\?: Mods/);
    const rendererFiles = [
        "src/renderer/components/filesystemState.ts",
        "src/renderer/components/DocReader.svelte",
        "src/renderer/components/MediaPlayer.svelte",
        "src/renderer/components/Conninfo.svelte",
        "src/renderer/components/Cpuinfo.svelte",
        "src/renderer/components/SettingsEditor.svelte",
    ];
    for (const file of rendererFiles) {
        assert.doesNotMatch(read(file), /lastAccessed/, `${file}: mtimeMs rename`);
        assert.doesNotMatch(
            read(file),
            /type Icon = \{ width: number; height: number; svg: string \}/,
            `${file}: Icon type unified`
        );
        assert.doesNotMatch(read(file), /type (TimeSeriesLike|SmoothieChartLike) =/, `${file}: Smoothie types unified`);
    }
    assert.doesNotMatch(
        read("src/renderer/components/SettingsEditor.svelte"),
        /split\(\/\[\\\\\/\]\/\)/,
        "shell basename comes from shellQuote"
    );
});
