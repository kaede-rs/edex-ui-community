// Svelte sink inventory: every {@html} / innerHTML-family /
// dynamic-URL / style-binding site in src/**/*.svelte is
// pinned to the allowlist below (file | kind | expression,
// duplicates kept). Svelte escapes ordinary interpolation, so
// these are the sites where a string reaches the DOM as
// markup, a URL, or CSS without that escaping; a new or
// changed site must be justified (escaped/static/trusted
// input, per CONTRIBUTING's PR rules) and the allowlist
// updated in the same change, never silently. Spread
// attributes are inventoried too: a spread can carry
// href/style past the attribute patterns. Literal
// setAttribute("style", "...") is not dynamic and is skipped;
// everything else is listed even when currently static, so
// turning it dynamic trips this test.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { root } from "./ciTestHelpers.mjs";

const ALLOWLIST = [
    'src/renderer/components/BootLog.svelte | innerHTML | ""',
    'src/renderer/components/BootLog.svelte | innerHTML | "<h1>eDEX-UI</h1>"',
    "src/renderer/components/BootLog.svelte | setAttribute-style | `background-color: rgb(${w().theme.r}, ${w().theme.g}, ${w().theme.b});border-bottom: 5px solid rgb(${w().theme.r}, ${w().theme.g}, ${w().theme.b});`",
    "src/renderer/components/BootLog.svelte | setAttribute-style | `border: 5px solid rgb(${w().theme.r}, ${w().theme.g}, ${w().theme.b});`",
    "src/renderer/components/BootLog.svelte | setAttribute-style | `border: 5px solid rgb(${w().theme.r}, ${w().theme.g}, ${w().theme.b});`",
    "src/renderer/components/DocReader.svelte | html | backwardsIcon.svg",
    "src/renderer/components/DocReader.svelte | html | forwardsIcon.svg",
    "src/renderer/components/DocReader.svelte | html | zoomInIcon.svg",
    "src/renderer/components/DocReader.svelte | html | zoomOutIcon.svg",
    'src/renderer/components/DocReader.svelte | style-prop | height = shrink < 1 ? `${fullViewport.height}px` : ""',
    "src/renderer/components/DocReader.svelte | style-prop | transform = `scale(${zoom / 100})`",
    "src/renderer/components/DocReader.svelte | style-prop | transform = `scale(${zoom / 100})`",
    'src/renderer/components/DocReader.svelte | style-prop | transformOrigin = "top left"',
    'src/renderer/components/DocReader.svelte | style-prop | transformOrigin = "top left"',
    'src/renderer/components/DocReader.svelte | style-prop | width = shrink < 1 ? `${fullViewport.width}px` : ""',
    "src/renderer/components/Keyboard.svelte | html | key.icon",
    "src/renderer/components/Keyboard.svelte | setAttribute-style | initialStyle",
    "src/renderer/components/Keyboard.svelte | spread | key.datasetAttrs",
    "src/renderer/components/Keyboard.svelte | spread | key.datasetAttrs",
    "src/renderer/components/Keyboard.svelte | spread | key.datasetAttrs",
    "src/renderer/components/Keyboard.svelte | spread | key.datasetAttrs",
    "src/renderer/components/Keyboard.svelte | spread | key.datasetAttrs",
    "src/renderer/components/MediaPlayer.svelte | html | resolveIcon(icons, 'fullscreen').svg",
    "src/renderer/components/MediaPlayer.svelte | html | resolveIcon(icons, 'play').svg",
    "src/renderer/components/MediaPlayer.svelte | html | resolveIcon(icons, 'volume').svg",
    'src/renderer/components/MediaPlayer.svelte | innerHTML | iconHtml(media.muted || media.volume === 0 ? "mute" : "volume")',
    'src/renderer/components/MediaPlayer.svelte | innerHTML | iconHtml(playing ? "pause" : "play")',
    'src/renderer/components/MediaPlayer.svelte | innerHTML | iconHtml(state ? "fullscreen-exit" : "fullscreen")',
    'src/renderer/components/MediaPlayer.svelte | style-prop | clip = "rect(0px, " + (vol * 100) / 20 + "vw,2vh,0px)"',
    'src/renderer/components/MediaPlayer.svelte | style-prop | cursor = "default"',
    'src/renderer/components/MediaPlayer.svelte | style-prop | cursor = "none"',
    'src/renderer/components/MediaPlayer.svelte | style-prop | width = Math.floor((media.currentTime / media.duration) * 100) + "%"',
    "src/renderer/components/MediaPlayer.svelte | url-prop | src = url",
    'src/renderer/components/Modal.svelte | html | options.html || ""',
    "src/renderer/components/Modal.svelte | html | options.messageHtml",
    "src/renderer/components/Modal.svelte | html | options.titleHtml",
    'src/renderer/components/Modal.svelte | setAttribute-style | `${draggedModal.zindex}${dragging ? "background: rgba(var(--color_r), var(--color_g), var(--color_b), 0.5);" : ""}left: ${draggedModal.posX}px;top: ${draggedModal.posY}px;`',
    'src/renderer/components/Modal.svelte | style-attr | style="z-index: {styleZIndex};"',
    "src/renderer/components/Sysinfo.svelte | html | uptimeHtml",
    'src/renderer/components/Toplist.svelte | innerHTML | `<td role="cell" class="pid"></td> <td role="cell" class="name"></td> <td role="cell" class="user"></td> <td role="cell" class="cpu"></td> <td role="cell" class="mem"></td> <td role="cell" class="state"></td> <td role="cell" class="started"></td> <td role="cell" class="runtime"></td>`',
];

function normalize(text) {
    return text.replace(/\s+/g, " ").trim();
}

// Source from `start` to the terminating ";" outside quotes,
// so a multiline template RHS is inventoried whole.
function statementFrom(source, start) {
    let quote = null;
    for (let i = start; i < source.length; i++) {
        const char = source[i];
        if (char === "\\") i++;
        else if (quote) {
            if (char === quote) quote = null;
        } else if (char === '"' || char === "'" || char === "`") quote = char;
        else if (char === ";") return source.slice(start, i);
    }
    return source.slice(start);
}

function svelteFiles(dir) {
    return fs
        .readdirSync(dir, { withFileTypes: true })
        .flatMap((entry) => {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) return svelteFiles(full);
            return entry.name.endsWith(".svelte") ? [full] : [];
        })
        .sort();
}

function scanSinks(file) {
    const source = fs.readFileSync(file, "utf8");
    const rel = path.relative(root, file).split(path.sep).join("/");
    const sinks = [];
    const add = (kind, expression) => sinks.push(`${rel} | ${kind} | ${normalize(expression)}`);
    for (const match of source.matchAll(/\{@html\s+([^}]+)\}/g)) add("html", match[1]);
    for (const match of source.matchAll(/\.(innerHTML|outerHTML)\s*=(?!=)\s*/g)) {
        add(match[1], statementFrom(source, match.index + match[0].length));
    }
    for (const match of source.matchAll(/\.insertAdjacentHTML\s*\(/g)) {
        add("insertAdjacentHTML", statementFrom(source, match.index + 1));
    }
    for (const match of source.matchAll(
        /(?<![\w.])(href|src|action|formaction|poster|srcset|xlink:href)\s*=\s*(\{[^}]*\}|"[^"]*\{[^"]*")/g
    )) {
        add("url-attr", `${match[1]}=${match[2]}`);
    }
    for (const match of source.matchAll(/\.(src|href|poster)\s*=(?!=)\s*/g)) {
        add("url-prop", `${match[1]} = ${statementFrom(source, match.index + match[0].length)}`);
    }
    for (const match of source.matchAll(/(?<![\w.])style(?::[a-z-]+)?\s*=\s*(\{[^}]*\}|"[^"]*\{[^"]*")/g)) {
        add("style-attr", match[0]);
    }
    for (const match of source.matchAll(/\.style\.([a-zA-Z]+)\s*=(?!=)\s*/g)) {
        add("style-prop", `${match[1]} = ${statementFrom(source, match.index + match[0].length)}`);
    }
    for (const match of source.matchAll(
        /\.setAttribute\(\s*"(style|href|src|action|formaction|poster|srcset)"\s*,\s*/g
    )) {
        let rhs = normalize(statementFrom(source, match.index + match[0].length));
        if (rhs.endsWith(")")) rhs = rhs.slice(0, -1).trim();
        if (/^"[^"]*"$/.test(rhs)) continue;
        add(`setAttribute-${match[1]}`, rhs);
    }
    for (const match of source.matchAll(/\{\.\.\.([^}]+)\}/g)) add("spread", match[1]);
    return sinks;
}

test("Svelte sinks match the allowlist exactly", () => {
    const found = svelteFiles(path.join(root, "src")).flatMap(scanSinks).sort();
    assert.deepEqual(
        found,
        [...ALLOWLIST].sort(),
        "new/changed Svelte sink: justify the site (escaped/static/trusted) and update ALLOWLIST in svelteSinks.test.mjs"
    );
});
