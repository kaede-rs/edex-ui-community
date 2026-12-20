// Plain file-icons parse: the lazy per-icon index measured no faster than JSON.parse
// and pinned the raw text, so parseFileIcons is a whole-document parse. Parity is
// pinned against JSON.parse for every icon, in both shipped shapes (pretty, minified).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseFileIcons } from "../../src/lib/fileIcons.ts";
import { minifyJson } from "../../tools/build-view.ts";

const raw = fs.readFileSync(new URL("../../src/assets/icons/file-icons.json", import.meta.url), "utf8");

for (const [shape, source] of [
    ["pretty", raw],
    ["minified", minifyJson(raw)],
]) {
    test(`parseFileIcons (${shape}) matches whole-document parse for every icon`, () => {
        const icons = parseFileIcons(source);
        const full = JSON.parse(source);
        assert.deepEqual(Object.keys(icons), Object.keys(full));
        for (const name of Object.keys(full)) {
            assert.ok(Object.hasOwn(icons, name), name);
            assert.deepEqual(icons[name], full[name], name);
        }
        assert.equal(icons["no-such-icon"], undefined);
        assert.equal(Object.hasOwn(icons, "no-such-icon"), false);
    });
}

test("parseFileIcons keeps JSON.parse semantics on odd shapes", () => {
    assert.deepEqual(parseFileIcons('{"a":{"x":1}}'), { a: { x: 1 } });
    // Duplicate keys: JSON.parse last-wins.
    assert.deepEqual(parseFileIcons('{\n    "a": {"width": 1},\n    "a": {"width": 2}\n}'), { a: { width: 2 } });
});

test("parseFileIcons returns the plain object graph (stable identity, no eviction)", () => {
    const icons = parseFileIcons(raw);
    const keys = Object.keys(icons);
    assert.ok(keys.length > 512, "fixture has more icons than twice the renderer cap");
    const first = icons[keys[0]];
    // Reading well past the renderer's 256-entry cache cap must
    // not evict main-side: the whole graph is the representation.
    for (const name of keys.slice(1, 600)) void icons[name];
    assert.equal(icons[keys[0]], first, "identity stable past 256 reads");
    assert.equal(icons[Symbol.iterator], undefined);
    assert.equal(icons.then, undefined);
});

test("parseFileIcons rejects malformed JSON instead of returning a partial view", () => {
    assert.throws(() => parseFileIcons('{"a":'), SyntaxError);
    assert.throws(() => parseFileIcons(""), SyntaxError);
});
