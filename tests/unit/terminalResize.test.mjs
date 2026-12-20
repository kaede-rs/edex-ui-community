import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTerminalResize } from "../../src/bridge/terminal.ts";

// Regression: Resize past 999 cols/rows used to be dropped by the
// bridge's 3-digit-only validation, leaving the PTY at a stale
// size on wide windows / small fonts.

test("parseTerminalResize accepts the legacy zero-padded 3-digit form", () => {
    assert.deepEqual(parseTerminalResize("080", "024"), ["080", "024"]);
    assert.deepEqual(parseTerminalResize("999", "999"), ["999", "999"]);
});

test("parseTerminalResize accepts 4-digit sizes past 999", () => {
    assert.deepEqual(parseTerminalResize("1000", "1000"), ["1000", "1000"]);
    assert.deepEqual(parseTerminalResize("1200", "050"), ["1000", "050"]);
});

test("parseTerminalResize clamps to 1-1000", () => {
    assert.deepEqual(parseTerminalResize("9999", "0000"), ["1000", "001"]);
    assert.deepEqual(parseTerminalResize("0", "1"), ["001", "001"]);
    assert.deepEqual(parseTerminalResize("5", "42"), ["005", "042"]);
});

test("parseTerminalResize rejects malformed input", () => {
    assert.equal(parseTerminalResize("10000", "024"), null);
    assert.equal(parseTerminalResize("80a", "024"), null);
    assert.equal(parseTerminalResize("-80", "024"), null);
    assert.equal(parseTerminalResize("", "024"), null);
    assert.equal(parseTerminalResize(80, "024"), null);
    assert.equal(parseTerminalResize("080", undefined), null);
    assert.equal(parseTerminalResize(null, null), null);
});
