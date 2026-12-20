// TerminalClient teardown regressions: destroy unsubscribes,
// removes listeners, blocks late connect, fires onclose once.
import { test, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createComponentHarness, stubWebSocket, restoreWebSocketStub } from "./componentMount.mjs";
import { waitFor, assertStays } from "./waitFor.mjs";

let dom;
let bundle;
// WebSocket stubs must not leak into later files.
afterEach(restoreWebSocketStub);

const harness = createComponentHarness({
    name: "terminal-client",
    entry: ({ component }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { Modal } from ${component("modalApi.ts")};`,
        `export { FilesystemState } from ${component("filesystemState.ts")};`,
        `export { writeFile } from ${component("SettingsEditor.svelte")};`,
        `export { default as TerminalClient } from ${component("TerminalClient.svelte")};`,
        `export { default as Clock } from ${component("Clock.svelte")};`,
    ],
    setup(w) {
        w.theme = { r: 1, g: 2, b: 3, colors: { light_black: "#000" }, terminal: {} };
        w.settings = { hideDotfiles: false, fsListView: false, termFontSize: 15, allowWindowed: true };
        w.edexAppInfo = { platform: "linux" };
        w.edexPaths = { userData: "/data", themesDir: "/data/themes", keyboardsDir: "/data/keyboards" };
        w._escapeHtml = (text) => String(text);
        w._delay = async () => {};
        w.audioManager = Object.fromEntries(
            ["folder", "info", "denied", "error", "alarm", "stdout"].map((name) => [name, { play() {} }])
        );
        w.keyboard = { detach() {}, attach() {}, container: { dataset: {} } };
        w.currentTerm = 0;
        w.term = { 0: { term: { focus() {} }, cwd: "/home" } };
        w.si = { fsSize: async () => [], blockDevices: async () => [] };
        w.passwordMode = "true";
        w.mods = { globe: { addTemporaryConnectedMarker() {} } };
        w.edex = {
            assets: {
                getIcons: async (names) =>
                    Object.fromEntries(names.map((name) => [name, { width: 24, height: 24, svg: "<path/>" }])),
                matchIcons: async (names) => names.map(() => ""),
            },
            fs: {},
            terminal: {},
            app: { getAppInfo: async () => ({ terminalPort: 3001 }) },
            clipboard: { readText: async () => "", writeText: async () => {} },
            log: { log() {} },
        };
    },
    afterSetup(w, loaded) {
        // The file editor saves through this global, as panels.ts wires it.
        w.writeFile = loaded.writeFile;
    },
});

// Explicit timeout: the bundle build is the slow step and must
// not trip a default hook timeout under full-suite load.
before(
    async () => {
        ({ dom, bundle } = await harness.ensure());
    },
    { timeout: 120000 }
);

function stubTerminalGlobals() {
    const w = dom.window;
    const scrolls = [];
    w.Terminal = class {
        constructor() {
            this.cols = 80;
            this.rows = 24;
            this.options = {};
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
        scrollLines(amount) {
            scrolls.push(amount);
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
    return scrolls;
}

test("TerminalClient.destroy unsubscribes, removes listeners, and blocks late connect", async () => {
    const w = dom.window;
    const scrolls = stubTerminalGlobals();
    let unsubscribes = 0;
    let resolveConnection;
    let socketsCreated = 0;
    stubWebSocket(
        class {
            static OPEN = 1;
            constructor() {
                socketsCreated++;
            }
        }
    );
    w.edex.terminal.send = () => {};
    w.edex.terminal.onMessage = () => () => unsubscribes++;
    w.edex.terminal.getConnection = () =>
        new Promise((resolve) => {
            resolveConnection = resolve;
        });
    let fullscreenToggles = 0;
    w.toggleFullScreen = () => fullscreenToggles++;

    const parent = document.createElement("pre");
    parent.id = "terminal9";
    document.body.appendChild(parent);
    const handle = {};
    bundle.flushSync(() =>
        bundle.mount(bundle.TerminalClient, {
            target: parent,
            props: { options: { role: "client", parentId: "terminal9", port: 3009 }, handle },
        })
    );

    const wheel = new dom.window.Event("wheel");
    wheel.deltaY = 50;
    parent.dispatchEvent(wheel);
    assert.deepEqual(scrolls, [5]);
    const helper = parent.querySelector(".xterm-helper-textarea");
    const f11 = new dom.window.Event("keydown");
    f11.key = "F11";
    helper.dispatchEvent(f11);
    assert.equal(fullscreenToggles, 1);

    handle.destroy();
    handle.destroy();
    assert.equal(unsubscribes, 1, "channel subscription released exactly once");
    parent.dispatchEvent(wheel);
    helper.dispatchEvent(f11);
    assert.deepEqual(scrolls, [5], "wheel listener removed");
    assert.equal(fullscreenToggles, 1, "keydown listener removed");

    resolveConnection({ port: 3009, token: "x" });
    await assertStays(() => socketsCreated === 0, "destroyed terminal does not connect late", 50);
    assert.equal(socketsCreated, 0, "destroyed terminal does not connect late");
    parent.remove();
});

test("TerminalClient socket close tears down listeners/subscription and fires onclose once", async () => {
    const w = dom.window;
    const scrolls = stubTerminalGlobals();
    let unsubscribes = 0;
    const sockets = [];
    stubWebSocket(
        class {
            static OPEN = 1;
            constructor() {
                this.readyState = 1;
                this.listeners = {};
                this.closeCalls = 0;
                sockets.push(this);
            }
            addEventListener(name, fn) {
                this.listeners[name] = fn;
            }
            removeEventListener(name) {
                delete this.listeners[name];
            }
            send() {}
            close() {
                this.closeCalls++;
            }
        }
    );
    w.edex.terminal.send = () => {};
    w.edex.terminal.onMessage = () => () => unsubscribes++;
    w.edex.terminal.getConnection = async () => ({ port: 3010, token: "x" });

    const parent = document.createElement("pre");
    parent.id = "terminal10";
    document.body.appendChild(parent);
    const handle = {};
    bundle.flushSync(() =>
        bundle.mount(bundle.TerminalClient, {
            target: parent,
            props: { options: { role: "client", parentId: "terminal10", port: 3010 }, handle },
        })
    );
    await waitFor(() => sockets.length === 1, "socket created");
    sockets[0].onopen();
    let closeCalls = 0;
    handle.onclose = () => closeCalls++;
    sockets[0].onclose({});
    sockets[0].onclose({});
    assert.equal(closeCalls, 1, "onclose fires exactly once");
    assert.equal(unsubscribes, 1, "subscription released on socket close");
    assert.equal(sockets[0].listeners.message, undefined, "socket message listener removed");
    const wheel = new dom.window.Event("wheel");
    wheel.deltaY = 50;
    parent.dispatchEvent(wheel);
    assert.deepEqual(scrolls, [], "wheel listener removed on socket close");
    parent.remove();
});
