import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createComponentHarness, stubEscapeHtml, closeAllModals as closeModals } from "./componentMount.mjs";
import { attachFilesystem } from "./filesystemHarness.mjs";
import { waitFor } from "./waitFor.mjs";
import { readSource } from "./fsHelpers.mjs";

const { normalizeShellArgs } = require("../../src/lib/settingsNormalize.ts");

let dom;
let bundle;
let mountInto;
let unmountInto;

const harness = createComponentHarness({
    name: "renderer-component-hardening",
    entry: ({ component, src }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { Modal } from ${component("modalApi.ts")};`,
        `export { default as FuzzyFinder } from ${component("FuzzyFinder.svelte")};`,
        `export { default as Keyboard } from ${component("Keyboard.svelte")};`,
        `export { keyboardApi } from ${component("keyboardState.ts")};`,
        `export { default as SettingsEditor, joinShellArgs, writeSettingsFile } from ${component("SettingsEditor.svelte")};`,
        `export { default as MediaPlayer } from ${component("MediaPlayer.svelte")};`,
        `export { default as DocReader } from ${component("DocReader.svelte")};`,
        `export { default as Toplist } from ${component("Toplist.svelte")};`,
        `export { FilesystemState } from ${component("filesystemState.ts")};`,
        `export { chunkTerminalInput } from ${src("src/renderer/inputChunk.ts")};`,
    ],
    setup(w) {
        w.theme = { r: 1, g: 2, b: 3, colors: { light_black: "#000" }, terminal: {} };
        w.settings = { shell: "/bin/bash", excludeThreadsFromToplist: false };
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
            fsSize: async () => [],
            blockDevices: async () => [],
            processesTop: async () => ({ list: [] }),
            processes: async () => ({ list: [] }),
        };
        w.passwordMode = "true";
        w.mods = { netstat: { iface: "eth0", offline: false }, globe: { addTemporaryConnectedMarker: async () => {} } };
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
                mediaUrl: async () => "http://127.0.0.1/media?token=x",
                readFileBytes: async () => new Uint8Array(),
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

test("chunkTerminalInput keeps every frame under the server payload cap", () => {
    const big = "a".repeat(600_000) + "é".repeat(200_000) + "😀".repeat(100_000) + "tail";
    const chunks = bundle.chunkTerminalInput(big);
    assert.ok(chunks.length > 1);
    assert.equal(chunks.join(""), big, "no bytes lost or reordered");
    for (const chunk of chunks) {
        assert.ok(new TextEncoder().encode(chunk).length <= 256 * 1024, "frame under cap");
        assert.ok(!/[\uD800-\uDBFF]$/.test(chunk), "no split surrogate pair");
    }
    assert.deepEqual(bundle.chunkTerminalInput(""), []);
    assert.deepEqual(bundle.chunkTerminalInput("ls\r"), ["ls\r"]);
});

test("joinShellArgs round-trips through splitShellArgs", () => {
    const cases = [
        ["--login", "-c", "echo hi there"],
        ["a'b", 'c"d', "back\\slash", "", "plain"],
        ["C:\\Program Files\\run.bat", "--flag=value with spaces"],
    ];
    for (const args of cases) {
        assert.deepEqual(normalizeShellArgs(bundle.joinShellArgs(args, "linux"), "linux"), args);
    }
    for (const args of cases.slice(0, 1).concat([cases[2]])) {
        assert.deepEqual(normalizeShellArgs(bundle.joinShellArgs(args, "win32"), "win32"), args);
    }
    assert.equal(bundle.joinShellArgs(["--login", "-i"], "linux"), "--login -i", "plain args stay unquoted");
});

test("FuzzyFinder ranks prefix matches past the first five substring hits", async () => {
    const w = dom.window;
    w.fsDisp = {
        cwd: [
            { name: "xalpha-1", type: "file" },
            { name: "xalpha-2", type: "file" },
            { name: "xalpha-3", type: "file" },
            { name: "xalpha-4", type: "file" },
            { name: "xalpha-5", type: "file" },
            { name: "alpha-prefix", type: "file" },
        ],
        dirpath: "/home",
    };
    const handle = {};
    w.activeFuzzyFinder = handle;
    const mounted = mountInto(bundle.FuzzyFinder, { handle });
    try {
        handle.search("alpha");
        await waitFor(
            () => document.querySelector("#fuzzyFinder-results li")?.textContent === "alpha-prefix",
            "prefix match ranked first"
        );
        const input = document.getElementById("fuzzyFinder");
        assert.equal(input.getAttribute("role"), "combobox");
        assert.equal(input.getAttribute("aria-controls"), "fuzzyFinder-results");
        assert.equal(input.getAttribute("aria-expanded"), "true");
        assert.equal(input.getAttribute("aria-activedescendant"), "fuzzyFinderMatch-0");
        const options = [...document.querySelectorAll("#fuzzyFinder-results li[role='option']")];
        assert.equal(options.length, 5);
        assert.equal(options[0].getAttribute("aria-selected"), "true");
    } finally {
        await unmountInto(mounted);
        delete w.activeFuzzyFinder;
        await closeAllModals();
    }
});

test("FuzzyFinder can submit a file literally named 'No results'", async () => {
    const w = dom.window;
    const written = [];
    w.term = { 0: { term: { focus() {} }, write: (text) => written.push(text), writelr() {} } };
    w.fsDisp = { cwd: [{ name: "No results", type: "file" }], dirpath: "/home" };
    const handle = {};
    w.activeFuzzyFinder = handle;
    const mounted = mountInto(bundle.FuzzyFinder, { handle });
    try {
        await waitFor(
            () => document.querySelector("li.fuzzyFinderMatchSelected")?.textContent === "No results",
            "file row selected"
        );
        await handle.submit();
        assert.deepEqual(written, ["'/home/No results'"]);
    } finally {
        await unmountInto(mounted);
        delete w.activeFuzzyFinder;
        await closeAllModals();
    }

    // And the placeholder row is not an option and not selected.
    w.fsDisp = { cwd: [{ name: "alpha.txt", type: "file" }], dirpath: "/home" };
    const handle2 = {};
    w.activeFuzzyFinder = handle2;
    const mounted2 = mountInto(bundle.FuzzyFinder, { handle: handle2 });
    try {
        handle2.search("nomatch-xyz");
        await waitFor(
            () => document.querySelector("#fuzzyFinder-results li")?.textContent === "No results",
            "placeholder rendered"
        );
        const rows = [...document.querySelectorAll("#fuzzyFinder-results li")];
        assert.equal(rows[0].getAttribute("role"), "presentation");
        assert.equal(rows[0].classList.contains("fuzzyFinderMatchSelected"), false);
        assert.equal(document.getElementById("fuzzyFinder").getAttribute("aria-activedescendant"), null);
    } finally {
        await unmountInto(mounted2);
        delete w.activeFuzzyFinder;
        await closeAllModals();
    }
});

test("Modal is aria-modal, labelled/described, inerts background, avoids dangerous first button", async () => {
    const background = document.createElement("div");
    background.id = "component-hardening-background";
    document.body.appendChild(background);
    try {
        const modal = new bundle.Modal({
            type: "custom",
            titleHtml: "Settings <i>(v4)</i>",
            html: "",
            buttons: [{ label: "Restart eDEX", action() {} }],
        });
        const el = document.getElementById(`modal_${modal.id}`);
        assert.equal(el.getAttribute("aria-modal"), "true");
        assert.equal(el.getAttribute("aria-labelledby"), `modal-title-${modal.id}`);
        assert.match(document.getElementById(`modal-title-${modal.id}`).textContent, /Settings/);
        assert.equal(background.inert, true, "background inert while blocking modal open");
        assert.equal(document.activeElement, el, "custom modal focuses container, not Restart");
        modal.close();
        assert.equal(background.inert, false, "background restored on close");
        await closeAllModals();

        const info = new bundle.Modal({ type: "info", title: "Heads up", message: "details here" });
        const infoEl = document.getElementById(`modal_${info.id}`);
        assert.equal(infoEl.getAttribute("aria-describedby"), `modal-message-${info.id}`);
        assert.equal(document.getElementById(`modal-message-${info.id}`).textContent, "details here");
        info.close();
        await closeAllModals();

        const nonBlocking = new bundle.Modal({ type: "custom", title: "Active Processes", html: "", focus: false });
        const nbEl = document.getElementById(`modal_${nonBlocking.id}`);
        assert.equal(nbEl.getAttribute("aria-modal"), "false");
        assert.equal(background.inert, false, "non-blocking modal leaves background live");
        nonBlocking.close();
        await closeAllModals();
    } finally {
        background.remove();
        await closeAllModals();
    }
});

test("Keyboard detached typing respects cursor/selection and number inputs", async () => {
    const layout = {
        row: [
            { name: "X", cmd: "x" },
            { name: "BS", cmd: "\b" },
            { name: "LEFT", cmd: "OD" },
        ],
    };
    const mounted = mountInto(bundle.Keyboard, { layout });
    const input = document.createElement("input");
    document.body.appendChild(input);
    try {
        assert.equal(mounted.target.querySelectorAll("h1,h2,h3,h4,h5").length, 0, "no heading noise");
        assert.ok(mounted.target.querySelector(".kb-main"), "labels are spans");
        bundle.keyboardApi.detach();
        const keys = [...mounted.target.querySelectorAll(".keyboard_key")];
        input.value = "abcd";
        input.focus();
        input.selectionStart = 1;
        input.selectionEnd = 3;
        bundle.keyboardApi.pressKey(keys[0]);
        assert.equal(input.value, "axd", "insert replaces selection at cursor");
        assert.equal(input.selectionStart, 2);
        bundle.keyboardApi.pressKey(keys[1]);
        assert.equal(input.value, "ad", "backspace deletes before cursor");
        assert.equal(input.selectionStart, 1);
        bundle.keyboardApi.pressKey(keys[2]);
        assert.equal(input.selectionStart, 0, "arrow moves cursor");

        const number = document.createElement("input");
        number.type = "number";
        number.value = "12";
        document.body.appendChild(number);
        number.focus();
        bundle.keyboardApi.pressKey(keys[2]); // must not throw on type=number
        bundle.keyboardApi.pressKey(keys[1]);
        number.remove();
    } finally {
        bundle.keyboardApi.attach();
        input.remove();
        await unmountInto(mounted);
    }
});

test("SettingsEditor carries updateCheck, quotes shellArgs, leaves monitor unset", async () => {
    const w = dom.window;
    const previous = w.settings;
    w.settings = {
        shell: "/bin/bash",
        shellArgs: ["-c", "echo hi there"],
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
        nointro: false,
        nocursor: false,
        iface: false,
        allowWindowed: false,
        keepGeometry: true,
        excludeThreadsFromToplist: true,
        hideDotfiles: false,
        fsListView: false,
        experimentalGlobeFeatures: false,
        externalIpLookup: true,
        geoIpLookup: false,
        updateCheck: false,
        maxmindAccountId: "",
        maxmindLicenseKey: "",
        experimentalFeatures: false,
    };
    const mounted = mountInto(bundle.SettingsEditor, { keyboards: [], themes: [], monitors: [], ifaces: [] });
    try {
        assert.equal(document.getElementById("settingsEditor-shellArgs").value, '-c "echo hi there"');
        assert.equal(document.getElementById("settingsEditor-updateCheck").value, "false");
        assert.equal(document.getElementById("settingsEditor-monitor").value, "", "no monitor options, empty select");
        assert.ok(document.querySelector("label[for='settingsEditor-shell']"), "label association");
        assert.equal(document.getElementById("settingsEditorStatus").getAttribute("aria-live"), "polite");
        let saved;
        w.edex.settings.saveSettings = async (draft) => {
            saved = draft;
        };
        await bundle.writeSettingsFile();
        assert.equal(saved.updateCheck, false, "opt-out survives an unchanged save");
        assert.equal("monitor" in saved, false, "empty monitor not pinned to 0");
        assert.deepEqual(normalizeShellArgs(saved.shellArgs, "linux"), ["-c", "echo hi there"]);
    } finally {
        await unmountInto(mounted);
        w.settings = previous;
    }
});

test("MediaPlayer sets element src directly and surfaces load errors", async () => {
    const w = dom.window;
    const mounted = mountInto(bundle.MediaPlayer, { type: "audio", path: "/home/song.mp3", icons });
    try {
        const audio = mounted.target.querySelector("audio");
        await waitFor(() => audio.src.includes("token=x"), "src set on the element itself");
        // Controls stay inert until metadata lands.
        audio.dispatchEvent(new dom.window.Event("loadedmetadata"));
        const play = mounted.target.querySelector(".playpause");
        assert.equal(play.getAttribute("aria-pressed"), "false");
        assert.equal(play.getAttribute("aria-label"), "Play");
        const volume = mounted.target.querySelector(".volume");
        volume.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Home", bubbles: true }));
        assert.equal(volume.getAttribute("aria-valuenow"), "0");
        assert.equal(volume.getAttribute("aria-valuetext"), "0%");
        volume.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "End", bubbles: true }));
        assert.equal(volume.getAttribute("aria-valuenow"), "100");
    } finally {
        await unmountInto(mounted);
    }

    const realMediaUrl = w.edex.fs.mediaUrl;
    w.edex.fs.mediaUrl = async () => {
        throw new Error("gone");
    };
    const failed = mountInto(bundle.MediaPlayer, { type: "audio", path: "/home/gone.mp3", icons });
    try {
        await waitFor(() => failed.target.querySelector("[role='alert']"), "visible error state");
        assert.match(failed.target.querySelector("[role='alert']").textContent, /Failed to load media/);
    } finally {
        w.edex.fs.mediaUrl = realMediaUrl;
        await unmountInto(failed);
    }
});

test("DocReader load failure is explicit and controls disable", async () => {
    const mounted = mountInto(bundle.DocReader, { path: "/home/doc.pdf", icons, iconcolor: "rgb(1,2,3)" });
    try {
        await waitFor(() => mounted.target.querySelector("[role='alert']"), "error state shown");
        assert.match(mounted.target.querySelector("[role='alert']").textContent, /Failed to load PDF/);
        assert.notEqual(mounted.target.querySelector(".page_count").textContent, "error");
        for (const button of mounted.target.querySelectorAll("button")) {
            assert.equal(button.disabled, true, `${button.className} disabled`);
        }
        assert.equal(mounted.target.querySelector("canvas").getAttribute("role"), "img");
    } finally {
        await unmountInto(mounted);
    }
});

test("Toplist modal focuses Close, Escape closes, focus restored, background live", async () => {
    const w = dom.window;
    w.si.processes = async () => ({
        list: [
            {
                pid: 1,
                name: "a-very-long-process-name",
                user: "u",
                cpu: 1,
                mem: 1,
                state: "running",
                started: new Date().toISOString(),
            },
        ],
    });
    const mounted = mountInto(bundle.Toplist);
    try {
        const opener = mounted.target.querySelector("#mod_toplist");
        opener.focus();
        mounted.instance.processList();
        await waitFor(() => document.querySelector("#processList td.name"), "process rows rendered");
        assert.equal(document.querySelector("#processList td.name").title, "a-very-long-process-name");
        const modalEl = document.querySelector(".modal_popup");
        assert.equal(modalEl.getAttribute("aria-modal"), "false");
        assert.equal(mounted.target.inert ?? false, false, "non-blocking: background not inert");
        assert.equal(document.activeElement.textContent, "Close", "Close focused on open");
        document.activeElement.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await waitFor(() => Object.keys(w.modals).length === 0, "Escape closed the modal");
        assert.equal(document.activeElement, opener, "focus restored to opener");
    } finally {
        await unmountInto(mounted);
        await closeAllModals();
    }
});

test("openFile uses the clicked entry snapshot, not a re-listed cwd index", async () => {
    const w = dom.window;
    const state = attachFilesystem(bundle);
    state.cwd = [{ name: "a.txt", path: "/home/a.txt", type: "file" }];
    const reads = [];
    w.edex.fs.lookupMime = async () => "text/plain";
    w.edex.fs.getMimeCharset = async () => "UTF-8";
    w.edex.fs.readFile = async (filePath) => {
        reads.push(filePath);
        return "BBB";
    };
    w.writeFile = async () => {};
    await state.openFile({ name: "b.txt", path: "/home/b.txt", type: "file" });
    try {
        assert.deepEqual(reads, ["/home/b.txt"]);
        const textarea = document.querySelector("textarea");
        assert.equal(textarea.getAttribute("aria-label"), "Edit b.txt");
        assert.equal(textarea.nextElementSibling.getAttribute("aria-live"), "polite");
    } finally {
        await closeAllModals();
        state.destroy();
    }
});

test("source pins: no redundant polls, restart quit, globe poll cadence", () => {
    assert.doesNotMatch(readSource("src/renderer/components/HardwareInspector.svelte"), /pollWhileVisible/);
    assert.doesNotMatch(readSource("src/renderer/panels.ts"), /relaunch\(\);\s*window\.edex\.app\.quit/);
    assert.match(readSource("src/renderer/components/LocationGlobe.svelte"), /updateConns\(\), 5000/);
    assert.match(readSource("src/renderer/components/TerminalClient.svelte"), /screenReaderMode: true/);
    assert.match(readSource("src/renderer/initUI.ts"), /role="tabpanel"/);
});
