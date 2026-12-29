// Pure theme-CSS validation (src/renderer/cssPurify.ts),
// extracted from context.ts: no window needed to test it.
import test from "node:test";
import assert from "node:assert/strict";
import { purifyCSS, safeCssColor, safeFontName, safeRgbComponent } from "../../src/renderer/cssPurify.ts";

test("purifyCSS: remote-resource and breakout constructs are stripped", () => {
    for (const css of [
        '@import "https://evil.example/x.css";',
        '@\\69mport "https://evil.example/x.css";',
        '@\\000069mport "https://evil.example/x.css";',
        "a { background: u\\72l(https://evil.example/x.png); }",
        "a { background: \\75 rl(https://evil.example/x.png); }",
        "a { background: \\url(https://evil.example/x.png); }",
        "a { background: image-set('https://evil.example/x.png' 1x); }",
        "a { background: image('https://evil.example/x.png'); }",
        "a { background: image(url(https://evil.example/x.png)); }",
        "a { background: cross-fade(url(https://evil.example/x.png) 50%, red); }",
        "a { background: element(#evil); }",
        "a { background: paint(evil); }",
        "a { background: \\69mage('https://evil.example/x.png'); }",
        "a { background: cross\\2d fade(url(https://evil.example/x.png) 50%, red); }",
        // Hyphen hex escapes: \2d is "-", with or without the
        // whitespace terminator (image-set's "s" is not a hex
        // digit, so no terminator is needed there).
        "a { background: image\\2dset('https://evil.example/x.png' 1x); }",
        "a { background: image\\2d set('https://evil.example/x.png' 1x); }",
        "a { background: image\\-set('https://evil.example/x.png' 1x); }",
        "a { background: \\69mage\\2dset('https://evil.example/x.png' 1x); }",
        "a { background: cross\\00002d fade(url(https://evil.example/x.png) 50%, red); }",
        "a { width: expression(alert(1)); }",
        "a { background: javascript:alert(1); }",
        "</style><script>alert(1)</script>",
        // Re-forming token: one pass would leave "<style" behind.
        "<st<styleyle",
    ]) {
        const out = purifyCSS(css);
        assert.ok(!out.includes("evil.example"), `${css} -> ${out}`);
        assert.ok(!out.includes("expression"), `${css} -> ${out}`);
        assert.ok(!out.includes("<"), `${css} -> ${out}`);
    }
});

test("purifyCSS: image/cross-fade/element/paint functions are removed whole", () => {
    for (const fn of ["image", "cross-fade", "element", "paint"]) {
        const out = purifyCSS(`a { background: ${fn}(whatever); color: red; }`);
        assert.ok(!out.includes(fn), `${fn} -> ${out}`);
        assert.ok(out.includes("color: red"), `${fn} -> ${out}`);
    }
    // Nested url inside cross-fade leaves no residue behind.
    assert.equal(purifyCSS("a { background: cross-fade(url(x.png) 50%, red); }"), "a { background: ; }");
});

test("purifyCSS: benign CSS and non-string inputs", () => {
    const benign = "body { color: #abc; content: '\\201C'; }";
    assert.equal(purifyCSS(benign), benign);
    assert.equal(purifyCSS(undefined), "");
    assert.equal(purifyCSS(42), "42");
    assert.equal(purifyCSS({ toString: () => "a { color: red; }" }), "a { color: red; }");
});

test("safeCssColor: hex/rgb/named pass, everything else falls back", () => {
    assert.equal(safeCssColor("#a1b2c3", "red"), "#a1b2c3");
    assert.equal(safeCssColor(" rgb(1, 2, 3) ", "red"), "rgb(1, 2, 3)");
    assert.equal(safeCssColor("rgba(1,2,3,0.5)", "red"), "rgba(1,2,3,0.5)");
    assert.equal(safeCssColor("rebeccapurple", "red"), "rebeccapurple");
    assert.equal(safeCssColor("red; } body { display:none", "blue"), "blue");
    assert.equal(safeCssColor("url(evil)", "blue"), "blue");
    assert.equal(safeCssColor(123, "blue"), "blue");
    assert.equal(safeCssColor(undefined, undefined), undefined);
    // Valid shapes that must keep passing.
    assert.equal(safeCssColor("#abc", "red"), "#abc");
    assert.equal(safeCssColor("#abcd", "red"), "#abcd");
    assert.equal(safeCssColor("#aabbccdd", "red"), "#aabbccdd");
    assert.equal(safeCssColor("rgb(255, 0, 128)", "red"), "rgb(255, 0, 128)");
    assert.equal(safeCssColor("rgba(1,2,3,1)", "red"), "rgba(1,2,3,1)");
    assert.equal(safeCssColor("rgba(1,2,3,.5)", "red"), "rgba(1,2,3,.5)");
    assert.equal(safeCssColor("transparent", "red"), "transparent");
    assert.equal(safeCssColor("RebeccaPurple", "red"), "RebeccaPurple");
});

test("safeCssColor: invalid hex lengths, out-of-range rgb and unknown names fall back", () => {
    for (const invalid of [
        "#12345",
        "#1234567",
        "#12",
        "#ggg",
        "rgb(999,0,0)",
        "rgb(0,256,0)",
        "rgb(0,0,300)",
        "rgba(0,0,0,2)",
        "rgba(0,0,0,1.5)",
        "rgb(-1,0,0)",
        "rgb(1.5,0,0)",
        "notacolor",
        "bluish",
        "redblue",
    ]) {
        assert.equal(safeCssColor(invalid, "blue"), "blue", invalid);
    }
});

test("safeFontName / safeRgbComponent: strict shapes only", () => {
    assert.equal(safeFontName("IBM Plex Sans", "Fira Mono"), "IBM Plex Sans");
    assert.equal(safeFontName('x"; } evil', "Fira Mono"), "Fira Mono");
    assert.equal(safeFontName("", "Fira Mono"), "Fira Mono");
    assert.equal(safeFontName(null, "Fira Mono"), "Fira Mono");
    assert.equal(safeRgbComponent(170, 0), 170);
    assert.equal(safeRgbComponent("207", 0), 207);
    assert.equal(safeRgbComponent(256, 9), 9);
    assert.equal(safeRgbComponent(-1, 9), 9);
    assert.equal(safeRgbComponent(1.5, 9), 9);
    assert.equal(safeRgbComponent("nope", 9), 9);
});
