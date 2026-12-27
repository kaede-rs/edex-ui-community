import { test } from "node:test";
import assert from "node:assert/strict";
import { formatNetworkBytes, formatDiskSize } from "../../src/lib/formatBytes.ts";

// formatNetworkBytes ports pretty-bytes (default options); pin output against the real package over a sweep.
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

test("formatNetworkBytes matches pretty-bytes 7.2.0 (default options) for a value sweep", () => {
    for (const value of VALUES) {
        assert.equal(formatNetworkBytes(value), prettyBytes(value), `value ${value}`);
    }
});

test("formatNetworkBytes throws TypeError for non-finite input", () => {
    assert.throws(() => formatNetworkBytes(NaN), TypeError);
    assert.throws(() => formatNetworkBytes(Infinity), TypeError);
    assert.throws(() => formatNetworkBytes("1024"), TypeError);
});

test("formatDiskSize keeps the filesystem panel display identical", () => {
    // Expected values are the old inline _formatBytes outputs
    // (1024-based, KB labels) — dedupe must not change the display.
    assert.equal(formatDiskSize(0), "0 Bytes");
    assert.equal(formatDiskSize(512), "512 Bytes");
    assert.equal(formatDiskSize(1024), "1 KB");
    assert.equal(formatDiskSize(1536), "1.5 KB");
    assert.equal(formatDiskSize(1048576), "1 MB");
    assert.equal(formatDiskSize(1234567), "1.18 MB");
});
