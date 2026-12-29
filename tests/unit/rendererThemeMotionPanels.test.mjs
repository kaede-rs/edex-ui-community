// Round 9 renderer regressions: theme injectCSS x ratio bands,
// reduced-motion delays, media/conninfo/globe loading states,
// aria-invalid marker, unsubscribe identity, resize generation,
// terminal addon destroy guard, toplist row reuse, ping cadence.
// Behavioural coverage lives in the component harnesses; these
// pin the source-level contracts those harnesses cannot see
// (CSS cascade, bridge-less modules, timing constants).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
const theme = (name) => JSON.parse(read(`src/assets/themes/${name}.json`));

test("theme injectCSS: narrow bands do not lose or push off panels", () => {
    // notype hides the keyboard; extra_ratios hides the
    // filesystem <=27/20. The theme must restore it there.
    for (const name of ["apollo-notype", "chalkboard-notype", "navy-notype", "tron-notype", "cyborg-focus"]) {
        assert.match(
            theme(name).injectCSS,
            /@media \(aspect-ratio <= 27\/20\) \{section#filesystem\{display:block\}\}/,
            `${name} restores filesystem in the narrow band`
        );
    }
    // typeleft swap shift is undone where the filesystem hides.
    assert.match(
        theme("tron-typeleft").injectCSS,
        /@media \(aspect-ratio <= 27\/20\) \{section#filesystem\{left:0\}section#keyboard\{right:0\}\}/
    );
    // disrupted vh shifts become vw below the 16:9 band, and
    // the ultrawide rules cover the band, not one exact ratio.
    for (const name of ["navy-disrupted", "tron-disrupted"]) {
        const css = theme(name).injectCSS;
        assert.match(css, /@media \(aspect-ratio < 76\/45\) \{section#main_shell\{left:16vw\}/, name);
        assert.match(css, /@media \(aspect-ratio > 56\/27\)/, name);
        assert.doesNotMatch(css, /aspect-ratio:64\/27/, name);
    }
    assert.match(
        theme("tron-fulltype").injectCSS,
        /@media \(aspect-ratio <= 1\/1\) \{div\.keyboard_key#keyboard_spacebar\{width:36vw/
    );
});

test("reduced motion: panel stagger, _delay chain, indeterminate bar", () => {
    assert.match(read("src/renderer/panels.ts"), /skipAnimation \|\| reducedMotion/);
    assert.match(read("src/renderer/context.ts"), /prefers-reduced-motion: reduce/);
    const filesystem = read("src/assets/css/filesystem.css");
    // The reduced-motion bar rule lives in a11y.css (after theme).
    assert.match(
        read("src/assets/css/a11y.css"),
        /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?div#fs_space_bar > progress:not\(\[value\]\)::after \{\s*animation: none;/
    );
    // Filesystem rows skip off-screen rendering at fixed sizes.
    assert.match(filesystem, /content-visibility: auto;\s*contain-intrinsic-height: 8\.5vh;/);
    assert.match(filesystem, /div#fs_disp_container\.disks > \* \{\s*content-visibility: visible;/);
});

test("media player: contain fit, loading inert state, fullscreen tabindex", () => {
    assert.match(read("src/assets/css/media_player.css"), /\.media_container \.media \{\s*object-fit: contain;/);
    const player = read("src/renderer/components/MediaPlayer.svelte");
    assert.match(player, /aria-busy=\{loading\}/);
    assert.match(player, /const controlsInert = \$derived\(!!loadError \|\| loading\)/);
    // Every control, fullscreen included, shares the inert rule.
    assert.equal(player.match(/tabindex=\{controlsInert \? -1 : 0\}/g).length, 5);
    assert.doesNotMatch(player, /tabindex="0" aria-label="Enter fullscreen"/);
});

test("conninfo/globe placeholders and settings aria-invalid marker", () => {
    const conninfo = read("src/renderer/components/Conninfo.svelte");
    assert.match(conninfo, /\$state\("-- \/ --"\)/);
    assert.match(conninfo, /aria-busy=\{!loaded && !failed\}/);
    const globe = read("src/renderer/components/LocationGlobe.svelte");
    assert.match(globe, /LOADING WORLD VIEW/);
    assert.match(globe, /WORLD VIEW UNAVAILABLE/);
    assert.doesNotMatch(globe, /0\.0000, 0\.0000/);
    // Header writes only on change (2s poll).
    assert.equal(globe.match(/headerInfo\.innerText/g).length, 1, "single guarded innerText write");
    assert.match(
        read("src/assets/css/modal.css"),
        /input\[aria-invalid="true"\][\s\S]*?border-color: var\(--color_red\)/
    );
});

test("adapter unsubscribe identity, resize generation, addon destroy guard", () => {
    assert.match(
        read("src/renderer/edexAdapter.ts"),
        /handlers\.size === 0 && subscribers\.get\(channel\) === handlers/,
        "double unsubscribe cannot delete a recreated channel Set"
    );
    const boot = read("src/renderer/boot.ts");
    assert.match(boot, /let resizeGeneration = 0;/);
    assert.ok(boot.match(/if \(!isCurrent\(\)\) return false;/g).length >= 3, "stale resize runs bail after awaits");
    const terminal = read("src/renderer/components/TerminalClient.svelte");
    const destroyedAt = terminal.indexOf("let destroyed = false;");
    const addonAt = terminal.indexOf("const ligaturesImport");
    assert.ok(destroyedAt !== -1 && destroyedAt < addonAt, "destroyed declared before the addon IIFE");
    assert.match(terminal, /await ligaturesImport;\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*if \(destroyed\) return;/);
    assert.match(terminal, /await webglImport;\s*if \(destroyed\) return;/);
});

test("toplist row reuse at 2s, netstat ping at 10s", () => {
    const toplist = read("src/renderer/components/Toplist.svelte");
    assert.match(toplist, /const rowByKey = new Map/);
    assert.match(toplist, /pollWhileVisible\(updateProcessList, 2000\)/);
    assert.match(read("src/assets/css/mod_processlist.css"), /tbody tr \{\s*content-visibility: auto;/);
    const netstat = read("src/renderer/components/Netstat.svelte");
    assert.match(netstat, /pollCount % 5 !== 1/, "ping every fifth 2s poll");
});
