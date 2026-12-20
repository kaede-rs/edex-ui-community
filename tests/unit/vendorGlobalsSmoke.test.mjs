// Minify smoke for classic-script vendor libs build-view ships by path (encom-globe, smoothie, howler,
// ligatures, xterm core/addons): each must publish its global/export as shipped, and a real Terminal must
// construct/open/write in happy-dom. Guards the v3.0.2 globe __require error; uses build-view's transforms.
// Windows come from the shared harness (withHappyDomWindow), not createComponentHarness: that
// installs component globals/stubs and builds a Svelte bundle, while each vendor script needs a
// pristine window so its published globals are its own.
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { withHappyDomWindow } from "./componentMount.mjs";
import {
    assertSupportedBunVersion,
    buildEncomGlobe,
    LIB_COPIES,
    minifyClassicScript,
    resolveLibCopies,
} from "../../tools/build-view.ts";
import { tmpDir } from "./fsHelpers.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

// Browser classic-script semantics, as loadScriptOnce's <script> tag runs these files:
// window === globalThis and no exports/module/require in scope. happy-dom window.eval
// executes in the test realm, where host globals can mask a bare __require/exports
// reference the renderer would throw on; a fresh vm context cannot.
function evalClassicScript(code, filename) {
    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        navigator: { userAgent: "test" },
        document: {
            createElement: () => ({ getContext: () => null, style: {} }),
            addEventListener() {},
        },
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, { filename });
    return sandbox;
}

test("build-view refuses Bun < 1.5 (its minifier breaks vendor scripts)", () => {
    // 1.4.x output shipped bare __require (encom-globe) and an exports-only UMD tail
    // (smoothie): build exit 0, renderer ReferenceErrors, globe/charts dead.
    assert.throws(() => assertSupportedBunVersion("1.4.4"), /Bun >= 1\.5\.0/);
    assert.doesNotThrow(() => assertSupportedBunVersion("1.5.0"));
    assert.doesNotThrow(() => assertSupportedBunVersion("2.0.0"));
    assert.doesNotThrow(() => assertSupportedBunVersion());
});

test("encom-globe minified bundle publishes ENCOM.Globe", async () => {
    const outdir = tmpDir("edex-globe-smoke-");
    try {
        const result = await buildEncomGlobe(outdir);
        assert.equal(result.success, true, result.logs.map(String).join("\n"));
        const bundle = fs.readFileSync(path.join(outdir, "encom-globe.js"), "utf8");
        assert.ok(bundle.length < 1024 * 1024, "minified, not the 1.6MB vendor source");
        const window = evalClassicScript(bundle, "encom-globe.js");
        assert.equal(typeof window.ENCOM, "object");
        assert.equal(typeof window.ENCOM.Globe, "function");
    } finally {
        fs.rmSync(outdir, { recursive: true, force: true });
    }
});

test("smoothie minified script publishes SmoothieChart/TimeSeries", () => {
    const source = fs.readFileSync(path.join(root, "node_modules/smoothie/smoothie.js"), "utf8");
    const minified = minifyClassicScript(source);
    assert.ok(minified.length < source.length / 2, "actually minified");
    const window = evalClassicScript(minified, "smoothie.js");
    assert.equal(typeof window.SmoothieChart, "function");
    assert.equal(typeof window.TimeSeries, "function");
    // Constructible, not just present.
    const series = new window.TimeSeries();
    series.append(Date.now(), 1);
});

test("howler.min.js publishes Howl/Howler with load/state", async () => {
    // The exact file build-view copies into the view; audiofx
    // destructures { Howl, Howler } off window after loading it.
    const source = fs.readFileSync(path.join(root, "node_modules/howler/dist/howler.min.js"), "utf8");
    await withHappyDomWindow(async (dom) => {
        dom.window.eval(source);
        assert.equal(typeof dom.window.Howl, "function");
        assert.equal(typeof dom.window.Howler, "object");
        assert.equal(typeof dom.window.Howler.volume, "function");
        // A lazy (preload:false) sound starts unloaded and only load() starts it (audiofx's contract). happy-dom
        // has no audio backend, so load() may report loaderror; it must not throw and state() stays known.
        const howl = new dom.window.Howl({ src: ["assets/audio/scan.wav"], preload: false });
        assert.equal(howl.state(), "unloaded");
        assert.equal(typeof howl.load, "function");
        assert.equal(typeof howl.once, "function");
        howl.load();
        assert.ok(["unloaded", "loading", "loaded"].includes(howl.state()), `state ${howl.state()}`);
    });
});

test("addon-ligatures minified module keeps LigaturesAddon export", async () => {
    const source = fs.readFileSync(
        path.join(root, "node_modules/@xterm/addon-ligatures/lib/addon-ligatures.mjs"),
        "utf8"
    );
    const minified = minifyClassicScript(source);
    assert.ok(minified.length < source.length, "actually minified");
    const dir = tmpDir("edex-ligatures-smoke-");
    try {
        const file = path.join(dir, "addon-ligatures.mjs");
        fs.writeFileSync(file, minified);
        const mod = await import(file);
        assert.equal(typeof mod.LigaturesAddon, "function");
        // Constructible, not just present (TerminalClient does
        // new LigaturesAddon() then term.loadAddon(...)).
        const addon = new mod.LigaturesAddon();
        assert.equal(typeof addon.activate, "function");
        assert.equal(typeof addon.dispose, "function");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("build-view ships xterm core + webgl as .mjs, fit as UMD", () => {
    const dests = LIB_COPIES.map(([, dest]) => dest);
    assert.ok(dests.includes("node_modules/@xterm/xterm/lib/xterm.mjs"));
    assert.ok(dests.includes("node_modules/@xterm/addon-webgl/lib/addon-webgl.mjs"));
    assert.ok(dests.includes("node_modules/@xterm/addon-fit/lib/addon-fit.js"));
    // AttachAddon is gone (manual ack wiring); nothing may ship it again.
    assert.ok(!dests.some((d) => d.includes("addon-attach")), "no addon-attach shipped");
    assert.ok(!dests.some((d) => d.endsWith("xterm.js") || d.endsWith("addon-webgl.js")), "no UMD xterm/webgl shipped");
    // The .mjs builds are the upstream-minified ones: the whole
    // point of the swap is parse bytes, pin that they stay
    // smaller than the UMD builds they replaced.
    for (const [mjs, umd] of [
        ["node_modules/@xterm/xterm/lib/xterm.mjs", "node_modules/@xterm/xterm/lib/xterm.js"],
        ["node_modules/@xterm/addon-webgl/lib/addon-webgl.mjs", "node_modules/@xterm/addon-webgl/lib/addon-webgl.js"],
    ]) {
        assert.ok(
            fs.statSync(path.join(root, mjs)).size < fs.statSync(path.join(root, umd)).size,
            `${mjs} smaller than ${umd}`
        );
    }
});

test("fit UMD script publishes namespace global", async () => {
    await withHappyDomWindow(async (dom) => {
        const source = fs.readFileSync(path.join(root, "node_modules/@xterm/addon-fit/lib/addon-fit.js"), "utf8");
        dom.window.eval(source);
        assert.equal(typeof dom.window.FitAddon.FitAddon, "function");
        const fit = new dom.window.FitAddon.FitAddon();
        assert.equal(typeof fit.activate, "function");
        assert.equal(typeof fit.proposeDimensions, "function");
    });
});

test("xterm .mjs Terminal constructs, opens and writes in happy-dom", async () => {
    const { Terminal } = await import(path.join(root, "node_modules/@xterm/xterm/lib/xterm.mjs"));
    assert.equal(typeof Terminal, "function");
    await withHappyDomWindow(async (dom) => {
        // xterm reads DOM constructors off the global scope (in the
        // app that is the real window); lend it happy-dom's and
        // restore afterwards so other test files see no leak.
        const keys = [
            "window",
            "document",
            "navigator",
            "HTMLElement",
            "Element",
            "Node",
            "MutationObserver",
            "ResizeObserver",
            "requestAnimationFrame",
            "cancelAnimationFrame",
            "getComputedStyle",
            "devicePixelRatio",
            "matchMedia",
            "Event",
            "CustomEvent",
            "KeyboardEvent",
            "MouseEvent",
            "DOMRect",
        ];
        const saved = new Map(keys.map((key) => [key, globalThis[key]]));
        try {
            for (const key of keys) {
                if (dom.window[key] !== undefined) globalThis[key] = dom.window[key];
            }
            const term = new Terminal({ cols: 80, rows: 24 });
            const el = dom.window.document.createElement("pre");
            dom.window.document.body.appendChild(el);
            term.open(el);
            assert.ok(el.querySelector(".xterm-helper-textarea"), "xterm DOM mounted");
            await new Promise((resolve) => term.write("hello\r\n", resolve));
            assert.equal(term.buffer.active.getLine(0).translateToString(true), "hello");
            term.dispose();
        } finally {
            for (const [key, value] of saved) {
                if (value === undefined) delete globalThis[key];
                else globalThis[key] = value;
            }
        }
    });
});

test("addon-webgl .mjs keeps WebglAddon export constructible", async () => {
    const { WebglAddon } = await import(path.join(root, "node_modules/@xterm/addon-webgl/lib/addon-webgl.mjs"));
    assert.equal(typeof WebglAddon, "function");
    const addon = new WebglAddon();
    assert.equal(typeof addon.activate, "function");
    assert.equal(typeof addon.onContextLoss, "function");
    assert.equal(typeof addon.dispose, "function");
    addon.dispose();
});

test("build-view fails loud on a missing LIB_COPIES source", () => {
    const empty = tmpDir("edex-libcopies-empty-");
    const full = tmpDir("edex-libcopies-full-");
    try {
        assert.throws(() => resolveLibCopies([empty]), /renderer lib path\(s\) not found/);
        for (const [src] of LIB_COPIES) {
            const dest = path.join(full, src);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            // cmaps/standard_fonts are directories; a file at the
            // path still proves resolution finds every entry.
            fs.writeFileSync(dest, "x");
        }
        const resolved = resolveLibCopies([empty, full]);
        assert.equal(resolved.length, LIB_COPIES.length);
        assert.ok(resolved.every(([, , found]) => found.startsWith(full)));
    } finally {
        fs.rmSync(empty, { recursive: true, force: true });
        fs.rmSync(full, { recursive: true, force: true });
    }
});

test("build-view version guard covers the exported transforms, not only main", () => {
    // Importing build-view and calling buildEncomGlobe/
    // minifyClassicScript directly (this file does) must hit the
    // same Bun >= 1.5 guard as the CLI entry.
    const source = fs.readFileSync(path.join(root, "tools/build-view.ts"), "utf8");
    assert.ok(
        (source.match(/assertSupportedBunVersion\(\);/g) ?? []).length >= 3,
        "guard called from main + both exported transforms"
    );
});
