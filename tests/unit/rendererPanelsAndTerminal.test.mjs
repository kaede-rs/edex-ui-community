// Round 6 renderer fixes: re-entry guards, disabled/loading/empty
// states, grid navigation, editor save state, connect timeout.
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
import { attachFilesystem } from "./filesystemHarness.mjs";
import { waitFor } from "./waitFor.mjs";

let dom;
let bundle;
let mountInto;
let unmountInto;

afterEach(restoreWebSocketStub);

const harness = createComponentHarness({
    name: "round6-renderer",
    stubLazyScripts: true,
    entry: ({ component }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { Modal } from ${component("modalApi.ts")};`,
        `export { FilesystemState } from ${component("filesystemState.ts")};`,
        `export { default as Toplist } from ${component("Toplist.svelte")};`,
        `export { default as DocReader } from ${component("DocReader.svelte")};`,
        `export { default as Cpuinfo } from ${component("Cpuinfo.svelte")};`,
        `export { default as RamWatcher } from ${component("RamWatcher.svelte")};`,
        `export { default as HardwareInspector } from ${component("HardwareInspector.svelte")};`,
        `export { default as MediaPlayer } from ${component("MediaPlayer.svelte")};`,
        `export { default as TerminalClient } from ${component("TerminalClient.svelte")};`,
        `export { default as SettingsEditor, writeFile } from ${component("SettingsEditor.svelte")};`,
    ],
    setup(w) {
        w.theme = { r: 1, g: 2, b: 3, colors: { light_black: "#000" }, terminal: {} };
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
            clockHours: 24,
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
            maxmindAccountId: "",
            maxmindLicenseKey: "",
        };
        w.edexAppInfo = { platform: "linux", resolvedShell: "/bin/bash" };
        w.edexPaths = { userData: "/data", themesDir: "/data/themes", keyboardsDir: "/data/keyboards" };
        stubEscapeHtml(w);
        w._delay = async () => {};
        w.audioManager = Object.fromEntries(
            ["folder", "info", "denied", "error", "alarm", "scan"].map((name) => [name, { play() {} }])
        );
        w.keyboard = { detach() {}, attach() {}, container: { dataset: {} } };
        w.currentTerm = 0;
        w.term = { 0: { term: { focus() {} }, cwd: "/home", write() {}, writelr() {} } };
        w.mods = { netstat: { iface: "eth0" }, globe: { addTemporaryConnectedMarker() {} } };
        w.si = {
            processesTop: async () => ({ list: [] }),
            processes: async () => ({ list: [] }),
            mem: async () => ({
                free: 1,
                used: 3,
                total: 4,
                active: 2,
                available: 3,
                swapused: 1,
                swaptotal: 2,
            }),
            system: async () => ({ manufacturer: "Acme", model: "Box" }),
            chassis: async () => ({ type: "Desktop" }),
            fsSize: async () => [],
            blockDevices: async () => [],
            cpu: async () => ({ cores: 4, manufacturer: "Acme ", brand: "Chip" }),
            currentLoad: async () => ({ cpus: [{ load: 10 }, { load: 20 }, { load: 30 }, { load: 40 }] }),
            cpuTemperature: async () => ({ max: 50 }),
            cpuCurrentSpeed: async () => ({ avg: 2, max: 3 }),
            processesCount: async () => ({ all: 42 }),
        };
        w.TimeSeries = class {
            append() {}
        };
        w.SmoothieChart = class {
            addTimeSeries() {}
            streamTo() {}
            stop() {}
            render() {}
        };
        w.edex = {
            assets: {
                getIcons: async (names) =>
                    Object.fromEntries(names.map((name) => [name, { width: 24, height: 24, svg: "<path/>" }])),
                matchIcons: async (names) => names.map(() => ""),
            },
            fs: {
                mediaUrl: async () => "http://127.0.0.1/media",
                readFileBytes: async () => new Uint8Array(),
                onFsChanged: () => () => {},
                unwatch() {},
                watchDir() {},
                listDir: async () => [],
            },
            terminal: { send() {}, onMessage: () => () => {}, getConnection: async () => ({ port: 3000, token: "x" }) },
            app: { getAppInfo: async () => ({ terminalPort: 3000 }) },
            log: { log() {} },
        };
    },
    afterSetup(w, loaded) {
        w.Modal = loaded.Modal;
        w.writeFile = loaded.writeFile;
    },
});

before(
    async () => {
        ({ dom, bundle, mountInto, unmountInto } = await harness.ensure());
    },
    { timeout: 120000 }
);

const icons = Object.fromEntries(
    [
        "play",
        "pause",
        "volume",
        "mute",
        "fullscreen",
        "fullscreen-exit",
        "zoom-in",
        "zoom-out",
        "backwards",
        "forwards",
    ].map((name) => [name, { width: 24, height: 24, svg: "<path/>" }])
);

test("Toplist process modal does not reopen while open; sort refreshes at once", async () => {
    const w = dom.window;
    let calls = 0;
    w.si.processes = async () => {
        calls++;
        return {
            list: [
                { pid: 2, name: "b", user: "u", cpu: 1, mem: 1, state: "running", started: new Date().toISOString() },
                { pid: 1, name: "a", user: "u", cpu: 9, mem: 1, state: "running", started: new Date().toISOString() },
            ],
        };
    };
    const mounted = mountInto(bundle.Toplist);
    try {
        mounted.instance.processList();
        mounted.instance.processList();
        assert.equal(document.querySelectorAll("#processContainer").length, 1, "one process modal");
        assert.equal(document.querySelectorAll("#processList").length, 1, "no duplicate tbody id");
        await waitFor(() => document.querySelector("#processList td.pid")?.textContent === "1", "default sort rows");
        const beforeClick = calls;
        document.querySelector("#processContainer th.pid").click();
        await waitFor(() => calls > beforeClick, "sort click refetches immediately");
        await waitFor(
            () => document.querySelector("#processList td.pid")?.textContent === "2",
            "PID descending applied"
        );
    } finally {
        await unmountInto(mounted);
        await closeModals(dom);
    }
});

test("disabled, sticky-header, overflow-wrap and aria-disabled styles exist", () => {
    const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
    assert.match(read("src/assets/css/main.css"), /:disabled\s*\{[^}]*opacity/);
    assert.match(read("src/assets/css/main.css"), /:disabled[^}]*cursor:\s*default/);
    assert.match(read("src/assets/css/modal.css"), /button:disabled:hover/);
    assert.match(read("src/assets/css/modal.css"), /overflow-wrap:\s*anywhere/);
    assert.match(read("src/assets/css/mod_processlist.css"), /position:\s*sticky/);
    assert.match(read("src/assets/css/media_player.css"), /aria-disabled="true"/);
    assert.match(read("src/renderer/main.ts"), /try\s*\{[\s\S]*mount\(App[\s\S]*catch[\s\S]*reportBootFailure/);
    assert.match(
        read("src/renderer/components/LocationGlobe.svelte"),
        /setAttribute\("role", "img"\)[\s\S]*aria-label/
    );
});

test("DocReader shows zoom and loading status, then clears busy on error", async () => {
    const mounted = mountInto(bundle.DocReader, { path: "/home/a.pdf", icons, iconcolor: "red" });
    try {
        assert.match(mounted.target.textContent, /100%/, "zoom level visible");
        const root = mounted.target.firstElementChild;
        assert.equal(root.getAttribute("aria-busy"), "true");
        assert.match(mounted.target.querySelector("[role='status']")?.textContent ?? "", /Loading/);
        await waitFor(() => mounted.target.querySelector("[role='alert']"), "load error surfaces");
        assert.equal(root.getAttribute("aria-busy"), "false");
    } finally {
        await unmountInto(mounted);
    }
});

test("Cpuinfo placeholder while loading; one core labels # 1 - 1 with no second group", async () => {
    const w = dom.window;
    const realCpu = w.si.cpu;
    let resolveCpu;
    w.si.cpu = () =>
        new Promise((resolve) => {
            resolveCpu = resolve;
        });
    const mounted = mountInto(bundle.Cpuinfo);
    try {
        const root = mounted.target.querySelector("#mod_cpuinfo");
        assert.equal(root.getAttribute("aria-busy"), "true");
        assert.match(root.textContent, /CPU USAGE/);
        assert.match(root.textContent, /--/);
        resolveCpu({ cores: 1, manufacturer: "Acme ", brand: "Chip" });
        await waitFor(() => /#\s*1\s*-\s*1/.test(root.textContent), "single-core label");
        assert.doesNotMatch(root.textContent, /#\s*2\s*-/);
        assert.equal(root.getAttribute("aria-busy"), "false");
    } finally {
        w.si.cpu = realCpu;
        await unmountInto(mounted);
    }
});

test("RamWatcher and HardwareInspector placeholders are not zero/NONE", async () => {
    const w = dom.window;
    const realMem = w.si.mem;
    const realSystem = w.si.system;
    let resolveMem;
    let resolveSystem;
    w.si.mem = () =>
        new Promise((resolve) => {
            resolveMem = resolve;
        });
    w.si.system = () =>
        new Promise((resolve) => {
            resolveSystem = resolve;
        });
    const ram = mountInto(bundle.RamWatcher);
    const hw = mountInto(bundle.HardwareInspector);
    try {
        assert.match(ram.target.textContent, /USING -- OUT OF -- GiB/);
        assert.equal(ram.target.querySelector("#mod_ramwatcher").getAttribute("aria-busy"), "true");
        assert.equal(ram.target.querySelector("#mod_ramwatcher_swapbar").hasAttribute("value"), false);
        assert.doesNotMatch(hw.target.textContent, /NONE/);
        assert.match(hw.target.textContent, /--/);
        assert.equal(hw.target.querySelector("#mod_hardwareInspector").getAttribute("aria-busy"), "true");
        resolveMem({ free: 1, used: 3, total: 4, active: 2, available: 3, swapused: 1, swaptotal: 2 });
        resolveSystem({ manufacturer: "Acme", model: "Box" });
        await waitFor(
            () => /USING/.test(ram.target.textContent) && !/USING --/.test(ram.target.textContent),
            "ram loaded"
        );
        await waitFor(() => /Acme/.test(hw.target.textContent), "hardware loaded");
        assert.equal(ram.target.querySelector("#mod_ramwatcher").getAttribute("aria-busy"), "false");
        assert.equal(hw.target.querySelector("#mod_hardwareInspector").getAttribute("aria-busy"), "false");
    } finally {
        w.si.mem = realMem;
        w.si.system = realSystem;
        await unmountInto(ram);
        await unmountInto(hw);
    }
});

test("MediaPlayer load failure disables controls", async () => {
    const w = dom.window;
    const realMediaUrl = w.edex.fs.mediaUrl;
    w.edex.fs.mediaUrl = async () => {
        throw new Error("no media");
    };
    const mounted = mountInto(bundle.MediaPlayer, { type: "video", path: "/home/v.mp4", icons });
    try {
        await waitFor(() => mounted.target.querySelector("[role='alert']"), "media error shown");
        for (const selector of [".playpause", ".progress", ".volume_icon", ".volume"]) {
            const el = mounted.target.querySelector(selector);
            assert.equal(el.getAttribute("aria-disabled"), "true", selector);
            assert.equal(el.getAttribute("tabindex"), "-1", selector);
        }
    } finally {
        w.edex.fs.mediaUrl = realMediaUrl;
        await unmountInto(mounted);
    }
});

test("SettingsEditor number bounds and empty monitor select", async () => {
    const mounted = mountInto(bundle.SettingsEditor, { keyboards: [], themes: [], monitors: [], ifaces: [] });
    try {
        const font = mounted.target.querySelector("#settingsEditor-termFontSize");
        assert.equal(font.getAttribute("min"), "6");
        assert.equal(font.getAttribute("max"), "72");
        assert.equal(font.getAttribute("step"), "1");
        const volume = mounted.target.querySelector("#settingsEditor-audioVolume");
        assert.equal(volume.getAttribute("min"), "0");
        assert.equal(volume.getAttribute("max"), "1");
        assert.ok(volume.getAttribute("step"));
        const port = mounted.target.querySelector("#settingsEditor-port");
        assert.equal(port.getAttribute("min"), "1024");
        assert.equal(port.getAttribute("max"), "65529");
        assert.equal(port.getAttribute("step"), "1");
        const monitor = mounted.target.querySelector("#settingsEditor-monitor");
        assert.equal(monitor.disabled, true, "no monitor choice is not a focus stop");
        assert.match(monitor.textContent, /--/);
    } finally {
        await unmountInto(mounted);
    }
});

test("filesystem grid arrows move by row, PageDown by page, empty dir is labelled", async () => {
    const state = attachFilesystem(bundle);
    const empty = document.createElement("p");
    empty.id = "fs_disp_empty";
    empty.hidden = true;
    document.getElementById("filesystem").appendChild(empty);
    try {
        await state.render([
            { name: "Show disks", type: "showDisks" },
            { name: "Go up", type: "up" },
        ]);
        assert.equal(empty.hidden, false, "empty directory placeholder shown");
        assert.match(empty.textContent, /Empty/);

        const files = Array.from({ length: 12 }, (_, i) => ({
            name: `f${i}.txt`,
            path: `/home/f${i}.txt`,
            type: "file",
            category: "file",
        }));
        await state.render(files);
        assert.equal(empty.hidden, true, "placeholder hidden once files exist");
        const container = document.getElementById("fs_disp_container");
        [...container.children].forEach((el, i) => {
            Object.defineProperty(el, "offsetWidth", { configurable: true, get: () => 100 });
            Object.defineProperty(el, "offsetHeight", { configurable: true, get: () => 100 });
            Object.defineProperty(el, "offsetTop", { configurable: true, get: () => Math.floor(i / 3) * 100 });
        });
        Object.defineProperty(container, "clientHeight", { configurable: true, get: () => 300 });
        const press = (key) => {
            document.activeElement.dispatchEvent(
                new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
            );
            return Number(document.activeElement.dataset.fsIndex);
        };
        container.children[0].focus();
        assert.equal(press("ArrowDown"), 3, "down moves one visual row");
        assert.equal(press("ArrowRight"), 4);
        assert.equal(press("ArrowUp"), 1);
        assert.equal(press("ArrowLeft"), 0);
        assert.equal(press("PageDown"), 9, "page moves visible rows");
        assert.equal(press("PageUp"), 0);
    } finally {
        state.destroy();
    }
});

test("editor shows unsaved and saving states; unsupported file opens an info modal", async () => {
    const w = dom.window;
    const state = attachFilesystem(bundle);
    let resolveWrite;
    w.edex.fs.lookupMime = async (ext) => (ext === "txt" ? "text/plain" : "application/zip");
    w.edex.fs.getMimeCharset = async (type) => (type === "text/plain" ? "UTF-8" : null);
    w.edex.fs.readFile = async () => "hello";
    w.edex.fs.writeFile = () =>
        new Promise((resolve) => {
            resolveWrite = resolve;
        });
    try {
        await state.openFile({ name: "a.txt", path: "/home/a.txt", type: "file" });
        const editor = document.querySelector(".modal_popup textarea");
        assert.ok(editor, "editor opened");
        editor.value = "hello!";
        editor.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
        const modal = editor.closest(".modal_popup");
        assert.match(modal.textContent, /Unsaved changes/);
        const save = [...modal.querySelectorAll("button")].find((b) => b.textContent === "Save to Disk");
        save.click();
        await waitFor(() => /Saving/.test(modal.textContent), "saving state shown");
        resolveWrite();
        await waitFor(() => /File saved\./.test(modal.textContent), "saved state shown");
        await closeModals(dom);

        await state.openFile({ name: "a.zip", path: "/home/a.zip", type: "file" });
        await waitFor(() => /Cannot open/.test(document.body.textContent), "unsupported file explained");
        assert.match(document.body.textContent, /a\.zip/);
    } finally {
        state.destroy();
        await closeModals(dom);
    }
});

test("filesystem attach re-call releases the previous subscription", async () => {
    const w = dom.window;
    const state = attachFilesystem(bundle);
    let unsubscribes = 0;
    let subscribes = 0;
    w.edex.fs.onFsChanged = () => {
        subscribes++;
        return () => unsubscribes++;
    };
    const refs = {
        container: document.getElementById("filesystem"),
        filesContainer: document.getElementById("fs_disp_container"),
        spaceBarEl: document.getElementById("fs_space_bar"),
        spaceBarText: document.getElementById("sb_text"),
        spaceBarProgress: document.getElementById("sb_bar"),
    };
    try {
        state.attach(refs, false);
        state.attach(refs, false);
        assert.equal(subscribes, 2);
        assert.equal(unsubscribes, 1, "first subscription released on re-attach");
    } finally {
        state.destroy();
        assert.equal(unsubscribes, 2);
    }
});

test("Modal onclose exception does not propagate out of close", async () => {
    const warnings = [];
    const realWarn = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
        const modal = new bundle.Modal({ type: "info", title: "t", message: "m" }, () => {
            throw new Error("onclose boom");
        });
        modal.close();
        assert.equal(modal.closed, true);
        assert.ok(warnings.length >= 1, "onclose failure warned");
    } finally {
        console.warn = realWarn;
        await closeModals(dom);
    }
});

test("TerminalClient connect attempt times out when getConnection never answers", { timeout: 15000 }, async () => {
    const w = dom.window;
    w.Terminal = class {
        constructor() {
            this.cols = 80;
            this.rows = 24;
            this.options = {};
            this.modes = {};
        }
        loadAddon() {}
        open(element) {
            const textarea = document.createElement("textarea");
            textarea.className = "xterm-helper-textarea";
            element.appendChild(textarea);
        }
        focus() {}
        attachCustomKeyEventHandler() {}
        resize(cols, rows) {
            this.cols = cols;
            this.rows = rows;
        }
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
    stubWebSocket(
        class {
            static OPEN = 1;
        }
    );
    w.edex.terminal.send = () => {};
    w.edex.terminal.onMessage = () => () => {};
    w.edex.terminal.getConnection = () => new Promise(() => {});
    const parent = document.createElement("pre");
    parent.id = "terminal6";
    document.body.appendChild(parent);
    const handle = {};
    let closed = null;
    try {
        bundle.flushSync(() =>
            bundle.mount(bundle.TerminalClient, {
                target: parent,
                props: { options: { role: "client", parentId: "terminal6", port: 3006 }, handle },
            })
        );
        handle.onclose = (e) => {
            closed = e;
        };
        await waitFor(() => closed !== null, "connect timeout closes the terminal", 8000);
        assert.match(String(closed?.message ?? closed), /timed out/i);
    } finally {
        handle.destroy?.();
        parent.remove();
    }
});
