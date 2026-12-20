import { test } from "node:test";
import assert from "node:assert/strict";
import formatBytes from "../../src/lib/formatBytes.ts";

// formatBytes ports pretty-bytes (default options); pin output against the real package over a sweep.
// pretty-bytes 7 is ESM-only, so the reference loads by dynamic import, not require().
const { default: prettyBytes } = await import("../../node_modules/pretty-bytes/index.js");

const VALUES = [
    0,
    0.5,
    0.999,
    1,
    9,
    10,
    999,
    1000,
    1023,
    1024,
    1500,
    12345,
    999499,
    999500,
    999900,
    1000000,
    1234567,
    10 ** 9,
    10 ** 12,
    10 ** 15,
    10 ** 18,
    10 ** 21,
    10 ** 24,
    -1,
    -1500,
    -1234567,
];

test("formatBytes matches pretty-bytes 7.2.0 (default options) for a value sweep", () => {
    for (const value of VALUES) {
        assert.equal(formatBytes(value), prettyBytes(value), `value ${value}`);
    }
});

test("formatBytes throws TypeError for non-finite input", () => {
    assert.throws(() => formatBytes(NaN), TypeError);
    assert.throws(() => formatBytes(Infinity), TypeError);
    assert.throws(() => formatBytes("1024"), TypeError);
});

test("formatBytes.legacy keeps the filesystem panel display identical", () => {
    // Expected values are the old inline _formatBytes outputs
    // (1024-based, KB labels) — dedupe must not change the display.
    assert.equal(formatBytes.legacy(0), "0 Bytes");
    assert.equal(formatBytes.legacy(512), "512 Bytes");
    assert.equal(formatBytes.legacy(1024), "1 KB");
    assert.equal(formatBytes.legacy(1536), "1.5 KB");
    assert.equal(formatBytes.legacy(1048576), "1 MB");
    assert.equal(formatBytes.legacy(1234567), "1.18 MB");
});
