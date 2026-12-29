import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createComponentHarness } from "./componentMount.mjs";
import { installFakeTimers } from "./fakeTimers.mjs";
import { waitFor } from "./waitFor.mjs";

let dom;
let bundle;
let mountInto;
let unmountInto;
const harness = createComponentHarness({
    name: "panels-media-boot",
    stubLazyScripts: true,
    entry: ({ component, src }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { default as RamWatcher } from ${component("RamWatcher.svelte")};`,
        `export { default as Conninfo } from ${component("Conninfo.svelte")};`,
        `export { default as MediaPlayer } from ${component("MediaPlayer.svelte")};`,
        `export { UpdateChecker } from ${src("src/renderer/updateChecker.ts")};`,
        `export { boot, reportBootFailure, waitForFonts, initGraphicalErrorHandling } from ${src("src/renderer/boot.ts")};`,
        `export { prepareEarlyTerminal } from ${src("src/renderer/initUI.ts")};`,
    ],
    setup(w) {
        // happy-dom has no FontFaceSet; boot waits on fonts.ready.
        Object.defineProperty(w.document, "fonts", { value: { ready: Promise.resolve() }, configurable: true });
        w.theme = { r: 170, g: 207, b: 209, colors: { light_black: "#000" }, terminal: {} };
        w.settings = { clockHours: 24, termFontSize: 15, allowWindowed: true, audio: false };
        w.mods = { netstat: { offline: false, iface: "eth0" }, globe: { addTemporaryConnectedMarker() {} } };
        w.edexAppInfo = { platform: "linux" };
        w.edexPaths = { userData: "/data", themesDir: "/data/themes", keyboardsDir: "/data/keyboards" };
        w.passwordMode = "true";
        w.audioManager = Object.fromEntries(
            ["folder", "info", "denied", "error", "alarm", "stdout"].map((name) => [name, { play() {} }])
        );
        w.keyboard = { detach() {}, attach() {}, container: { dataset: {} } };
        w.currentTerm = 0;
        w.term = { 0: { term: { focus() {} }, cwd: "/home" } };
        w.si = {};
        w.edex = {
            app: { getUptime: async () => 90061, getAppInfo: async () => ({ terminalPort: 3000 }), focus() {} },
            fs: {},
            log: { log() {} },
            shell: { openExternal() {} },
            update: { checkForUpdate: async () => ({ status: "latest" }) },
            sysinfo: { onUpdate() {}, subscribe() {}, setActive() {} },
            shortcuts: {
                onTrigger() {},
                unregisterAll() {},
                registerAll: async () => ({ registered: [], failed: [] }),
            },
            window: { onResize() {}, onLeaveFullscreen() {}, toggleFullscreen: async () => false },
            clipboard: { readText: async () => "", writeText: async () => {} },
        };
    },
});

before(
    async () => {
        ({ dom, bundle, mountInto, unmountInto } = await harness.ensure());
    },
    { timeout: 120000 }
);

const GIB = 1073742000;

test("RamWatcher: grid thresholds, info/swap text, zero-total and bad-value frames keep previous", async () => {
    const w = dom.window;
    let mem = {
        total: 16 * GIB,
        active: 8 * GIB,
        available: 12 * GIB,
        free: 4 * GIB,
        used: 12 * GIB,
        swapused: 1 * GIB,
        swaptotal: 4 * GIB,
    };
    let memCalls = 0;
    w.si = {
        mem: async () => {
            memCalls++;
            return mem;
        },
    };
    const mounted = mountInto(bundle.RamWatcher);
    try {
        await waitFor(
            () => mounted.target.querySelector("#mod_ramwatcher_info")?.textContent === "USING 8 OUT OF 16 GiB",
            "ram info paints"
        );
        const points = [...mounted.target.querySelectorAll("#mod_ramwatcher_pointmap > div")];
        assert.equal(points.length, 440);
        assert.equal(points.filter((p) => p.className.endsWith("active")).length, 220, "half the grid active");
        assert.equal(points.filter((p) => p.className.endsWith("available")).length, 220);
        assert.equal(points.filter((p) => p.className.endsWith("free")).length, 0);
        assert.equal(mounted.target.querySelector("#mod_ramwatcher_swapbar").value, 25);
        assert.equal(mounted.target.querySelector("#mod_ramwatcher_swaptext").textContent, "1 GiB");

        // total: 0 is the proxy fallback shape: previous frame stays.
        mem = { total: 0, active: 0, available: 0, free: 0, used: 0, swapused: 0, swaptotal: 0 };
        mounted.instance.updateInfo();
        await waitFor(() => memCalls >= 2, "zero-total poll ran");
        bundle.flushSync(() => {});
        assert.equal(mounted.target.querySelector("#mod_ramwatcher_info").textContent, "USING 8 OUT OF 16 GiB");

        // free+used != total throws inside the handler; the
        // updating flag must reset so the next poll still runs.
        mem = { total: 16 * GIB, active: 8 * GIB, available: 12 * GIB, free: 1, used: 1, swapused: 0, swaptotal: 0 };
        mounted.instance.updateInfo();
        await waitFor(() => memCalls >= 3, "bad-value poll ran");
        mem = {
            total: 16 * GIB,
            active: 4 * GIB,
            available: 8 * GIB,
            free: 8 * GIB,
            used: 8 * GIB,
            swapused: 0,
            swaptotal: 0,
        };
        mounted.instance.updateInfo();
        await waitFor(
            () => mounted.target.querySelector("#mod_ramwatcher_info")?.textContent === "USING 4 OUT OF 16 GiB",
            "poll recovers after bad values"
        );
        assert.equal(mounted.target.querySelector("#mod_ramwatcher_swapbar").value, 0, "no swap: 0, not NaN");
    } finally {
        await unmountInto(mounted);
    }
});

test("RamWatcher: overlapping updateInfo calls share one mem() flight", async () => {
    const w = dom.window;
    let memCalls = 0;
    let release;
    w.si = {
        mem: () => {
            memCalls++;
            return new Promise((resolve) => {
                release = () =>
                    resolve({
                        total: 16 * GIB,
                        active: 8 * GIB,
                        available: 12 * GIB,
                        free: 4 * GIB,
                        used: 12 * GIB,
                        swapused: 0,
                        swaptotal: 0,
                    });
            });
        },
    };
    const mounted = mountInto(bundle.RamWatcher);
    try {
        // onMount already started one flight.
        mounted.instance.updateInfo();
        mounted.instance.updateInfo();
        assert.equal(memCalls, 1, "in-flight guard");
        release();
        await waitFor(
            () => mounted.target.querySelector("#mod_ramwatcher_info")?.textContent === "USING 8 OUT OF 16 GiB",
            "released flight paints"
        );
    } finally {
        await unmountInto(mounted);
    }
});

test("Conninfo: Mb/s conversion, totals, offline zeroes without polling, chart stop on destroy", async () => {
    const w = dom.window;
    const series = [];
    const charts = [];
    w.TimeSeries = class {
        constructor() {
            this.appends = [];
            this.maxValue = 0;
            this.minValue = 0;
            series.push(this);
        }
        append(time, value) {
            this.appends.push(value);
        }
    };
    w.SmoothieChart = class {
        constructor(options) {
            this.options = options;
            this.stopped = 0;
            charts.push(this);
        }
        addTimeSeries() {}
        streamTo() {}
        stop() {
            this.stopped++;
        }
        start() {}
    };
    let statsCalls = 0;
    w.mods = { netstat: { offline: false, iface: "eth0" } };
    w.si = {
        networkStats: async (iface) => {
            statsCalls++;
            assert.equal(iface, "eth0");
            return [{ tx_sec: 250000, rx_sec: 125000, tx_bytes: 1500, rx_bytes: 2500000 }];
        },
    };
    const mounted = mountInto(bundle.Conninfo);
    try {
        await waitFor(
            () => mounted.target.querySelector("#mod_conninfo h1 i")?.textContent === "UP 2.00 DOWN 1.00",
            "traffic paints in Mb/s"
        );
        assert.equal(charts.length, 2);
        assert.equal(charts[0].options.minValue, 0, "upload chart floored at 0");
        assert.equal(charts[1].options.maxValue, 0, "download chart capped at 0");
        assert.deepEqual(series[0].appends, [2]);
        assert.deepEqual(series[1].appends, [-1]);
        assert.match(mounted.target.querySelector("#mod_conninfo h2 i").textContent, /OUT, .* IN$/);

        // Offline: zero appends, overlay class, no si poll.
        w.mods.netstat.offline = true;
        const callsBefore = statsCalls;
        mounted.instance.updateInfo();
        bundle.flushSync(() => {});
        assert.equal(statsCalls, callsBefore, "offline does not poll");
        assert.deepEqual(series[0].appends, [2, 0]);
        assert.deepEqual(series[1].appends, [-1, 0]);
        assert.equal(mounted.target.querySelector("#mod_conninfo").className, "offline");

        // No iface yet is offline too.
        w.mods.netstat.offline = false;
        w.mods.netstat.iface = null;
        mounted.instance.updateInfo();
        bundle.flushSync(() => {});
        assert.equal(statsCalls, callsBefore);
        assert.equal(mounted.target.querySelector("#mod_conninfo").className, "offline");
    } finally {
        await unmountInto(mounted);
    }
    assert.ok(
        charts.every((chart) => chart.stopped >= 1),
        "charts stopped on destroy"
    );
});

function mediaIcons() {
    return Object.fromEntries(
        ["play", "pause", "volume", "mute", "fullscreen", "fullscreen-exit"].map((name) => [
            name,
            { width: 24, height: 24, svg: `<path data-icon="${name}"/>` },
        ])
    );
}

test("MediaPlayer audio: media.src from mediaUrl, play/pause state, time/progress, mute toggle, destroy pauses", async () => {
    const w = dom.window;
    const mediaUrlPaths = [];
    w.edex.fs = {
        mediaUrl: async (path) => {
            mediaUrlPaths.push(path);
            return "http://127.0.0.1:9/media?token=x";
        },
    };
    const mounted = mountInto(bundle.MediaPlayer, { type: "audio", path: "/home/song.mp3", icons: mediaIcons() });
    const media = mounted.target.querySelector("audio");
    let plays = 0;
    let pauses = 0;
    media.play = () => plays++;
    media.pause = () => pauses++;
    media.load = () => {};
    try {
        assert.deepEqual(mediaUrlPaths, ["/home/song.mp3"]);
        // src is set on the media element itself (no <source>
        // child), so load() runs against the real URL.
        await waitFor(() => media.getAttribute("src")?.includes("token=x"), "src assigned");
        assert.ok(media.src.includes("token=x"), "media.src carries the mediaUrl");
        assert.equal(media.querySelector("source"), null, "no <source> element");
        assert.equal(mounted.target.querySelector('[role="alert"]'), null, "no error state on success");
        assert.equal(mounted.target.querySelector(".media_controls").getAttribute("data-state"), "visible");
        assert.equal(mounted.target.querySelector(".fs"), null, "audio has no fullscreen button");
        assert.equal(media.controls, false);

        // Loading until metadata: aria-busy and inert controls.
        const container = mounted.target.querySelector(".media_container");
        assert.equal(container.getAttribute("aria-busy"), "true");
        const playpause = mounted.target.querySelector(".playpause");
        assert.equal(playpause.getAttribute("tabindex"), "-1");
        playpause.click();
        assert.equal(plays, 0, "play is inert while loading");
        media.dispatchEvent(new w.Event("loadedmetadata"));
        await waitFor(() => container.getAttribute("aria-busy") === "false", "loading clears on metadata");
        assert.equal(playpause.getAttribute("tabindex"), "0");
        playpause.click();
        assert.equal(plays, 1, "paused media plays on click");
        Object.defineProperty(media, "paused", { value: false, configurable: true });
        media.dispatchEvent(new w.Event("play"));
        assert.equal(playpause.getAttribute("data-state"), "pause");
        playpause.click();
        assert.equal(pauses, 1, "playing media pauses on click");
        Object.defineProperty(media, "paused", { value: true, configurable: true });
        media.dispatchEvent(new w.Event("pause"));
        assert.equal(playpause.getAttribute("data-state"), "play");

        Object.defineProperty(media, "currentTime", { value: 3661, configurable: true });
        Object.defineProperty(media, "duration", { value: 7200, configurable: true });
        media.dispatchEvent(new w.Event("timeupdate"));
        assert.equal(mounted.target.querySelector(".media_time").textContent, "01:01:01");
        assert.equal(mounted.target.querySelector(".progress_bar").style.width, "50%");

        const volumeIcon = mounted.target.querySelector(".volume_icon");
        volumeIcon.click();
        assert.equal(media.muted, true);
        assert.match(volumeIcon.innerHTML, /data-icon="mute"/);
        volumeIcon.click();
        assert.equal(media.muted, false);
        assert.match(volumeIcon.innerHTML, /data-icon="volume"/);
    } finally {
        await unmountInto(mounted);
    }
    assert.ok(pauses >= 2, "destroy pauses the media");
    assert.equal(media.getAttribute("src"), null, "destroy clears src");
});

test("MediaPlayer video: fullscreen toggle state; mediaUrl failure logs, shows alert, leaves src unset", async () => {
    const w = dom.window;
    const logs = [];
    w.edex.log = { log: (...args) => logs.push(args) };
    w.edex.fs = {
        mediaUrl: async () => {
            throw new Error("not granted");
        },
    };
    const mounted = mountInto(bundle.MediaPlayer, { type: "video", path: "/home/clip.mp4", icons: mediaIcons() });
    const media = mounted.target.querySelector("video");
    media.pause = () => {};
    media.load = () => {};
    const container = mounted.target.querySelector(".media_container");
    let fullscreenRequests = 0;
    container.requestFullscreen = () => {
        fullscreenRequests++;
        return Promise.resolve();
    };
    Object.defineProperty(document, "fullscreenElement", { value: null, configurable: true });
    try {
        await waitFor(() => logs.length === 1, "mediaUrl failure logged");
        assert.equal(logs[0][0], "error");
        assert.match(String(logs[0][1]), /MediaPlayer: Error: not granted/);
        assert.equal(media.getAttribute("src"), null, "failed mediaUrl leaves src unset");
        assert.equal(media.querySelector("source"), null, "no <source> element");
        await waitFor(() => mounted.target.querySelector('[role="alert"]'), "error state shown");
        assert.match(
            mounted.target.querySelector('[role="alert"]').textContent,
            /Failed to load media/,
            "failure surfaces as an alert, not a silent empty player"
        );

        const button = mounted.target.querySelector(".fs");
        assert.ok(button, "video has a fullscreen button");
        assert.equal(button.getAttribute("data-state"), "go-fullscreen");
        // loadError inerts fullscreen like every other control.
        assert.equal(button.getAttribute("tabindex"), "-1");
        assert.equal(container.getAttribute("aria-busy"), "false");
        button.click();
        assert.equal(fullscreenRequests, 0, "fullscreen is inert on load error");
    } finally {
        await unmountInto(mounted);
    }

    // Success mount: fullscreen toggle follows fullscreenchange.
    w.edex.fs = { mediaUrl: async () => "http://127.0.0.1:9/media?token=<redacted>" };
    const ok = mountInto(bundle.MediaPlayer, { type: "video", path: "/home/clip.mp4", icons: mediaIcons() });
    const okMedia = ok.target.querySelector("video");
    okMedia.pause = () => {};
    okMedia.load = () => {};
    const okContainer = ok.target.querySelector(".media_container");
    okContainer.requestFullscreen = () => {
        fullscreenRequests++;
        return Promise.resolve();
    };
    try {
        await waitFor(() => okMedia.getAttribute("src")?.includes("token=<redacted>"), "src assigned");
        okMedia.dispatchEvent(new w.Event("loadedmetadata"));
        const button = ok.target.querySelector(".fs");
        await waitFor(() => button.getAttribute("tabindex") === "0", "controls live after metadata");
        button.click();
        assert.equal(fullscreenRequests, 1);
        const container = okContainer;
        // UI follows fullscreenchange only: a request that has
        // not landed (or is rejected) must not hide controls
        // or the cursor on a windowed player.
        assert.equal(container.getAttribute("data-fullscreen"), "false");
        assert.equal(button.getAttribute("data-state"), "go-fullscreen");
        Object.defineProperty(document, "fullscreenElement", { value: container, configurable: true });
        document.dispatchEvent(new w.Event("fullscreenchange"));
        assert.equal(container.getAttribute("data-fullscreen"), "true");
        assert.equal(button.getAttribute("data-state"), "cancel-fullscreen");
        assert.match(button.innerHTML, /data-icon="fullscreen-exit"/);
        assert.equal(container.style.cursor, "none");
        assert.ok(ok.target.querySelector(".media_controls").classList.contains("fullscreen_hidden"));
        // Esc exit: same event path restores cursor/controls.
        Object.defineProperty(document, "fullscreenElement", { value: null, configurable: true });
        document.dispatchEvent(new w.Event("fullscreenchange"));
        assert.equal(container.getAttribute("data-fullscreen"), "false");
        assert.equal(button.getAttribute("data-state"), "go-fullscreen");
        assert.equal(container.style.cursor, "default");
        assert.ok(!ok.target.querySelector(".media_controls").classList.contains("fullscreen_hidden"));
    } finally {
        await unmountInto(ok);
    }
});

test("UpdateChecker: latest/dev/failed/rejected log paths, unknown status silent", async () => {
    const w = dom.window;
    const logs = [];
    w.edex.log = { log: (...args) => logs.push(args) };
    const cases = [
        [{ status: "latest" }, [["info", "UpdateChecker: Running latest version."]]],
        [{ status: "dev" }, [["info", "UpdateChecker: Running an unreleased, development version."]]],
        [
            { status: "failed", error: "boom" },
            [
                ["note", "UpdateChecker: Could not fetch latest release from GitHub's API."],
                ["debug", "Error: boom"],
            ],
        ],
        [{ status: "something-else" }, []],
    ];
    for (const [result, expected] of cases) {
        logs.length = 0;
        w.edex.update = { checkForUpdate: async () => result };
        new bundle.UpdateChecker();
        await waitFor(() => logs.length === expected.length, `logs for ${result.status}`);
        assert.deepEqual(logs, expected, result.status);
        assert.equal(document.querySelector("[id^='modal_']"), null, `no modal for ${result.status}`);
    }
    logs.length = 0;
    w.edex.update = {
        checkForUpdate: async () => {
            throw new Error("offline");
        },
    };
    new bundle.UpdateChecker();
    await waitFor(() => logs.length === 2, "rejection logs");
    assert.deepEqual(logs, [
        ["note", "UpdateChecker: Could not fetch latest release from GitHub's API."],
        ["debug", "Error: Error: offline"],
    ]);
});

test("UpdateChecker: available shows escaped tag modal; link opens externally", async () => {
    const w = dom.window;
    const logs = [];
    const opened = [];
    w.edex.log = { log: (...args) => logs.push(args) };
    w.edex.shell = { openExternal: (url) => opened.push(url) };
    w.edex.update = {
        checkForUpdate: async () => ({
            status: "available",
            tag: "<b>v9.9.9</b>",
            url: "https://example.invalid/releases/v9",
        }),
    };
    new bundle.UpdateChecker();
    await waitFor(() => document.querySelector("a[data-update-url]"), "update modal link");
    const link = document.querySelector("a[data-update-url]");
    const modalEl = link.closest("[id^='modal_']");
    assert.ok(modalEl, "modal mounted");
    assert.equal(modalEl.querySelector("b"), null, "tag is escaped, not markup");
    assert.match(modalEl.textContent, /<b>v9\.9\.9<\/b> is now available/);
    link.click();
    assert.deepEqual(opened, ["https://example.invalid/releases/v9"]);
    assert.deepEqual(logs, [["info", "UpdateChecker: New version <b>v9.9.9</b> available."]]);
    const modal = Object.values(w.modals).find((m) => `modal_${m.id}` === modalEl.id);
    modal?.close();
    await waitFor(() => !document.getElementById(modalEl.id), "modal closed");
});

test("renderer boot: reportBootFailure creates/reuses boot screen; waitForFonts races fonts.ready", async () => {
    document.body.replaceChildren();
    bundle.reportBootFailure(new Error("kaboom"));
    const screen = document.getElementById("boot_screen");
    assert.ok(screen, "boot screen created");
    assert.match(screen.textContent, /eDEX-UI failed to start: kaboom/);
    assert.match(screen.textContent, /Check settings\.json/);
    bundle.reportBootFailure("plain string failure");
    assert.equal(document.querySelectorAll("#boot_screen").length, 1, "same screen reused");
    assert.match(screen.textContent, /plain string failure/);
    // Failure over the aria-hidden boot log: the alert must be
    // exposed to AT, replace the log, and centre on screen.
    screen.setAttribute("aria-hidden", "true");
    screen.append(document.createTextNode("stale boot log line"));
    bundle.reportBootFailure(new Error("second kaboom"));
    assert.equal(screen.getAttribute("aria-hidden"), null, "alert is not aria-hidden");
    assert.equal(screen.getAttribute("role"), "alert");
    assert.equal(screen.getAttribute("class"), "center", "error is centred, not bottom-aligned");
    assert.doesNotMatch(screen.textContent, /stale boot log line/, "old boot content cleared");
    assert.doesNotMatch(screen.textContent, /plain string failure/, "previous error replaced");
    assert.match(screen.textContent, /second kaboom/);
    assert.equal(await bundle.waitForFonts(), await document.fonts.ready);
    // Stalled fonts.ready: the 3s race resolves with the
    // FontFaceSet itself instead of holding initUI forever.
    const realFonts = document.fonts;
    const stalledFonts = { ready: new Promise(() => {}) };
    Object.defineProperty(document, "fonts", { value: stalledFonts, configurable: true });
    const timers = installFakeTimers();
    try {
        let settled = false;
        const waiting = bundle.waitForFonts().then((fonts) => {
            settled = true;
            return fonts;
        });
        await timers.advance(2999);
        assert.equal(settled, false, "still waiting before the timeout");
        await timers.advance(1);
        assert.equal(await waiting, stalledFonts, "timeout resolves with document.fonts");
    } finally {
        timers.restore();
        Object.defineProperty(document, "fonts", { value: realFonts, configurable: true });
    }
    document.body.replaceChildren();
});

test("renderer boot: graphical error handling opens an error modal and logs", async () => {
    const w = dom.window;
    const logs = [];
    w.edex.log = { log: (...args) => logs.push(args) };
    bundle.initGraphicalErrorHandling();
    assert.deepEqual(w.edexErrorsModals, []);
    w.onerror("script died", "views://mainview/index.html", 12, 3, new Error("script died"));
    assert.equal(w.edexErrorsModals.length, 1);
    assert.deepEqual(logs, [
        ["error", "Error: script died: script died"],
        ["debug", "at views://mainview/index.html 12:3"],
    ]);
    const modal = w.edexErrorsModals[0];
    modal.close();
    await waitFor(() => !document.getElementById(`modal_${modal.id}`), "error modal closed");
});

test("renderer boot: IPC failure rejects boot() before publishing settings", async () => {
    const w = dom.window;
    const previousSettings = w.settings;
    w.edex.app = {
        getAppInfo: async () => {
            throw new Error("bridge down");
        },
        getPaths: async () => ({}),
        focus() {},
    };
    w.edex.settings = {
        getSettings: async () => ({ theme: "tron" }),
        getShortcuts: async () => [],
        getWindowState: async () => ({}),
        getThemeOverride: async () => null,
        getKbOverride: async () => null,
    };
    await assert.rejects(bundle.boot(), /bridge down/);
    assert.equal(w.settings, previousSettings, "settings not half-published");
});

test("renderer boot: bad theme falls back to tron; nointro publishes state and skips boot screen", async () => {
    const w = dom.window;
    const themeRequests = [];
    const loadedThemes = [];
    let shortcutsRegistered = 0;
    let focused = 0;
    const bootScreen = document.createElement("section");
    bootScreen.id = "boot_screen";
    document.body.replaceChildren(bootScreen);
    w.edex.app = {
        getAppInfo: async () => ({ platform: "linux", argv: { nointro: false, nocursor: false }, terminalPort: 3000 }),
        getPaths: async () => ({ userData: "/data", themesDir: "/data/themes", keyboardsDir: "/data/keyboards" }),
        focus: () => focused++,
    };
    w.edex.settings = {
        getSettings: async () => ({ theme: "missing-theme", nointro: true, audio: false }),
        getShortcuts: async () => [],
        getWindowState: async () => ({}),
        getThemeOverride: async () => null,
        getKbOverride: async () => null,
    };
    w.edex.assets = {
        getTheme: async (name) => {
            themeRequests.push(name);
            return { name };
        },
    };
    w.edex.sysinfo = { onUpdate() {}, subscribe() {}, setActive() {} };
    const realLoadTheme = w._loadTheme;
    w._loadTheme = async (theme) => {
        loadedThemes.push(theme.name);
        if (theme.name === "missing-theme") throw new Error("no such theme");
    };
    w.edex.shortcuts = {
        onTrigger() {},
        unregisterAll() {},
        registerAll: async (shortcuts) => {
            shortcutsRegistered++;
            assert.deepEqual(shortcuts, []);
            return { registered: [], failed: [] };
        },
    };
    // Panel CSS links and initUI are out of scope here: swallow
    // links, hold fonts pending. Pending fonts alone no longer
    // holds initUI — waitForFonts races a 3s timeout, and the
    // detached chain firing after this file (globals restored,
    // assets stub gone) failed whichever later test was running.
    // The fake clock captures that timer; restoring discards it,
    // so the chain can never fire into another file.
    const head = document.head;
    const realAppend = head.appendChild.bind(head);
    head.appendChild = (node) => (node.tagName === "LINK" ? node : realAppend(node));
    const realFonts = document.fonts;
    Object.defineProperty(document, "fonts", { value: { ready: new Promise(() => {}) }, configurable: true });
    const timers = installFakeTimers();
    try {
        await bundle.boot();
        // xterm vendor import cannot resolve from the test
        // bundle; its rejection is boot's to ignore, not ours.
        bundle.prepareEarlyTerminal()?.catch(() => {});
        assert.deepEqual(themeRequests, ["missing-theme", "tron"], "fallback theme fetched");
        assert.deepEqual(loadedThemes, ["missing-theme", "tron"]);
        assert.equal(w.settings.theme, "tron", "settings rewritten to fallback");
        assert.equal(w.settings.nointroOverride, false);
        assert.equal(shortcutsRegistered, 1);
        assert.equal(focused, 1);
        assert.equal(document.getElementById("boot_screen"), null, "nointro removes boot screen");
        assert.ok(document.getElementById("main_shell"), "early terminal shell prepared");
        assert.ok(w.audioManager, "audio manager constructed");
        assert.equal(typeof w.si, "object", "sysinfo proxy installed");
        assert.ok(timers.pendingDelays().includes(3000), "initUI held on the fake-clock fonts timeout");
    } finally {
        timers.restore();
        head.appendChild = realAppend;
        Object.defineProperty(document, "fonts", { value: realFonts, configurable: true });
        w._loadTheme = realLoadTheme;
    }
});
