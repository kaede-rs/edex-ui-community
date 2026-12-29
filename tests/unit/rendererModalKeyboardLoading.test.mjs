// Round 10 renderer regressions: modal close inert/guards,
// keyboard mount recovery, DocReader pending sync, terminal link
// handler, icon fallback, loading/failure states, reduced-motion
// boot, clock text nodes, fonts timeout, globe visibility build,
// filesystem churn backoff, catch whys. Source contracts where
// the component harnesses cannot see the behaviour (CSS, timing).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

test("modal: close inerts the element and handlers guard on closed", () => {
    const modal = read("src/renderer/components/Modal.svelte");
    // Inert applied on close, and the background sync must not
    // undo it during the 100ms blink before removal.
    assert.match(modal, /closingEl\.inert = true/);
    assert.match(modal, /blink/);
    // Late dispose after the document global is gone must not
    // throw (CI: unhandled ReferenceError between tests).
    assert.match(modal, /typeof document === "undefined"\) return;/);
    // Teardown removes listeners via the captured window, not
    // the global the harness may have deleted (CI round 2).
    assert.match(modal, /w\.removeEventListener\("resize", onWindowResize\)/);
    assert.doesNotMatch(modal, /window\.removeEventListener/);
    // click / keydown / drag entry points bail once closed.
    assert.match(modal, /addEventListener\("click", \(e\) => \{\s*if \(closed\) return;/);
    assert.match(modal, /addEventListener\("keydown", \(e\) => \{\s*if \(closed\) return;/);
    assert.match(modal, /function modalMousedownHandler\(e: MouseEvent\): void \{\s*if \(closed\) return;/);
    assert.match(modal, /function modalTouchstartHandler\(e: TouchEvent\): void \{\s*if \(closed\) return;/);
});

test("keyboard: mount failure restores previous layout, placeholder not outgoing", () => {
    const keyboard = read("src/renderer/keyboard.ts");
    assert.match(keyboard, /currentLayout/);
    // Placeholder (no key rows) is not captured as the outgoing
    // keyboard's style/class.
    assert.match(keyboard, /keyboard_row/);
    // Failure path removes remnants and remounts the old layout.
    assert.match(keyboard, /catch \(err\) \{[\s\S]*?mountKeyboard\(previousLayout/);
});

test("docreader: pending render keeps pageNum in sync on failure", () => {
    const doc = read("src/renderer/components/DocReader.svelte");
    // Successful render syncs pageNum to the rendered page; a
    // failure with a queued page leaves pageNum on the queued
    // target instead of snapping back under the pending render.
    assert.match(doc, /pageNum = num;/);
    assert.match(doc, /pageNum = pageNumPending \?\? renderedPage;/);
});

test("terminal: explicit linkHandler opens only http(s) via bridge", () => {
    const term = read("src/renderer/components/TerminalClient.svelte");
    assert.match(term, /linkHandler: \{/);
    assert.match(term, /allowNonHttpProtocols: false/);
    assert.match(term, /parsed\.protocol !== "http:" && parsed\.protocol !== "https:"/);
    assert.match(term, /w\.edex\.shell\.openExternal\(parsed\.href\)/);
});

test("icons: built-in generic fallback behind every reference", () => {
    const fallback = read("src/renderer/components/iconFallback.ts");
    assert.match(fallback, /export const FALLBACK_ICON/);
    assert.match(fallback, /export function resolveIcon/);
    assert.match(fallback, /export function iconOrFallback/);
    for (const file of ["DocReader.svelte", "MediaPlayer.svelte"]) {
        const src = read(`src/renderer/components/${file}`);
        assert.doesNotMatch(src, /icons\['[a-z-]+'\]!/, `${file} must not dereference icons directly`);
        assert.match(src, /resolveIcon\(icons,/, file);
    }
    const fsRows = read("src/renderer/components/filesystemRows.ts");
    assert.match(fsRows, /icon = iconOrFallback\(icon\);/);
});

test("loading/failure states: empty width, media status, panel failures", () => {
    assert.match(read("src/assets/css/filesystem.css"), /p#fs_disp_empty \{[^}]*width: 100%;/);
    const media = read("src/renderer/components/MediaPlayer.svelte");
    assert.match(media, /\{#if loading && !loadError\}<div class="media_time" role="status">Loading/);
    const fsState = read("src/renderer/components/filesystemState.ts");
    assert.match(fsState, /role="status">Loading/);
    const conninfo = read("src/renderer/components/Conninfo.svelte");
    assert.match(conninfo, /\.catch\(\(\) => \{[\s\S]*?loaded = true;[\s\S]*?failed = true;/);
    const ram = read("src/renderer/components/RamWatcher.svelte");
    assert.match(ram, /aria-busy=\{!loaded && !failed\}/);
    assert.match(ram, /failed = true;/);
    const toplist = read("src/renderer/components/Toplist.svelte");
    assert.match(toplist, /aria-busy=\{!loaded && !failed\}/);
    assert.match(toplist, /UNAVAILABLE/);
});

test("boot/globe/xterm: reduced-motion title, ultrawide placeholder, viewport bg", () => {
    const bootLog = read("src/renderer/components/BootLog.svelte");
    assert.match(bootLog, /prefers-reduced-motion: reduce/);
    const extra = read("src/assets/css/extra_ratios.css");
    assert.match(extra, /div#mod_globe_canvas_placeholder \{\s*width: 85%;/);
    assert.match(
        read("src/assets/css/main_shell.css"),
        /\.xterm \.xterm-viewport \{\s*background-color: var\(--color_light_black\);/
    );
});

test("headings keep semantics; clock aria-label and text-node digits", () => {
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
        assert.doesNotMatch(read(`src/renderer/components/${file}`), /<h[123] role="presentation"/, file);
    }
    assert.doesNotMatch(read("src/renderer/initUI.ts"), /<h[13][^>]*role="presentation"/);
    const clock = read("src/renderer/components/Clock.svelte");
    assert.doesNotMatch(clock, /@html/);
    assert.match(clock, /aria-label=\{`Current time \$\{timeText\}`\}/);
    assert.match(clock, /\{#each chars as char/);
});

test("fonts.ready races a timeout", () => {
    const boot = read("src/renderer/boot.ts");
    assert.match(boot, /Promise\.race\(\[\s*document\.fonts\.ready/);
    assert.match(boot, /setTimeout\(/);
});

test("globe construction waits for visibility", () => {
    const globe = read("src/renderer/components/LocationGlobe.svelte");
    // Observer installed before the build timer fires, and the
    // build is deferred while hidden/off-screen.
    assert.match(globe, /buildPendingAttempt/);
    assert.match(globe, /document\.hidden \|\| !globeVisible/);
});

test("filesystem churn backoff is capped and starts at the normal interval", () => {
    const fsState = read("src/renderer/components/filesystemState.ts");
    assert.match(fsState, /refreshIntervalMs/);
    assert.match(fsState, /Math\.min\(1000 \* 2 \*\* Math\.max\(0, streak - 2\), 8000\)/);
});

test("empty catches carry their why", () => {
    const globe = read("src/renderer/components/LocationGlobe.svelte");
    assert.doesNotMatch(globe, /\} catch \{\s*\} finally/);
    assert.doesNotMatch(globe, /\} catch \{\s*return;\s*\}/);
});
