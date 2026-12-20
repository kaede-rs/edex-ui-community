import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DIACRITIC_TABLES } = require("../../src/renderer/components/keyboardState.ts");

// Parity fixture from the original switch implementations over every BMP code point: table conversion must
// reproduce it exactly (mapped chars map, else identity incl. multi-char/non-string), mirroring compose().
const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/diacritics.json", import.meta.url), "utf8"));

function compose(method, char) {
    const table = DIACRITIC_TABLES[method];
    assert.ok(table instanceof Map, `DIACRITIC_TABLES.${method} exists`);
    return table.has(char) ? table.get(char) : char;
}

for (const [method, mapping] of Object.entries(fixture)) {
    test(`keyboard ${method}: exhaustive BMP parity with captured mapping`, () => {
        for (let cp = 0; cp <= 0xffff; cp++) {
            const ch = String.fromCharCode(cp);
            const expected = Object.hasOwn(mapping, ch) ? mapping[ch] : ch;
            assert.equal(compose(method, ch), expected, `${method}(${JSON.stringify(ch)})`);
        }
        for (const input of ["", "ab", "aa", "ESCAPED", undefined, null, 0, 1]) {
            assert.equal(compose(method, input), input, `${method}(${String(input)}) identity`);
        }
    });
}
