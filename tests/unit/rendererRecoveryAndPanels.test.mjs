// Renderer recovery + panels: CSS cascade order,
// dead-tab recovery, main-terminal reconnect, single-flight saves and
// finder submit, netstat opt-out/loopback clearing, media drag/focus,
// cpuinfo build retry, GeoIP opt-out caching, adaptive globe fps.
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
import { clampLongTimers, installFakeTimers } from "./fakeTimers.mjs";
import { waitFor } from "./waitFor.mjs";
import { readSource } from "./fsHelpers.mjs";
import { createUseAppShortcut } from "../../src/renderer/appShortcut.ts";

let dom;
let bundle;
let mountInto;
let unmountInto;

afterEach(restoreWebSocketStub);

const harness = createComponentHarness({
    name: "renderer-recovery-panels",
    stubLazyScripts: true,
    entry: ({ component, src }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { Modal } from ${component("modalApi.ts")};`,
        `export { loadPanelClasses } from ${src("src/renderer/panels.ts")};`,
        `export { default as TerminalClient } from ${component("TerminalClient.svelte")};`,
        `export { default as SettingsEditor, writeFile, writeSettingsFile } from ${component("SettingsEditor.svelte")};`,
        `export { default as FuzzyFinder } from ${component("FuzzyFinder.svelte")};`,
        `export { default as Netstat } from ${component("Netstat.svelte")};`,
        `export { default as DocReader } from ${component("DocReader.svelte")};`,
        `export { default as MediaPlayer } from ${component("MediaPlayer.svelte")};`,
        `export { default as Cpuinfo } from ${component("Cpuinfo.svelte")};`,
        `export { default as LocationGlobe } from ${component("LocationGlobe.svelte")};`,
        `export { default as Sysinfo } from ${component("Sysinfo.svelte")};`,
        `export { default as HardwareInspector } from ${component("HardwareInspector.svelte")};`,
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
            ["folder", "info", "denied", "error", "alarm", "scan", "stdout"].map((name) => [name, { play() {} }])
        );
        w.keyboard = { detach() {}, attach() {}, container: { dataset: {} } };
        w.currentTerm = 0;
        w.term = { 0: { term: { focus() {} }, cwd: "/home", write() {}, writelr() {} } };
        w.mods = {
            netstat: { iface: "eth0", offline: false, ipinfo: null, geoLookup: async () => null },
            globe: { addTemporaryConnectedMarker: async () => {} },
        };
        w.fsDisp = { cwd: [], dirpath: "/home" };
        w.passwordMode = "true";
        w.si = {
            networkInterfaces: async () => [
                { iface: "eth0", operstate: "up", internal: false, ip4: "192.168.1.2", mac: "aa" },
            ],
            networkConnections: async () => [],
            system: async () => ({ manufacturer: "Acme", model: "Box" }),
            chassis: async () => ({ type: "Desktop" }),
            cpu: async () => ({ cores: 4, manufacturer: "Acme ", brand: "Chip" }),
            currentLoad: async () => ({ cpus: [{ load: 10 }, { load: 20 }, { load: 30 }, { load: 40 }] }),
            cpuTemperature: async () => ({ max: 50 }),
            cpuCurrentSpeed: async () => ({ avg: 2, max: 3 }),
            processesCount: async () => ({ all: 42 }),
            battery: async () => ({ hasBattery: false, isCharging: false, acConnected: true, percent: 100 }),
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
                writeFile: async () => {},
                resolvePath: async (dir, file) => `${dir}/${file}`,
            },
            settings: { saveSettings: async () => {} },
            geo: { ready: async () => true, lookup: async () => null },
            net: { getExternalIp: async () => "203.0.113.9", ping: async () => 5 },
            terminal: { send() {}, onMessage: () => () => {}, getConnection: async () => ({ port: 3000, token: "x" }) },
            app: { getAppInfo: async () => ({ terminalPort: 3000 }), getUptime: async () => 90061 },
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

test("panel CSS lands before extra_ratios and the theme style stays last (notype wins)", async () => {
    const head = document.head;
    // index.html order (tools/build-view.ts) + theme <style> appended by
    // _loadTheme before loadPanelClasses() runs in boot().
    for (const href of ["main", "modal", "boot_screen", "main_shell", "extra_ratios"]) {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.setAttribute("href", `assets/css/${href}.css`);
        head.appendChild(link);
    }
    const theming = document.createElement("style");
    theming.className = "theming";
    theming.textContent = "section#keyboard{display:none;} section#filesystem{width:100vw}";
    head.appendChild(theming);

    const pending = bundle.loadPanelClasses();
    const sheets = [...head.querySelectorAll("link[rel='stylesheet'], style.theming")];
    const order = sheets.map((el) => el.getAttribute("href") ?? "style.theming");
    const extraAt = order.indexOf("assets/css/extra_ratios.css");
    const themeAt = order.indexOf("style.theming");
    assert.ok(extraAt > 0, "extra_ratios present");
    assert.equal(themeAt, order.length - 1, `theme style last, got: ${order.join(", ")}`);
    for (const href of order) {
        if (href.startsWith("assets/css/mod_") || href.endsWith("keyboard.css") || href.endsWith("filesystem.css")) {
            assert.ok(order.indexOf(href) < extraAt, `${href} before extra_ratios`);
            assert.ok(order.indexOf(href) < themeAt, `${href} before theme injectCSS`);
        }
    }
    // notype injectCSS really carries the rules this order protects.
    const notype = JSON.parse(
        fs.readFileSync(new URL("../../src/assets/themes/tron-notype.json", import.meta.url), "utf8")
    );
    assert.match(notype.injectCSS, /section#keyboard\{display:none/);
    assert.match(notype.injectCSS, /section#filesystem\{[^}]*width:100vw/);
    for (const link of head.querySelectorAll("link[rel='stylesheet']")) link.onload?.();
    await pending;
});

test("tab shortcuts still move after the current extra tab died and was deleted", async () => {
    const calls = [];
    const useAppShortcut = createUseAppShortcut({ openFuzzyFinder: async () => {} });
    const previous = globalThis.window;
    globalThis.window = {
        currentTerm: 2,
        // Slot 2 deleted by initUI onclose; main + tab 1 survive.
        term: { 0: {}, 1: {} },
        fsDisp: {},
        audioManager: {},
        focusShellTab: async (i) => calls.push(i),
    };
    try {
        assert.equal(await useAppShortcut("PREVIOUS_TAB"), true);
        assert.equal(await useAppShortcut("NEXT_TAB"), true);
        assert.equal(await useAppShortcut("TAB_1"), true);
        assert.deepEqual(calls, [1, 0, 0]);
        // No terminal at all (intro): still dropped, never throws.
        globalThis.window.term = {};
        assert.equal(await useAppShortcut("PREVIOUS_TAB"), false);
    } finally {
        globalThis.window = previous;
    }
});

function stubTerminalGlobals() {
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
        write(_data, callback) {
            callback?.();
        }
        onData() {
            return { dispose() {} };
        }
        onBinary() {
            return { dispose() {} };
        }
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
}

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
        drop() {
            this.readyState = 3;
            this.onclose?.({ code: 1006 });
        }
    };
}

test(
    "main terminal reconnects after an established socket drops; extra tab still closes",
    { timeout: 15000 },
    async () => {
        const w = dom.window;
        stubTerminalGlobals();
        const sockets = [];
        stubWebSocket(fakeSocketClass(sockets));
        w.edex.terminal.send = () => {};
        w.edex.terminal.onMessage = () => () => {};
        w.edex.terminal.getConnection = async () => ({ port: 3000, token: "x" });
        w.edex.app.getAppInfo = async () => ({ terminalPort: 3000 });

        const parent = document.createElement("pre");
        parent.id = "terminal7";
        document.body.appendChild(parent);
        const handle = {};
        let closed = 0;
        bundle.flushSync(() =>
            bundle.mount(bundle.TerminalClient, {
                target: parent,
                props: { options: { role: "client", parentId: "terminal7", port: 3000, retryConnect: true }, handle },
            })
        );
        handle.onclose = () => closed++;
        const notices = [];
        handle.term.writeln = (line) => notices.push(line);
        try {
            await waitFor(() => sockets.length === 1, "first socket");
            sockets[0].open();
            assert.deepEqual(notices, [], "no notice on first connect");
            sockets[0].drop();
            await waitFor(() => sockets.length === 2, "reconnect socket after drop", 5000);
            assert.equal(closed, 0, "onclose not fired for a reconnectable drop");
            assert.ok(
                notices.some((line) => line.includes("reconnecting")),
                `reconnecting notice shown, got: ${notices.join(" | ")}`
            );
            sockets[1].open();
            assert.ok(
                notices.some((line) => line.includes("reconnected")),
                `reconnected notice shown, got: ${notices.join(" | ")}`
            );
            handle.write("echo hi\r");
            assert.ok(sockets[1].sent.includes("echo hi\r"), "input flows over the new socket");
        } finally {
            handle.destroy?.();
            parent.remove();
        }
        assert.equal(closed, 1, "destroy still closes exactly once");

        // Extra tab (no retryConnect): a drop is terminal, no reconnect.
        sockets.length = 0;
        const parent2 = document.createElement("pre");
        parent2.id = "terminal8";
        document.body.appendChild(parent2);
        const handle2 = {};
        let closed2 = 0;
        bundle.flushSync(() =>
            bundle.mount(bundle.TerminalClient, {
                target: parent2,
                props: { options: { role: "client", parentId: "terminal8", port: 3001 }, handle: handle2 },
            })
        );
        handle2.onclose = () => closed2++;
        try {
            await waitFor(() => sockets.length === 1, "extra socket");
            sockets[0].open();
            // Fake clock from the drop: a reconnect timer armed
            // here (250ms in the main-tab path) is captured and
            // fired by advance, so the 600ms negative window
            // costs no wall clock and cannot be outrun by load.
            const fakeTimers = installFakeTimers();
            try {
                sockets[0].drop();
                await fakeTimers.advance(600);
                assert.equal(closed2, 1, "extra tab closed");
                assert.equal(sockets.length, 1, "extra tab does not reconnect");
            } finally {
                fakeTimers.restore();
            }
        } finally {
            handle2.destroy?.();
            parent2.remove();
        }
    }
);

test("SettingsEditor save is single-flight and closing the modal mid-save does not throw", async () => {
    const w = dom.window;
    const previousSettings = w.settings;
    let saves = 0;
    let release;
    w.edex.settings.saveSettings = () => {
        saves++;
        return new Promise((resolve) => {
            release = resolve;
        });
    };
    const mounted = mountInto(bundle.SettingsEditor, { keyboards: [], themes: [], monitors: [], ifaces: [] });
    try {
        const first = bundle.writeSettingsFile();
        const second = bundle.writeSettingsFile();
        assert.equal(saves, 1, "double Save joins the in-flight save");
        // Modal closes while the save is in flight: status element goes away.
        await unmountInto(mounted);
        release();
        await first;
        await second;
        // Save with no editor open: no throw, no extra save.
        await bundle.writeSettingsFile();
        assert.equal(saves, 1);
    } finally {
        w.settings = previousSettings;
        w.edex.settings.saveSettings = async () => {};
        document.getElementById("settingsEditor")?.remove();
    }
});

test("FuzzyFinder submit is single-flight and a cancel during resolve writes nothing", async () => {
    const w = dom.window;
    const writes = [];
    w.term = { 0: { term: { focus() {} }, write: (text) => writes.push(text) } };
    w.currentTerm = 0;
    w.fsDisp = { cwd: [{ name: "a.txt", type: "file" }], dirpath: "/home" };
    let resolves = 0;
    let release;
    w.edex.fs.resolvePath = () => {
        resolves++;
        return new Promise((resolve) => {
            release = () => resolve("/home/a.txt");
        });
    };
    const handle = {};
    w.activeFuzzyFinder = handle;
    const mounted = mountInto(bundle.FuzzyFinder, { handle });
    try {
        const first = handle.submit();
        const second = handle.submit();
        assert.equal(resolves, 1, "double submit resolves once");
        release();
        await first;
        await second;
        assert.deepEqual(writes, ["'/home/a.txt'"], "written exactly once");
    } finally {
        await unmountInto(mounted);
        await closeModals(dom);
    }

    // Cancel (modal close) while resolvePath is pending: no write.
    writes.length = 0;
    const handle2 = {};
    w.activeFuzzyFinder = handle2;
    const mounted2 = mountInto(bundle.FuzzyFinder, { handle: handle2 });
    try {
        const pending = handle2.submit();
        handle2.disp.close();
        release();
        await pending;
        assert.deepEqual(writes, [], "cancelled submit writes nothing");
    } finally {
        await unmountInto(mounted2);
        await closeModals(dom);
        w.edex.fs.resolvePath = async (dir, file) => `${dir}/${file}`;
    }
});

test("Netstat clears external IP on opt-out, loopback state, and gates GeoIP lookup", async () => {
    const w = dom.window;
    const previousMods = w.mods;
    const previousSettings = w.settings;
    w.settings = { ...previousSettings, externalIpLookup: true, geoIpLookup: false, iface: false };
    let geoLookups = 0;
    w.edex.geo.ready = async () => true;
    w.edex.geo.lookup = async () => {
        geoLookups++;
        return { latitude: 35, longitude: 139 };
    };
    w.edex.net.getExternalIp = async () => "203.0.113.9";
    w.edex.net.ping = async () => 5;
    w.si.networkInterfaces = async () => [
        { iface: "eth0", operstate: "up", internal: false, ip4: "192.168.1.2", mac: "aa" },
    ];
    const mounted = mountInto(bundle.Netstat);
    try {
        // GeoIP off: geoLookup must not reach the bridge at all.
        assert.equal(await mounted.instance.geoLookup("203.0.113.9"), null);
        assert.equal(geoLookups, 0, "no bridge lookup while geoIpLookup is off");

        await waitFor(() => mounted.target.textContent.includes("203.0.113.9"), "external IP shown");
        assert.ok(w.mods.netstat.ipinfo, "ipinfo published");

        // Opt out after the fact: display + ipinfo clear on next poll.
        w.settings.externalIpLookup = false;
        await mounted.instance.updateInfo();
        await waitFor(() => !mounted.target.textContent.includes("203.0.113.9"), "external IP cleared");
        assert.equal(w.mods.netstat.ipinfo, undefined, "ipinfo cleared on opt-out");
        assert.match(mounted.target.textContent, /ONLINE/);

        // Loopback-only interface: STATE/PING must not stay stale ONLINE.
        w.settings.iface = "lo";
        w.si.networkInterfaces = async () => [
            { iface: "lo", operstate: "up", internal: true, ip4: "127.0.0.1", mac: "" },
        ];
        await mounted.instance.updateInfo();
        await waitFor(() => mounted.target.textContent.includes("OFFLINE"), "loopback shows OFFLINE");
        assert.match(mounted.target.textContent, /--ms/, "ping cleared on loopback");
        assert.equal(w.mods.netstat.offline, true);
    } finally {
        await unmountInto(mounted);
        w.mods = previousMods;
        w.settings = previousSettings;
    }
});

test("globe caches null geo results instead of re-looking-up every poll", async () => {
    const w = dom.window;
    const previousMods = w.mods;
    const previousGeo = w.settings.geoIpLookup;
    w.settings.geoIpLookup = true;
    let lookups = 0;
    w.mods = {
        netstat: {
            offline: false,
            ipinfo: null,
            geoLookup: async () => {
                lookups++;
                return null;
            },
        },
    };
    const mounted = mountInto(bundle.LocationGlobe);
    try {
        const api = w.mods.globe;
        await api.addConn("198.51.100.7");
        await api.addConn("198.51.100.7");
        await api.addTemporaryConnectedMarker("198.51.100.7");
        assert.equal(lookups, 1, "null geo IP looked up once, then cached");
        await api.addConn("198.51.100.8");
        assert.equal(lookups, 2, "a different IP still looks up");
        // GeoIP off: no lookup at all, cached or not.
        w.settings.geoIpLookup = false;
        await api.addConn("198.51.100.9");
        assert.equal(lookups, 2, "geoIpLookup off skips pin lookups");
    } finally {
        await unmountInto(mounted);
        w.mods = previousMods;
        w.settings.geoIpLookup = previousGeo;
    }
});

test("globe degrades frame rate when ticks are slow", { timeout: 15000 }, async () => {
    const w = dom.window;
    const previousMods = w.mods;
    const previousEncom = w.ENCOM;
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ json: async () => ({ tiles: [] }) });
    let ticks = 0;
    // Null while the globe builds (tick busy-waits 40ms of real
    // frame work); a number once the measurement window switches
    // to a fake performance.now that tick() advances by the same
    // 40ms, so EMA/interval math sees identical tick costs.
    let fakeNow = null;
    class SlowGlobe {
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
        tick() {
            ticks++;
            if (fakeNow !== null) {
                fakeNow += 40;
                return;
            }
            const until = performance.now() + 40;
            while (performance.now() < until) {
                // Busy tick: 40ms of frame work.
            }
        }
        addPin() {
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
    w.ENCOM = { Globe: SlowGlobe };
    w.mods = { netstat: { offline: true, ipinfo: null, geoLookup: async () => null } };
    // SlowGlobe needs a WebGL context to exist: happy-dom
    // returns null, which now (correctly) disables the globe.
    const canvasProto = w.HTMLCanvasElement.prototype;
    const realGetContext = canvasProto.getContext;
    canvasProto.getContext = () => ({ getExtension: () => ({ loseContext() {} }) });
    const timers = clampLongTimers(2000, 4000);
    const mounted = mountInto(bundle.LocationGlobe);
    try {
        await waitFor(() => w.mods.globe?.globe, "globe built");
        timers.restore();
        // Measurement on fake time: performance.now reports the
        // 40ms tick cost, setTimeout is manual, so the 500ms EMA
        // settle + 1000ms count window run without wall clock.
        // The one already-armed real animate timer (<=66ms) must
        // fire first and re-arm on the fake clock.
        const realSetTimeout = globalThis.setTimeout;
        const realPerformanceNow = performance.now.bind(performance);
        fakeNow = realPerformanceNow();
        performance.now = () => fakeNow;
        const fakeTimers = installFakeTimers();
        // The fake timer clock is wall time, but tick() no
        // longer consumes it: animate schedules its sleep as
        // interval - tickCost (66 - 40 = 26ms), so add the 40ms
        // tick cost back to every delay armed in the window or
        // ticks would land every 26 fake ms instead of 66.
        const fakeSetTimeout = globalThis.setTimeout;
        globalThis.setTimeout = (fn, delay, ...args) => fakeSetTimeout(fn, (delay || 0) + 40, ...args);
        try {
            await new Promise((resolve) => realSetTimeout(resolve, 100));
            await fakeTimers.advance(500); // EMA settles into the degraded rate.
            ticks = 0;
            await fakeTimers.advance(1000);
            assert.ok(ticks <= 17, `slow ticks degrade toward 15/10fps, got ${ticks} ticks in 1s`);
            assert.ok(ticks >= 3, "globe still animates");
        } finally {
            globalThis.setTimeout = fakeSetTimeout;
            fakeTimers.restore();
            performance.now = realPerformanceNow;
            fakeNow = null;
        }
    } finally {
        timers.restore();
        canvasProto.getContext = realGetContext;
        await unmountInto(mounted);
        w.mods = previousMods;
        if (previousEncom === undefined) delete w.ENCOM;
        else w.ENCOM = previousEncom;
        globalThis.fetch = previousFetch;
    }
});

test("MediaPlayer volume drag ends on blur; fullscreen controls stay while focused", { timeout: 10000 }, async () => {
    const mounted = mountInto(bundle.MediaPlayer, { type: "video", path: "/home/a.mp4", icons });
    try {
        // Controls stay inert until metadata lands.
        mounted.target.querySelector("video").dispatchEvent(new dom.window.Event("loadedmetadata"));
        const volume = mounted.target.querySelector(".volume");
        volume.getBoundingClientRect = () => ({ left: 0, width: 100, top: 0, height: 10, right: 100, bottom: 10 });
        volume.dispatchEvent(new dom.window.MouseEvent("mousedown", { clientX: 20, bubbles: true }));
        assert.equal(volume.getAttribute("aria-valuenow"), "20");
        document.dispatchEvent(new dom.window.MouseEvent("mousemove", { clientX: 80, bubbles: true }));
        assert.equal(volume.getAttribute("aria-valuenow"), "80", "drag follows the pointer");
        dom.window.dispatchEvent(new dom.window.Event("blur"));
        document.dispatchEvent(new dom.window.MouseEvent("mousemove", { clientX: 10, bubbles: true }));
        assert.equal(volume.getAttribute("aria-valuenow"), "80", "blur ends the drag");

        // Fullscreen + keyboard focus inside controls: auto-hide must not
        // hide the focused control.
        const container = mounted.target.querySelector(".media_container");
        const controls = mounted.target.querySelector(".media_controls");
        Object.defineProperty(document, "fullscreenElement", { value: container, configurable: true });
        document.dispatchEvent(new dom.window.Event("fullscreenchange"));
        const playpause = mounted.target.querySelector(".playpause");
        playpause.focus();
        // Fake clock: any 2000ms hide timer the mousemove arms is
        // captured and fired by advance, so the 2200ms window
        // costs no wall clock.
        const fakeTimers = installFakeTimers();
        try {
            container.dispatchEvent(new dom.window.MouseEvent("mousemove", { bubbles: true }));
            await fakeTimers.advance(2200);
            assert.equal(controls.classList.contains("fullscreen_hidden"), false, "focused controls stay visible");
        } finally {
            fakeTimers.restore();
        }
        Object.defineProperty(document, "fullscreenElement", { value: null, configurable: true });
        document.dispatchEvent(new dom.window.Event("fullscreenchange"));
    } finally {
        await unmountInto(mounted);
    }
});

test("Cpuinfo retries when chart construction fails after ready", { timeout: 15000 }, async () => {
    const w = dom.window;
    const previousChart = w.SmoothieChart;
    let constructions = 0;
    w.SmoothieChart = class {
        constructor() {
            constructions++;
            if (constructions === 1) throw new Error("chart boom");
        }
        addTimeSeries() {}
        streamTo() {}
        stop() {}
        render() {}
    };
    // The 2000ms init-retry delay runs immediately (clamped,
    // delay asserted below) instead of costing 2s of wall clock.
    const clamp = clampLongTimers(2000, 2000);
    const mounted = mountInto(bundle.Cpuinfo);
    try {
        await waitFor(() => /Avg\. 15%/.test(mounted.target.textContent), "usage updates after retry", 10000);
        assert.ok(constructions > 1, "construction retried");
        assert.ok(clamp.clamped.includes(2000), "retry delay is 2000ms");
    } finally {
        clamp.restore();
        await unmountInto(mounted);
        w.SmoothieChart = previousChart;
    }
});

test("long panel values ellipsize with titles; focus-visible and blink period styles exist", async () => {
    // Blink: no sub-0.34s infinite blink remains.
    for (const rel of ["src/assets/css/filesystem.css", "src/assets/css/modal.css"]) {
        const css = readSource(rel);
        assert.doesNotMatch(css, /animation-duration:\s*0\.1s/, `${rel} blink slowed`);
        assert.match(css, /animation-duration:\s*0\.34s/, `${rel} blink period >= 0.34s`);
    }
    // Ellipsis rules for the long-value surfaces.
    assert.match(readSource("src/assets/css/mod_cpuinfo.css"), /h2:first-child > i \{[^}]*text-overflow:\s*ellipsis/);
    assert.match(readSource("src/assets/css/mod_hardwareInspector.css"), /p \{[^}]*text-overflow:\s*ellipsis/);
    assert.match(readSource("src/assets/css/mod_netstat.css"), /h2:first-child > i \{[^}]*text-overflow:\s*ellipsis/);
    assert.match(readSource("src/assets/css/mod_sysinfo.css"), /p \{[^}]*text-overflow:\s*ellipsis/);
    assert.match(
        readSource("src/assets/css/filesystem.css"),
        /list-view > div#fs_disp_container:not\(\.disks\) > div > p\.fs_row_meta \{[^}]*white-space:\s*nowrap[^}]*text-overflow:\s*ellipsis/
    );
    // Focus-visible on the modal root and the DocReader root.
    assert.match(readSource("src/assets/css/modal.css"), /div\.modal_popup:focus-visible/);
    assert.match(readSource("src/assets/css/filesystem.css"), /\.doc_reader:focus-visible/);
    assert.match(readSource("src/renderer/components/DocReader.svelte"), /class="doc_reader"/);
    // A successful (queued) render clears a previous render error.
    assert.match(readSource("src/renderer/components/DocReader.svelte"), /rendered = true;[\s\S]{0,300}loadError = ""/);

    // Titles carry the full value where CSS ellipsizes.
    const hw = mountInto(bundle.HardwareInspector);
    try {
        await waitFor(() => hw.target.textContent.includes("Acme"), "hardware loaded");
        assert.equal(hw.target.querySelector("#mod_hardwareInspector_model").title, "Box");
        assert.equal(hw.target.querySelector("#mod_hardwareInspector_manufacturer").title, "Acme");
    } finally {
        await unmountInto(hw);
    }
    const sys = mountInto(bundle.Sysinfo);
    try {
        const values = [...sys.target.querySelectorAll("p[title]")];
        assert.ok(
            values.every((el) => el.title.length > 0),
            "sysinfo values carry titles"
        );
    } finally {
        await unmountInto(sys);
    }
});
