// Renderer round 12: FuzzyFinder unmount, terminal onopen throw,
// editor chunk rejection, portrait keyboard, low-height columns,
// filesystem loading/disk failure, a11y cascade, globe reduced
// motion, heading/region demotion, modal arrows, shortcut dispatch
// unification, shared 1s ticker, filesystem row extraction.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { installFakeTimers } from "./fakeTimers.mjs";

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

test("fuzzy finder: mount handle kept, unmounted after onclose (blocked at once)", () => {
    const boot = read("src/renderer/boot.ts");
    assert.match(boot, /import \{ flushSync, mount, unmount \} from "svelte";/);
    assert.match(boot, /const instance = flushSync\(\(\) =>\s*mount\(FuzzyFinder/);
    // onclose wrapper unmounts after the 100ms close blink.
    assert.match(boot, /prevOnclose\(\);[\s\S]{0,300}?setTimeout\(\(\) => void unmount\(instance\), 100\);/);
    // Blocked mount (no onclose) unmounts immediately.
    assert.match(boot, /else \{[\s\S]{0,120}?void unmount\(instance\);/);
});

test("terminal: onopen throw rejects instead of pending forever", () => {
    const term = read("src/renderer/components/TerminalClient.svelte");
    assert.match(term, /newSocket\.onopen = \(\) => \{[\s\S]*?try \{[\s\S]*?fit\(\);\s*resolve\(\);/);
    assert.match(term, /catch \(err\) \{[\s\S]*?opened = false;[\s\S]*?newSocket\.close\(\);[\s\S]*?reject\(/);
});

test("panels: editor chunk rejection handled even if never awaited", () => {
    const panels = read("src/renderer/panels.ts");
    assert.match(
        panels,
        /const editorChunk = import\("\.\/components\/SettingsEditor\.svelte"\);\s*(?:\/\/[^\n]*\n\s*)*editorChunk\.catch\(\(\) => \{\}\);/
    );
});

test("portrait keyboard: vw-based sizes inside the <=1/1 band only", () => {
    const extra = read("src/assets/css/extra_ratios.css");
    const bandStart = extra.indexOf("@media (aspect-ratio <= 1/1)");
    const band = extra.slice(bandStart, extra.indexOf("@media", bandStart + 1));
    assert.match(band, /section#keyboard \{\s*width: 100vw;/);
    assert.match(band, /div\.keyboard_key#keyboard_spacebar|#keyboard_spacebar \{\s*width: 36vw;/);
    assert.match(band, /margin: 0vw 1vw;/);
    assert.match(band, /font-size: 2\.4vw;/);
    // No vh sizing left for keyboard geometry in the band.
    assert.doesNotMatch(band, /keyboard[^{]*\{[^}]*[0-9]vh/);
});

test("low window: panel columns scroll instead of cutting off", () => {
    const column = read("src/assets/css/mod_column.css");
    assert.match(column, /@media \(max-height: 600px\) \{[\s\S]*?section\.mod_column \{[^}]*overflow-y: auto;/);
    assert.match(column, /@media \(max-height: 600px\) \{[\s\S]*?section\.mod_column > div \{[^}]*flex-shrink: 0;/);
});

test("filesystem: first loading shown with aria-busy, disk failure is not 100%", () => {
    const fsSvelte = read("src/renderer/components/Filesystem.svelte");
    assert.match(fsSvelte, /aria-busy="true"/);
    assert.match(fsSvelte, /id="fs_disp_empty" role="status">Loading/);
    assert.doesNotMatch(fsSvelte, /<progress value="100"/);
    const state = read("src/renderer/components/filesystemState.ts");
    assert.match(state, /_setInitialLoading\(false\)/);
    assert.doesNotMatch(state, /spaceBar\.bar\.value = 100;/);
    assert.match(state, /bar\.value = 0;/);
    assert.match(state, /aria-valuetext", "Unavailable"/);
});

test("a11y rules live after the theme; cyborg-focus keeps space bar + font floor", () => {
    const main = read("src/assets/css/main.css");
    assert.doesNotMatch(main, /forced-colors/);
    assert.doesNotMatch(main, /prefers-reduced-motion/);
    const a11y = read("src/assets/css/a11y.css");
    assert.match(a11y, /@media \(forced-colors: active\)/);
    assert.match(a11y, /@media \(prefers-reduced-motion: reduce\)/);
    assert.match(a11y, /button:disabled/);
    const boot = read("src/renderer/boot.ts");
    assert.match(boot, /assets\/css\/a11y\.css/);
    const panels = read("src/renderer/panels.ts");
    assert.match(panels, /a11y\.css/);
    const theme = JSON.parse(read("src/assets/themes/cyborg-focus.json"));
    assert.doesNotMatch(theme.injectCSS, /#fs_space_bar\{display:none\}/);
    assert.match(theme.injectCSS, /font-size:max\(0\.8vh,9px\)/);
});

test("globe: reduced motion stops the tick loop, pin updates render one frame", () => {
    const globe = read("src/renderer/components/LocationGlobe.svelte");
    assert.doesNotMatch(globe, /reducedMotion\?\.matches \? 1000/);
    assert.match(globe, /function renderOnce\(\): void/);
    assert.match(globe, /if \(reducedMotion\?\.matches\) \{\s*renderOnce\(\);\s*return;\s*\}/);
    // Pin mutation sites request a frame.
    assert.ok((globe.match(/renderOnce\(\)/g) ?? []).length >= 5);
});

test("panels: no h1, no per-panel region (column regions aggregate)", () => {
    for (const file of [
        "Clock.svelte",
        "Conninfo.svelte",
        "Cpuinfo.svelte",
        "Filesystem.svelte",
        "HardwareInspector.svelte",
        "LocationGlobe.svelte",
        "Netstat.svelte",
        "RamWatcher.svelte",
        "Sysinfo.svelte",
        "Toplist.svelte",
    ]) {
        const src = read(`src/renderer/components/${file}`);
        assert.doesNotMatch(src, /<h1[\s>]/, `${file} must not render h1`);
        assert.doesNotMatch(src, /role="region"/, `${file} region aggregated into column`);
    }
    const initUI = read("src/renderer/initUI.ts");
    assert.match(initUI, /id="mod_column_left" aria-label="System panel"/);
    assert.match(initUI, /id="mod_column_right" aria-label="Network panel"/);
});

test("modal: arrow keys move focus, editable targets keep native arrows", () => {
    const modal = read("src/renderer/components/Modal.svelte");
    assert.match(modal, /"ArrowDown" \|\| e\.key === "ArrowRight"/);
    assert.match(modal, /"ArrowUp" \|\| e\.key === "ArrowLeft"/);
    assert.match(modal, /e\.defaultPrevented/);
    assert.match(modal, /closest\("input, textarea, select, \[contenteditable\]"\)/);
});

test("keyboard: shortcut dispatch goes through handleShortcutTrigger", () => {
    const kb = read("src/renderer/components/Keyboard.svelte");
    assert.match(kb, /import \{ handleShortcutTrigger \} from "\.\.\/appShortcut\.js";/);
    assert.match(kb, /handleShortcutTrigger\(shortcut, \(action\) => w\.useAppShortcut\(action\)\);/);
    assert.doesNotMatch(kb, /w\.term\[w\.currentTerm\]\?\.\[fn\]\(shortcut\.action\)/);
});

test("1s polls ride the shared ticker", () => {
    for (const file of ["Clock.svelte", "Conninfo.svelte", "Cpuinfo.svelte"]) {
        const src = read(`src/renderer/components/${file}`);
        assert.match(src, /subscribeSecondTicker\(/, file);
        assert.doesNotMatch(src, /pollWhileVisible\([\s\S]{0,80}?, 1000\)/, file);
    }
    const state = read("src/renderer/components/filesystemState.ts");
    assert.match(state, /this\._timer = subscribeSecondTicker\(/);
});

const previousDocument = globalThis.document;
after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
});

test("second ticker: one interval for all subscribers, last clear stops it", async () => {
    const listeners = new Map();
    globalThis.document = {
        hidden: false,
        addEventListener: (type, fn) => {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(fn);
        },
        removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
    };
    const { subscribeSecondTicker } = await import("../../src/renderer/secondTicker.ts");
    const timers = installFakeTimers();
    try {
        let a = 0;
        let b = 0;
        const handleA = subscribeSecondTicker(() => a++);
        const handleB = subscribeSecondTicker(() => b++);
        assert.equal(listeners.get("visibilitychange").size, 1, "one visibility listener");
        await timers.advance(1000);
        assert.equal(a, 1);
        assert.equal(b, 1);
        handleA.clear();
        await timers.advance(1000);
        assert.equal(a, 1);
        assert.equal(b, 2);
        handleB.clear();
        assert.equal(listeners.get("visibilitychange").size, 0, "listener removed with last subscriber");
        await timers.advance(2000);
        assert.equal(b, 2);
    } finally {
        timers.restore();
    }
});

test("filesystem rows: extracted builder keeps keys, media stamp, dup ordinals", async () => {
    const { buildFsRows } = await import("../../src/renderer/components/filesystemRows.ts");
    const icon = { width: 24, height: 24, svg: "<path/>" };
    const icons = { showDisks: icon, file: icon, dir: icon, other: icon, "icon-image": icon };
    const entries = [
        { name: "Show disks", type: "showDisks" },
        { name: "a.png", path: "/a.png", type: "file", category: "file", size: 3, mtimeMs: 1 },
        { name: "a.png", path: "/a.png", type: "file", category: "file", size: 3, mtimeMs: 1 },
    ];
    const budget = { start: 0, sinceCheck: 0, yield: async () => false };
    const rows = await buildFsRows(
        entries,
        [undefined, "icon-image", "icon-image"],
        {
            icons,
            edexIcons: {},
            cwd: entries,
            iconColor: "rgb(1,2,3)",
        },
        budget
    );
    assert.equal(rows.length, 3);
    assert.equal(rows[0].action, "show-disks");
    assert.equal(rows[1].action, "open-media");
    assert.equal(entries[1].type, "image");
    assert.notEqual(rows[1].key, rows[2].key, "duplicate rows get distinct keys");
    // Superseded mid-build aborts.
    const many = Array.from({ length: 200 }, (_, i) => ({ name: `f${i}`, path: `/f${i}`, type: "file" }));
    const aborted = await buildFsRows(
        many,
        [],
        { icons, edexIcons: {}, cwd: many, iconColor: "" },
        {
            start: 0,
            sinceCheck: 0,
            yield: async () => true,
        }
    );
    assert.equal(aborted, null);
});
