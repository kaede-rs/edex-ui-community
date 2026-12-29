// Shared happy-dom mount harness for every component test file: one dom/bundle implementation, lazily built
// on first ensure() inside a timeout-extended test/hook, torn down by after() + exit backstop, globalThis
// restored. Instances are isolated: module-load side effects/stubs differ per file (keyboard placeholder).
import { fileURLToPath } from "node:url";
import { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { Window } from "happy-dom";
import { sveltePlugin } from "../../tools/svelte-plugin.ts";
import { sleep, waitFor } from "./waitFor.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

const WINDOW_URL = "views://mainview/index.html";

// Pristine happy-dom Window for classic-script/vendor smoke tests: same URL and bounded close
// as the mount harness, but no Svelte bundle, installed globals, or stubs — vendor scripts
// publish globals and must not see each other's (or the components') window.
export async function withHappyDomWindow(fn) {
    const dom = new Window({ url: WINDOW_URL });
    try {
        return await fn(dom);
    } finally {
        await Promise.race([dom.happyDOM.close(), sleep(10000)]);
    }
}

// WebSocket stub for component tests that drive connect/teardown paths: the
// stub must not leak into later files (they drive a real TerminalServer
// socket), so each importing file registers afterEach(restoreWebSocketStub)
// itself — a hook registered here would only apply to the first importer.
let restoreWebSocket;
export function stubWebSocket(impl) {
    if (!restoreWebSocket) {
        const real = globalThis.WebSocket;
        restoreWebSocket = () => {
            globalThis.WebSocket = real;
        };
    }
    globalThis.WebSocket = impl;
}
export function restoreWebSocketStub() {
    restoreWebSocket?.();
    restoreWebSocket = undefined;
}

const outdirs = new Set();
process.once("exit", () => {
    for (const dir of outdirs) fs.rmSync(dir, { recursive: true, force: true });
});

// Svelte's client runtime reads DOM constructors off globalThis.
const GLOBAL_KEYS = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "Text",
    "Comment",
    "DocumentFragment",
    "MutationObserver",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "Event",
    "CustomEvent",
    "customElements",
    "navigator",
];

// entry({component,src}) -> bundle lines; setup(window,dom) stubs pre-load; afterSetup post-import.
// stubLazyScripts reports lazy UMD loads done at once (panels/TerminalClient consumers only).
export function createComponentHarness({ name, entry, setup, afterSetup, stubLazyScripts = false }) {
    let pending = null;
    let live = null; // { dom, outdir, savedGlobals } once init creates them

    async function cleanup() {
        const current = live;
        live = null;
        pending = null;
        if (!current) return;
        // happyDOM.close() waits on pending async tasks (script
        // loads, timers left by a failed test); bound it so
        // teardown cannot hang the suite on a timing race.
        await Promise.race([current.dom.happyDOM.close(), sleep(10000)]);
        // Void unmount promises (modal/editor teardown) resolve on
        // microtasks; drain them while this file's globals are
        // still installed, or their teardown lands in the next file.
        await sleep(0);
        await sleep(0);
        if (current.outdir) {
            outdirs.delete(current.outdir);
            fs.rmSync(current.outdir, { recursive: true, force: true });
        }
        for (const [key, had, value] of current.savedGlobals) {
            if (had) globalThis[key] = value;
            else delete globalThis[key];
        }
    }
    after(cleanup);

    function ensure() {
        // A half-built bundle/dom must not leak, and the next
        // ensure() retries from scratch instead of re-throwing.
        pending ??= init().catch(async (err) => {
            await cleanup();
            throw err;
        });
        return pending;
    }

    async function init() {
        const dom = new Window({ url: WINDOW_URL });
        const savedGlobals = GLOBAL_KEYS.map((key) => [key, Object.hasOwn(globalThis, key), globalThis[key]]);
        live = { dom, outdir: null, savedGlobals };
        for (const key of GLOBAL_KEYS) globalThis[key] = dom.window[key] ?? dom[key];
        globalThis.window = dom.window;
        const w = dom.window;
        setup?.(w, dom);
        if (stubLazyScripts) {
            // Lazy UMD scripts (smoothie, xterm webgl addon) never
            // load from views:// in happy-dom; report them loaded
            // so loadScriptOnce resolves against the test's stubs.
            const head = dom.window.document.head;
            const appendChild = head.appendChild.bind(head);
            head.appendChild = (node) => {
                if (node.tagName === "SCRIPT") {
                    queueMicrotask(() => node.onload?.(new dom.window.Event("load")));
                    return node;
                }
                if (node.tagName === "LINK") {
                    // Panel CSS likewise never loads in happy-dom
                    // (onerror at once, racing any onload we
                    // queue): suppress that error, report the
                    // sheet loaded, but still append so
                    // sheet-order assertions see the real head
                    // children.
                    node.onerror = null;
                    const appended = appendChild(node);
                    queueMicrotask(() => node.onload?.(new dom.window.Event("load")));
                    return appended;
                }
                return appendChild(node);
            };
        }

        // Under build/ (gitignored) so "svelte" resolves from the
        // repo node_modules; a /tmp entry cannot.
        fs.mkdirSync(path.join(root, "build"), { recursive: true });
        const outdir = fs.mkdtempSync(path.join(root, "build", `${name}-test-`));
        live.outdir = outdir;
        outdirs.add(outdir);
        // One bundle for components + svelte runtime: two svelte
        // copies break mount (assign_nodes), and an external
        // svelte would not resolve from the temp outdir.
        const entryPath = path.join(outdir, "entry.js");
        const component = (file) => JSON.stringify(path.join(root, "src/renderer/components", file));
        const src = (rel) => JSON.stringify(path.join(root, rel));
        const entryText = entry({ component, src }).join("\n");
        fs.writeFileSync(entryPath, entryText);
        // Bundle into a subdir: Bun >= 1.5 refuses to overwrite
        // the entry file itself (entry.js in, entry.js out).
        const bundleDir = path.join(outdir, "dist");
        // Disk cache under build/ (gitignored): Bun.build of the
        // Svelte components is the slow step every test file paid
        // again. Key = entry text + Bun version + the svelte
        // plugin + svelte's package.json; a hit additionally
        // re-hashes every input the recorded build read (from
        // its metafile), so editing any component/source misses.
        // The cached bundle is copied into this harness's unique
        // outdir before import: importing one shared path would
        // share module state between test files. Set
        // EDEX_NO_COMPONENT_CACHE=1 to bypass (debugging).
        const sha256 = (data) => createHash("sha256").update(data).digest("hex");
        const cacheKey = sha256(
            [
                entryText,
                Bun.version,
                fs.readFileSync(path.join(root, "tools", "svelte-plugin.ts")),
                fs.readFileSync(path.join(root, "node_modules", "svelte", "package.json")),
            ].join("\0")
        ).slice(0, 16);
        const cacheDir = path.join(root, "build", "component-test-cache", `${name}-${cacheKey}`);
        const cacheUsable = () => {
            if (process.env.EDEX_NO_COMPONENT_CACHE) return false;
            try {
                const manifest = JSON.parse(fs.readFileSync(path.join(cacheDir, "manifest.json"), "utf8"));
                if (!fs.existsSync(path.join(cacheDir, "dist", "entry.js"))) return false;
                return Object.entries(manifest.inputs).every(
                    ([file, hash]) => fs.existsSync(file) && sha256(fs.readFileSync(file)) === hash
                );
            } catch {
                return false;
            }
        };
        if (cacheUsable()) {
            fs.cpSync(path.join(cacheDir, "dist"), bundleDir, { recursive: true });
        } else {
            const result = await Bun.build({
                entrypoints: [entryPath],
                outdir: bundleDir,
                target: "browser",
                format: "esm",
                // Same external as tools/build-view.ts: renderer
                // dynamic-imports vendor ESM by bundle-relative path
                // (xterm core/addons); without this, importing
                // initUI/boot into a test bundle fails to resolve.
                external: ["./node_modules/*"],
                plugins: [sveltePlugin()],
                metafile: true,
            });
            assert.equal(result.success, true, result.logs.map(String).join("\n"));
            if (!process.env.EDEX_NO_COMPONENT_CACHE) {
                try {
                    const inputs = {};
                    for (const input of Object.keys(result.metafile?.inputs ?? {})) {
                        const file = path.resolve(input);
                        if (file !== entryPath && fs.existsSync(file)) inputs[file] = sha256(fs.readFileSync(file));
                    }
                    const staging = `${cacheDir}.tmp-${process.pid}`;
                    fs.rmSync(staging, { recursive: true, force: true });
                    fs.mkdirSync(staging, { recursive: true });
                    fs.cpSync(bundleDir, path.join(staging, "dist"), { recursive: true });
                    fs.writeFileSync(path.join(staging, "manifest.json"), JSON.stringify({ inputs }));
                    fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
                    // Replace any stale/corrupt entry (a usable
                    // one would have hit above, so this also
                    // self-heals a bad manifest).
                    fs.rmSync(cacheDir, { recursive: true, force: true });
                    fs.renameSync(staging, cacheDir);
                } catch {
                    // Cache is an optimisation only; a failed write
                    // must not fail the test that just built fine.
                }
            }
        }
        const bundle = await import(path.join(bundleDir, "entry.js"));
        afterSetup?.(w, bundle);

        function mountInto(Component, props) {
            const target = document.createElement("div");
            document.body.appendChild(target);
            const instance = bundle.flushSync(() => bundle.mount(Component, { target, props }));
            return { target, instance };
        }
        async function unmountInto({ target, instance }) {
            await bundle.unmount(instance);
            target.remove();
        }
        return { dom, bundle, mountInto, unmountInto };
    }

    return { ensure, cleanup };
}

// Fake xterm Terminal class (window.Terminal stub): the surface
// TerminalClient touches, shared by the files that each carried
// a copy. onScrollLines observes scrollLines amounts (teardown
// assertions); modes.bracketedPasteMode starts false.
export function fakeXtermTerminalClass({ onScrollLines } = {}) {
    return class {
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
            onScrollLines?.(amount);
        }
        hasSelection() {
            return false;
        }
        getSelection() {
            return "";
        }
        clearSelection() {}
    };
}

// Close every open modal and wait until the registry empties
// (the close blink removes entries asynchronously). Shared by
// the modal/component test files that each carried a copy.
export async function closeAllModals(dom) {
    for (const modal of Object.values(dom.window.modals)) modal.close();
    await waitFor(() => Object.keys(dom.window.modals).length === 0, "modals closed and removed");
}

// Identity _escapeHtml stub: component tests assert structure,
// not escaping (the real escaper is covered where it is defined).
export function stubEscapeHtml(w) {
    w._escapeHtml = (text) => String(text);
}

// Window stub shared verbatim by modalFilesystem and
// terminalClientTeardown (same Modal/Filesystem/TerminalClient
// surface); spread into createComponentHarness options.
export const modalTerminalWindowSetup = {
    setup(w) {
        w.theme = { r: 1, g: 2, b: 3, colors: { light_black: "#000" }, terminal: {} };
        w.settings = { hideDotfiles: false, fsListView: false, termFontSize: 15, allowWindowed: true };
        w.edexAppInfo = { platform: "linux" };
        w.edexPaths = { userData: "/data", themesDir: "/data/themes", keyboardsDir: "/data/keyboards" };
        stubEscapeHtml(w);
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
};

// Shared harness for panelsNetstat/crossPlatformRuntime. Full-suite: both share this instance and
// after() fires after the first file, so the second re-inits fresh (exit backstop removes the outdir).
const shared = createComponentHarness({
    name: "component-mount",
    stubLazyScripts: true,
    entry: ({ component, src }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { default as Netstat } from ${component("Netstat.svelte")};`,
        `export { default as Sysinfo } from ${component("Sysinfo.svelte")};`,
        `export { default as Cpuinfo } from ${component("Cpuinfo.svelte")};`,
        `export { default as TerminalClient } from ${component("TerminalClient.svelte")};`,
        `export { initPanels } from ${src("src/renderer/panels.ts")};`,
    ],
    setup(w) {
        // Baseline globals the components read at construction;
        // each test overrides the ones it exercises.
        w.settings = { clockHours: 24, termFontSize: 15, allowWindowed: true, pingAddr: "1.1.1.1" };
        w.theme = { r: 170, g: 207, b: 209, colors: {}, terminal: {} };
        w.mods = { globe: { addTemporaryConnectedMarker() {} } };
        w.edexAppInfo = { platform: "linux" };
        w.passwordMode = "true";
        w.audioManager = { stdout: { play() {} } };
        w.toggleFullScreen = () => {};
        stubEscapeHtml(w);
        w.si = {};
        w.edex = {
            app: { getUptime: async () => 90061, getAppInfo: async () => ({ terminalPort: 3000 }) },
            geo: { ready: async () => true, lookup: async () => null },
            net: { getExternalIp: async () => "203.0.113.1", ping: async () => 1 },
            log: { log() {} },
            terminal: { send() {}, onMessage: () => () => {}, getConnection: async () => ({ port: 3000, token: "x" }) },
            clipboard: { readText: async () => "", writeText: async () => {} },
        };
    },
});

export const ensureComponents = shared.ensure;
