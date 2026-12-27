import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createComponentHarness, stubEscapeHtml, closeAllModals as closeModals } from "./componentMount.mjs";
import { waitFor, sleep } from "./waitFor.mjs";

let dom;
let bundle;
let mountInto;
let unmountInto;

const harness = createComponentHarness({
    name: "renderer-state",
    entry: ({ component, src }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { Modal } from ${component("modalApi.ts")};`,
        `export { default as Toplist } from ${component("Toplist.svelte")};`,
        `export { default as Keyboard } from ${component("Keyboard.svelte")};`,
        `export { keyboardApi } from ${component("keyboardState.ts")};`,
        `export { default as FuzzyFinder } from ${component("FuzzyFinder.svelte")};`,
        `export { writeSettingsFile, default as SettingsEditor } from ${component("SettingsEditor.svelte")};`,
        `export { FilesystemState } from ${component("filesystemState.ts")};`,
        `export { scheduleSmoothieChart } from ${src("src/renderer/smoothieScheduler.ts")};`,
        `export { initSystemInformationProxy } from ${src("src/renderer/siProxy.ts")};`,
    ],
    setup(w) {
        w.theme = { r: 1, g: 2, b: 3, colors: { light_black: "#000" }, terminal: {} };
        w.settings = { excludeThreadsFromToplist: false, shell: "/bin/bash" };
        w.shortcuts = [{ trigger: "Ctrl+L", type: "shell", action: "ls", linebreak: true, enabled: true }];
        w.edexAppInfo = { platform: "linux", resolvedShell: "/bin/bash" };
        w.edexPaths = { userData: "/data", themesDir: "/data/themes", keyboardsDir: "/data/keyboards" };
        stubEscapeHtml(w);
        w._delay = async () => {};
        w.audioManager = Object.fromEntries(
            ["folder", "info", "denied", "error", "alarm", "stdin", "granted"].map((name) => [name, { play() {} }])
        );
        w.keyboard = { detach() {}, attach() {}, container: { dataset: {} } };
        w.currentTerm = 0;
        w.term = { 0: { term: { focus() {} }, cwd: "/home", write() {}, writelr() {} } };
        w.si = { fsSize: async () => [], blockDevices: async () => [] };
        w.passwordMode = "true";
        w.mods = { netstat: { iface: "eth0", offline: false }, globe: { addTemporaryConnectedMarker: async () => {} } };
        w.useAppShortcut = async () => true;
        w.fsDisp = { cwd: [], dirpath: "/home" };
        w.edex = {
            assets: {
                getIcons: async (names) =>
                    Object.fromEntries(names.map((name) => [name, { width: 24, height: 24, svg: "<path/>" }])),
                matchIcons: async (names) => names.map(() => ""),
            },
            fs: {
                resolvePath: async (base, file) => `${base}/${file}`,
                listDir: async () => [],
                watchDir() {},
                unwatch() {},
                onFsChanged: () => () => {},
            },
            settings: { saveSettings: async () => {} },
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

const closeAllModals = () => closeModals(dom);

test("Toplist does not mutate siProxy's shared process list", async () => {
    const w = dom.window;
    const shared = {
        list: Array.from({ length: 7 }, (_, i) => ({
            pid: i + 1,
            name: `proc${i}`,
            user: "u",
            cpu: i,
            mem: i,
            state: "running",
            started: new Date().toISOString(),
        })),
    };
    w.si = { processesTop: async () => shared, processes: async () => shared };
    w.settings.excludeThreadsFromToplist = false;
    const mounted = mountInto(bundle.Toplist);
    try {
        await waitFor(() => mounted.target.querySelectorAll("#mod_toplist_table tr").length === 5, "top5 rendered");
        mounted.instance.updateList();
        await sleep(20);
        assert.equal(shared.list.length, 7, "shared list not spliced");
        assert.deepEqual(
            shared.list.map((p) => p.pid),
            [1, 2, 3, 4, 5, 6, 7],
            "shared list not re-sorted in place"
        );
        // Modal merge path: same-name rows accumulate into copies only.
        shared.list[1].name = shared.list[0].name;
        w.settings.excludeThreadsFromToplist = true;
        mounted.instance.processList();
        await waitFor(() => document.querySelectorAll("#processList tr").length === 6, "merged rows rendered");
        mounted.instance.processList();
        await sleep(50);
        assert.equal(shared.list[0].cpu, 0, "merge does not accumulate into shared rows");
        assert.equal(shared.list.length, 7);
    } finally {
        w.settings.excludeThreadsFromToplist = false;
        await closeAllModals();
        await unmountInto(mounted);
    }
});

test("Modal does not mutate caller buttons and closes without audio", async () => {
    const w = dom.window;
    const buttons = [{ label: "Select", action: () => {} }];
    const first = new bundle.Modal({ type: "custom", title: "t", html: "", buttons });
    assert.equal(buttons.length, 1, "Close not pushed into caller array");
    const denied = w.audioManager.denied;
    w.audioManager.denied = undefined;
    let closed = 0;
    first.onclose = () => closed++;
    try {
        first.close();
        assert.equal(closed, 1, "onclose fires despite missing denied sound");
    } finally {
        w.audioManager.denied = denied;
    }
    await closeAllModals();
    const second = new bundle.Modal({ type: "custom", title: "t", html: "", buttons });
    const labels = [...document.querySelectorAll(`#modal_${second.id} button`)].map((b) => b.textContent);
    assert.deepEqual(labels, ["Select", "Close"], "reopen does not accumulate Close buttons");
    await closeAllModals();
});

test("Keyboard shell shortcut writes only the command, no trigger char", async () => {
    const w = dom.window;
    const writes = [];
    w.term = {
        0: {
            term: { focus() {} },
            write: (s) => writes.push(["write", s]),
            writelr: (s) => writes.push(["writelr", s]),
        },
    };
    const mounted = mountInto(bundle.Keyboard, { layout: { row: [{ name: "L", cmd: "l" }] } });
    try {
        bundle.keyboardApi.container.dataset.isCtrlOn = "true";
        bundle.keyboardApi.pressKey({ dataset: { cmd: "l" } });
        assert.deepEqual(writes, [["writelr", "ls"]]);
    } finally {
        bundle.keyboardApi.container.dataset.isCtrlOn = "false";
        await unmountInto(mounted);
    }
});

test("Settings save drops unknown/runtime keys and failure leaves memory untouched", async () => {
    const w = dom.window;
    const fields = [
        "shell",
        "shellArgs",
        "cwd",
        "env",
        "username",
        "keyboard",
        "theme",
        "termFontSize",
        "audio",
        "audioVolume",
        "disableFeedbackAudio",
        "pingAddr",
        "clockHours",
        "port",
        "monitor",
        "nointro",
        "nocursor",
        "iface",
        "allowWindowed",
        "keepGeometry",
        "excludeThreadsFromToplist",
        "hideDotfiles",
        "fsListView",
        "experimentalGlobeFeatures",
        "experimentalFeatures",
        "externalIpLookup",
        "geoIpLookup",
        "maxmindAccountId",
        "maxmindLicenseKey",
    ];
    document.body.insertAdjacentHTML(
        "beforeend",
        fields.map((f) => `<input id="settingsEditor-${f}" value="">`).join("") + `<h6 id="settingsEditorStatus"></h6>`
    );
    document.getElementById("settingsEditor-shell").value = "/bin/zsh";
    document.getElementById("settingsEditor-theme").value = "cyborg";
    document.getElementById("settingsEditor-keyboard").value = "fr-FR";
    const beforeSettings = {
        shell: "/bin/bash",
        iface: false,
        futureKey: "keep-me",
        nointroOverride: true,
        nocursorOverride: true,
    };
    w.settings = beforeSettings;
    let saved;
    w.edex.settings.saveSettings = async (draft) => {
        saved = draft;
        throw new Error("disk full");
    };
    await bundle.writeSettingsFile();
    assert.equal(w.settings, beforeSettings, "failed save does not replace in-memory settings");
    assert.equal("futureKey" in saved, false, "unknown key not sent (strict schema would reject the save)");
    assert.equal("nointroOverride" in saved, false, "runtime override not persisted");
    assert.equal("nocursorOverride" in saved, false, "runtime override not persisted");
    assert.equal(saved.theme, "cyborg", "theme field is a save target");
    assert.equal(saved.keyboard, "fr-FR", "keyboard field is a save target");
    assert.equal(saved.iface, false, "blank iface stays auto");
    w.edex.settings.saveSettings = async (draft) => {
        saved = draft;
    };
    await bundle.writeSettingsFile();
    assert.equal(w.settings.shell, "/bin/zsh");
    assert.equal("futureKey" in w.settings, false);
    assert.equal(w.settings.nointroOverride, true, "override stays in force in memory after save");
    assert.equal(w.settings.nocursorOverride, true, "override stays in force in memory after save");
    for (const f of fields) document.getElementById(`settingsEditor-${f}`)?.remove();
    document.getElementById("settingsEditorStatus")?.remove();
});

test("FilesystemState disk usage, destroy guard and restart", async () => {
    const w = dom.window;
    document.body.insertAdjacentHTML(
        "beforeend",
        `<section id="filesystem"><h3 class="title"><p>FILESYSTEM</p><p id="fs_disp_title_dir"></p></h3>` +
            `<div id="fs_disp_container"></div><div id="fs_space_bar"><h3 id="sb_text"></h3>` +
            `<progress id="sb_bar"></progress></div></section>`
    );
    w.si = { fsSize: async () => [], blockDevices: async () => [] };
    let subscriptions = 0;
    w.edex.fs.onFsChanged = () => {
        subscriptions++;
        return () => {};
    };
    w.settings = { hideDotfiles: false, fsListView: false, cwd: "/home" };
    const state = new bundle.FilesystemState();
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
    await state.renderDiskUsage({ mount: "/", use: Number.NaN, size: 200, used: 50 });
    assert.match(document.getElementById("sb_text").innerHTML, /used <strong>25%<\/strong>/);
    state.destroy();
    assert.equal(await state.render([]), false, "no render after destroy");
    assert.equal(await state.readFS("/home"), false, "no read after destroy");
    state.start();
    assert.equal(subscriptions, 1, "start after destroy re-subscribes");
    await sleep(20);
    state.destroy();
    document.getElementById("filesystem")?.remove();
});

test("FuzzyFinder ArrowUp wraps to last row; No-results arrows are safe", async () => {
    const w = dom.window;
    w.fsDisp = {
        cwd: [
            { name: "alpha.txt", type: "file" },
            { name: "beta.txt", type: "file" },
            { name: "gamma.txt", type: "file" },
        ],
        dirpath: "/home",
    };
    const handle = {};
    w.activeFuzzyFinder = handle;
    const mounted = mountInto(bundle.FuzzyFinder, { handle });
    try {
        const input = document.getElementById("fuzzyFinder");
        assert.ok(input, "fuzzy input mounted");
        input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
        await sleep(20);
        assert.equal(
            document.querySelector("li.fuzzyFinderMatchSelected")?.textContent,
            "gamma.txt",
            "ArrowUp from first wraps to last"
        );
        handle.search("zzz-no-match");
        await sleep(20);
        // The placeholder row is shown but is not a selectable
        // option: nothing is selected, and arrows neither select
        // it nor throw.
        const rows = [...document.querySelectorAll("#fuzzyFinder-results li")];
        assert.equal(rows[0]?.textContent, "No results", "placeholder row shown");
        assert.equal(document.querySelector("li.fuzzyFinderMatchSelected"), null, "placeholder is not selected");
        assert.ok(!input.getAttribute("aria-activedescendant"), "no active descendant without a match");
        for (const key of ["ArrowDown", "ArrowUp"]) {
            input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true }));
            await sleep(20);
            assert.equal(
                document.querySelector("li.fuzzyFinderMatchSelected"),
                null,
                `${key} on No results selects nothing`
            );
            assert.equal(
                document.querySelector("#fuzzyFinder-results li")?.textContent,
                "No results",
                `${key} leaves the placeholder row in place`
            );
        }
    } finally {
        await closeAllModals();
        await unmountInto(mounted);
    }
});

test("smoothie scheduler renders on one shared loop and dispose stops it", async () => {
    let renders = 0;
    let stopped = 0;
    const chart = {
        streamTo() {},
        stop() {
            stopped++;
        },
        render() {
            renders++;
        },
    };
    const scheduled = bundle.scheduleSmoothieChart(chart, null, 500);
    assert.equal(stopped, 1, "chart's own RAF cancelled");
    await waitFor(() => renders >= 3, "shared loop renders");
    scheduled.dispose();
    const atDispose = renders;
    await sleep(150);
    assert.equal(renders, atDispose, "no renders after dispose");
});

test("smoothie scheduler isolates a throwing chart from the others", async () => {
    let renders = 0;
    const bad = {
        streamTo() {},
        stop() {},
        render() {
            throw new Error("chart boom");
        },
    };
    const good = {
        streamTo() {},
        stop() {},
        render() {
            renders++;
        },
    };
    const realWarn = console.warn;
    let warnings = 0;
    console.warn = () => warnings++;
    const scheduledBad = bundle.scheduleSmoothieChart(bad, null, 500);
    const scheduledGood = bundle.scheduleSmoothieChart(good, null, 500);
    try {
        await waitFor(() => renders >= 3, "good chart keeps rendering beside a throwing one");
        assert.equal(warnings, 1, "throwing chart warns once, not per tick");
    } finally {
        scheduledBad.dispose();
        scheduledGood.dispose();
        console.warn = realWarn;
    }
});

test("siProxy coalesces fsSize IPC within TTL", async () => {
    const w = dom.window;
    let calls = 0;
    w.edex.sysinfo = {
        onUpdate() {},
        subscribe() {},
        setActive() {},
        setIface() {},
        call: async (type) => {
            calls++;
            assert.equal(type, "fsSize");
            return [{ mount: "/", use: 50, size: 200, used: 100 }];
        },
    };
    bundle.initSystemInformationProxy();
    const [a, b] = await Promise.all([w.si.fsSize(), w.si.fsSize()]);
    assert.equal(calls, 1, "duplicate fsSize polls share one IPC invoke");
    assert.equal(a, b);
});

test("SettingsEditor iface options include the detected iface once, after the configured one", async () => {
    const w = dom.window;
    const previousSettings = w.settings;
    const previousIface = w.mods.netstat.iface;
    w.settings = {
        shell: "/bin/bash",
        shellArgs: "",
        cwd: "/home",
        env: "",
        username: "",
        keyboard: "en-US",
        theme: "tron",
        termFontSize: 15,
        audio: true,
        audioVolume: 1,
        disableFeedbackAudio: false,
        port: 3000,
        pingAddr: "1.1.1.1",
        clockHours: 24,
        monitor: 0,
        nointro: false,
        nocursor: false,
        iface: "wlan0",
        allowWindowed: false,
        keepGeometry: true,
        excludeThreadsFromToplist: true,
        hideDotfiles: false,
        fsListView: false,
        experimentalGlobeFeatures: false,
        externalIpLookup: true,
        geoIpLookup: false,
        maxmindAccountId: "",
        maxmindLicenseKey: "",
        experimentalFeatures: false,
    };
    // Detected iface differs from the configured one; the option
    // list from openSettings excludes only the detected value.
    w.mods.netstat.iface = "eth0";
    const mounted = mountInto(bundle.SettingsEditor, {
        keyboards: [],
        themes: [],
        monitors: [],
        ifaces: ["wlan0", "lo"],
    });
    try {
        const options = [...document.querySelectorAll("#settingsEditor-iface option")].map((o) => o.textContent);
        assert.deepEqual(options, ["wlan0", "eth0", "lo"], "configured first, detected included, no duplicates");
    } finally {
        await unmountInto(mounted);
        w.settings = previousSettings;
        w.mods.netstat.iface = previousIface;
    }
});

test("Keyboard modifier release only clears its own hold", async () => {
    const w = dom.window;
    w.term = { 0: { term: { focus() {} }, write() {}, writelr() {} } };
    const layout = {
        row: [
            { name: "CTRL", cmd: "ESCAPED|-- CTRL: LEFT" },
            { name: "CTRL", cmd: "ESCAPED|-- CTRL: RIGHT" },
            { name: "A", cmd: "a" },
        ],
    };
    const mounted = mountInto(bundle.Keyboard, { layout });
    try {
        const container = bundle.keyboardApi.container;
        const [ctrlLeft, ctrlRight] = [...mounted.target.querySelectorAll(".keyboard_key")];
        const physical = (code) => ({ key: "Control", code, repeat: false, getModifierState: () => false });
        const press = (el) => el.onmousedown({ preventDefault() {} });

        // Physical hold survives a mouse crossing the on-screen key.
        bundle.keyboardApi.keydownHandler(physical("ControlLeft"));
        assert.equal(container.dataset.isCtrlOn, "true");
        ctrlLeft.onmouseleave();
        assert.equal(container.dataset.isCtrlOn, "true", "unpressed on-screen key clears nothing");
        document.onkeyup(physical("ControlLeft"));
        assert.equal(container.dataset.isCtrlOn, "false");

        // On-screen hold + physical other side: releasing either
        // one alone keeps the modifier.
        press(ctrlLeft);
        bundle.keyboardApi.keydownHandler(physical("ControlRight"));
        ctrlLeft.onmouseleave();
        assert.equal(container.dataset.isCtrlOn, "true", "physical right ctrl still held");
        document.onkeyup(physical("ControlRight"));
        assert.equal(container.dataset.isCtrlOn, "false");

        // Two on-screen sides: one mouseup keeps the other hold.
        press(ctrlLeft);
        press(ctrlRight);
        ctrlLeft.onmouseup();
        assert.equal(container.dataset.isCtrlOn, "true", "right on-screen ctrl still held");
        ctrlRight.onmouseleave();
        assert.equal(container.dataset.isCtrlOn, "false");
    } finally {
        await unmountInto(mounted);
    }
});

test("smoothie scheduler interval clears the charts' limitFPS gate", async () => {
    const chart = { streamTo() {}, stop() {}, render() {} };
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    let delay;
    globalThis.setInterval = (fn, ms) => {
        delay = ms;
        return 1;
    };
    globalThis.clearInterval = () => {};
    try {
        const scheduled = bundle.scheduleSmoothieChart(chart, null, 500);
        scheduled.dispose();
    } finally {
        globalThis.setInterval = realSetInterval;
        globalThis.clearInterval = realClearInterval;
    }
    // render() skips when <1000/15ms since the last render
    // (integer-ms clock): an equal interval can land at 66ms and
    // drop a beat, so the tick must be just past the gate.
    assert.ok(delay > 1000 / 15 && delay <= 68, `interval ${delay}ms clears the 1000/15 gate`);
});
