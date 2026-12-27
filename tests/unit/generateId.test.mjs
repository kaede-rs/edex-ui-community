import { test } from "node:test";
import assert from "node:assert/strict";
import { generateId } from "../../src/lib/generateId.ts";

// Pins the ID format: 32 lowercase hex chars from WebCrypto
// getRandomValues. Do not "fix" it to randomUUID silently —
// the hex format is the contract.

test("generateId returns a 32-char lowercase hex string", () => {
    assert.match(generateId(), /^[0-9a-f]{32}$/);
});

test("generateId returns 1000 unique ids", () => {
    const ids = new Set(Array.from({ length: 1000 }, () => generateId()));
    assert.equal(ids.size, 1000);
});

test("generateId output is safe as a DOM id suffix (Modal element ids)", () => {
    assert.match("modal_" + generateId(), /^modal_[0-9a-f]{32}$/);
});
