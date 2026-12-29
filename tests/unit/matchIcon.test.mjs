import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import matchIcon from "../../src/assets/misc/file-icons-match.js";

// Expected values verified by running matchIcon, not guessed: ".gitignore"->"gear", "README.md"->"markdown"
// (an earlier .md rule fires first). These tests pin the real behaviour.

test("matchIcon maps known extensions", () => {
    assert.equal(matchIcon("index.js"), "js");
    assert.equal(matchIcon("app.ts"), "ts");
    assert.equal(matchIcon("main.py"), "python");
    assert.equal(matchIcon("style.css"), "css3");
    assert.equal(matchIcon("data.json"), "json");
    assert.equal(matchIcon("photo.png"), "image");
    assert.equal(matchIcon("archive.zip"), "zip");
});

test("matchIcon maps directories, dotfiles and bare names", () => {
    // Upstream quirks, identical at HEAD 4ccdf0c (verified against
    // the sequential matcher there): a "projects" folder matches
    // the book icon, and zip/pdf/gitignore match icon names that
    // file-icons.json does not carry, so the renderer falls back
    // to the generic file icon. Pin the matcher side so a future
    // table change cannot silently alter either.
    assert.equal(matchIcon("projects"), "book");
    assert.equal(matchIcon("document.pdf"), "icon-file-pdf");
    assert.equal(matchIcon("node_modules"), "node");
    assert.equal(matchIcon(".gitignore"), "gear");
    assert.equal(matchIcon(".env"), "dotenv");
    assert.equal(matchIcon(".dockerignore"), "docker");
    assert.equal(matchIcon("Dockerfile"), "docker");
    assert.equal(matchIcon("Makefile"), "checklist");
    assert.equal(matchIcon("LICENSE"), "book");
});

test("matchIcon is case-insensitive", () => {
    assert.equal(matchIcon("README.md"), "markdown");
    assert.equal(matchIcon("readme.md"), "markdown");
    assert.equal(matchIcon("CHANGELOG.md"), "markdown");
});

test("matchIcon works on paths, not just basenames", () => {
    assert.equal(matchIcon("src/index.ts"), "ts");
    assert.equal(matchIcon("test.spec.js"), "js");
});

test("matchIcon returns undefined for unknown files", () => {
    assert.equal(matchIcon("unknown.xyz123"), undefined);
});

// Parity: table-driven matcher must agree with the original sequential regex scan (rule order = priority)
// on a rule-derived corpus plus deterministic random names; the oracle is pre-optimization semantics.
import { matchIconRules } from "../fixtures/file-icons-rules.js";

test("matchIcon agrees with sequential regex scan (parity corpus)", () => {
    const compiled = matchIconRules.map(([pat, flags, icon]) => [new RegExp(pat, flags.replace("g", "")), icon]);
    const naive = (name) => {
        for (const [regex, icon] of compiled) {
            if (regex.test(name)) return icon;
        }
        return undefined;
    };
    const names = new Set([
        "Dockerfile",
        "Makefile",
        "LICENSE",
        "README.md",
        ".gitignore",
        ".env",
        "node_modules",
        "src/index.ts",
        "unknown.xyz123",
        "Icon\r",
        "run.n",
        "file.dockerfile",
        "a/b/.dockerignore",
        "gemfile",
        "Gemfile.lock",
        "archive.tar.gz",
        "x.spec.tsx",
        ".hidden",
        "UPPER.TS",
    ]);
    const exts = [];
    for (const [pat] of matchIconRules) {
        for (const m of pat.matchAll(/\\\.([A-Za-z0-9][A-Za-z0-9_-]*)/g)) exts.push(m[1]);
        const exact = pat.match(/^\^([A-Za-z0-9._\- ]+)\$$/);
        if (exact) {
            names.add(exact[1]);
            names.add(exact[1].toUpperCase());
        }
    }
    for (const ext of new Set(exts)) {
        names.add(`file.${ext}`);
        names.add(`FILE.${ext.toUpperCase()}`);
    }
    let seed = 42;
    const rnd = () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed / 2147483648;
    };
    for (let i = 0; i < 300; i++) {
        names.add(`rand${i}-${Math.floor(rnd() * 1e6)}.${exts[Math.floor(rnd() * exts.length)]}`);
        names.add(`noext${Math.floor(rnd() * 1e6)}`);
    }
    for (const name of names) {
        assert.equal(matchIcon(name), naive(name), `parity for ${JSON.stringify(name)}`);
    }
});

// Matcher logic lives in the generator: rendering committed rules must reproduce the committed matcher and
// fixture byte for byte, so regeneration cannot revert to the slow scan or re-embed raw rules.
import { renderMatchRulesFixture, renderMatchScript } from "../../tools/file-icons-generator.js";

test("file-icons-match.js is exactly what the generator renders", () => {
    const committed = fs.readFileSync(new URL("../../src/assets/misc/file-icons-match.js", import.meta.url), "utf8");
    assert.equal(renderMatchScript(matchIconRules), committed);
    assert.ok(!committed.includes("matchIconRules"), "raw rules stay in the fixture, not the shipped matcher");
});

test("file-icons-rules.js fixture is exactly what the generator renders", () => {
    const committed = fs.readFileSync(new URL("../fixtures/file-icons-rules.js", import.meta.url), "utf8");
    assert.equal(renderMatchRulesFixture(matchIconRules), committed);
});

import { sanitizeSvg } from "../../tools/file-icons-generator.js";

test("sanitizeSvg strips active content however it is spelled", () => {
    const cases = [
        '<path d="M0 0" onload="alert(1)"/>',
        '<path/onload=alert(1) d="M0 0"/>',
        "<path d=\"M0 0\" ONCLICK = 'alert(1)'/>",
        '<script>alert(1)</script><path d="M0 0"/>',
        '<foreignObject><body onload="alert(1)"></body></foreignObject><path d="M0 0"/>',
        '<a href="javascript:alert(1)"><path d="M0 0"/></a>',
        '<a xlink:href="&#106;avascript:alert(1)"><path d="M0 0"/></a>',
        '<image href="https://example.invalid/x.png"/><path d="M0 0"/>',
        '<use href="data:image/svg+xml,<svg onload=alert(1)></svg>"/><path d="M0 0"/>',
        '<path d="M0 0"><animate attributeName="href" values="javascript:alert(1)"/></path>',
        '<path d="M0 0"><set attributeName="onload" to="alert(1)"/></path>',
        '<animateTransform attributeName="transform" onbegin="alert(1)"/><path d="M0 0"/>',
        '<style>@import "https://example.invalid/x.css";</style><path d="M0 0"/>',
        '<style>.a{fill:url(https://example.invalid/x)}</style><path d="M0 0"/>',
        '<style>.a{width:expression(alert(1))}</style><path d="M0 0"/>',
        '<path d="M0 0" style="fill:url(javascript:alert(1))"/>',
        '<path d="M0 0" fill="url(https://example.invalid/paint)"/>',
        '<img srcset="https://example.invalid/x.png 1x"/><path d="M0 0"/>',
        '<img imagesrcset="https://example.invalid/x.png 1x"/><path d="M0 0"/>',
        '<g xml:base="https://example.invalid/"><use href="#shape"/></g><path d="M0 0"/>',
        '<path d="M0 0" style="background:image-set(\'https://example.invalid/x.png\' 1x)"/>',
        '<path d="M0 0" style="background:-webkit-image-set(\'https://example.invalid/x.png\' 1x)"/>',
        '<path d="M0 0" style="background:cross-fade(\'https://example.invalid/x.png\' 50%, red)"/>',
        '<style>.st0{background:image-set("https://example.invalid/x.png" 1x)}</style><path d="M0 0"/>',
        '<path d="M0 0" style="fill:url&#40;https://example.invalid/x)"/>',
        '<path d="M0 0" fill="url&#40;https://example.invalid/paint)"/>',
        '<path d="M0 0" style="fill:&#117;rl(https://example.invalid/x)"/>',
        // CodeQL js/bad-tag-filter + incomplete-multi-character
        // shapes: whitespace inside the end tag, and removal
        // that would re-form the dangerous token.
        '<script>alert(1)</script\t\n bar><path d="M0 0"/>',
        '<scr<script>ipt>alert(1)</scr</script>ipt><path d="M0 0"/>',
        '<path d="M0 0" ononload="alert(1)"/>',
    ];
    for (const input of cases) {
        const out = sanitizeSvg(input);
        assert.doesNotMatch(
            out,
            /onload|onclick|onbegin|<script|foreignObject|javascript:|example\.invalid|@import|expression\(|<animate|<set|srcset|xml:base|image-set|cross-fade/i,
            `${input} -> ${out}`
        );
        assert.match(out, /M0 0/, `benign path survives: ${input} -> ${out}`);
    }
});

test("sanitizeSvg drops comment/CDATA breakouts and survives out-of-range references", () => {
    // Abrupt comment closings end the comment in the DOM, so the
    // markup after them is live; the whole token must go.
    for (const input of [
        "<!--><img src=x onerror=alert(1)>-->",
        "<!---><img src=x onerror=alert(1)>-->",
        "<!-- x --!><img src=x onerror=alert(1)> -->",
        "<style><![CDATA[</style><img src=x onerror=alert(1)>]]></style>",
    ]) {
        assert.doesNotMatch(sanitizeSvg(input), /onerror|<img/, input);
    }
    // Benign license comments and plain CDATA style text survive.
    assert.equal(sanitizeSvg("<!-- license - ok --><path/>"), "<!-- license - ok --><path/>");
    assert.equal(sanitizeSvg("<style><![CDATA[.st0{fill:#fff}]]></style>"), "<style>.st0{fill:#fff}</style>");
    // Out-of-range numeric references are U+FFFD to a browser,
    // not a RangeError for the generator.
    assert.equal(sanitizeSvg('<a href="&#x110000;javascript:alert(1)"/>'), "<a/>");
    assert.doesNotThrow(() => sanitizeSvg("<style>.a{fill:\\110000}</style>"));
});

test("sanitizeSvg style elements keep only .stN class-selector rules", () => {
    // Inlined <style> is document-global: any other selector can
    // restyle/overlay the host page, so the whole block drops.
    for (const input of [
        "<style>*{display:none}</style><path/>",
        "<style>body{opacity:0}</style><path/>",
        "<style>.app{display:none}</style><path/>",
        "<style>#terminal{opacity:0}</style><path/>",
        "<style>.st0{fill:#fff}.app{display:none}</style><path/>",
        "<style>.st0:hover{fill:#fff}</style><path/>",
        "<style>@media (min-width:1px){.st0{fill:#fff}}</style><path/>",
        "<style>@keyframes x{from{opacity:0}}</style><path/>",
    ]) {
        assert.equal(sanitizeSvg(input), "<style></style><path/>", input);
    }
    const benign = '<style>.st0{fill:#fff}.st1,.st2{stroke:#000}</style><path class="st0"/>';
    assert.equal(sanitizeSvg(benign), benign);
});

test("sanitizeSvg allowlists attributes and style declarations (no overlay/interaction)", () => {
    // Layout CSS must not turn an icon into a fixed overlay, in
    // style= or inside a surviving .stN rule; paint survives.
    assert.equal(
        sanitizeSvg('<path d="M0 0" style="position:fixed;inset:0;background:red;fill:#fff"/>'),
        '<path d="M0 0" style="fill:#fff"/>'
    );
    assert.equal(
        sanitizeSvg('<style>.st0{position:fixed;inset:0;fill:#fff}</style><path class="st0"/>'),
        '<style>.st0{fill:#fff}</style><path class="st0"/>'
    );
    // Entity/CSS-escape spellings of a layout property drop too.
    assert.equal(sanitizeSvg('<path d="M0" style="&#112;osition:fixed;fill:red"/>'), '<path d="M0" style="fill:red"/>');
    assert.equal(sanitizeSvg('<path d="M0" style="p\\6fsition:fixed;fill:red"/>'), '<path d="M0" style="fill:red"/>');
    // Interaction attributes are not on the attribute allowlist.
    assert.equal(
        sanitizeSvg('<path d="M0 0" accesskey="x" contenteditable tabindex="0" focusable="true"/>'),
        '<path d="M0 0"/>'
    );
    // A host class name would restyle the icon with host layout
    // rules; only the icon sets' own class shapes survive.
    assert.equal(sanitizeSvg('<path d="M0 0" class="modal st0"/>'), '<path d="M0 0" class="st0"/>');
    assert.equal(sanitizeSvg('<path d="M0 0" class="modal"/>'), '<path d="M0 0"/>');
    // Benign paint declarations (incl. display:none subpaths)
    // pass byte-identical.
    const benign =
        '<style>.st0{display:none;fill:#fff}</style><path class="st0" d="M0" style="fill-rule:evenodd;stroke:#000"/>';
    assert.equal(sanitizeSvg(benign), benign);
});

test("sanitizeSvg drops ids and fragment references (host DOM clobbering)", () => {
    // Inlined into the host DOM: an arbitrary id collides with
    // host ids, and with no icon-local id surviving, every
    // fragment reference can only target a host element.
    assert.equal(sanitizeSvg('<path id="modal" d="M0"/>'), '<path d="M0"/>');
    assert.equal(sanitizeSvg('<use href="#modal"/><use xlink:href="#modal"/>'), "<use/><use/>");
    assert.equal(sanitizeSvg('<path fill="url(#host-grad)" d="M0"/>'), '<path d="M0"/>');
    assert.equal(sanitizeSvg('<path clip-path="url(#host-clip)" d="M0"/>'), '<path d="M0"/>');
    assert.equal(
        sanitizeSvg('<path style="fill:url(#host-grad);stroke:#000" d="M0"/>'),
        '<path style="stroke:#000" d="M0"/>'
    );
    assert.equal(sanitizeSvg("<style>.st0{fill:url(#host-grad)}</style><path/>"), "<style></style><path/>");
    // Entity/escape spellings of url( drop the same way.
    assert.equal(sanitizeSvg('<path fill="url&#40;#host-grad)" d="M0"/>'), '<path d="M0"/>');
});

test("sanitizeSvg keeps benign icons byte-identical, incl. shipped set", () => {
    const benign =
        '<style type="text/css">.st0{fill-rule:evenodd;clip-rule:evenodd;fill:#111418;}</style>' +
        '<path class="st0" d="M0 0L1 1" style="fill-rule:evenodd;"/>';
    assert.equal(sanitizeSvg(benign), benign);
    const icons = JSON.parse(
        fs.readFileSync(new URL("../../src/assets/icons/file-icons.json", import.meta.url), "utf8")
    );
    for (const [name, icon] of Object.entries(icons)) {
        assert.equal(sanitizeSvg(icon.svg), icon.svg, `shipped icon ${name} unchanged`);
    }
});
