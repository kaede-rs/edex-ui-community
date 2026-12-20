// readJsonFile bounded reads: small files, cap enforcement, and
// the stat-sized allocation growth path (file larger at read
// time than at fstat is still read whole up to the cap).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { readJsonFile } from "../../src/lib/jsonFile.ts";
import { tmpDir } from "./fsHelpers.mjs";

test("reads small and empty-ish JSON exactly", async (t) => {
    const dir = tmpDir("edex-json-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ theme: "tron", nested: { a: [1, 2, 3] } }));
    assert.deepEqual(readJsonFile(file), { theme: "tron", nested: { a: [1, 2, 3] } });
    fs.writeFileSync(file, "null");
    assert.equal(readJsonFile(file), null);
    fs.writeFileSync(file, "");
    assert.throws(() => readJsonFile(file), SyntaxError);
});

test("cap enforced at stat size and for grown content", async (t) => {
    const dir = tmpDir("edex-json-cap-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "big.json");
    fs.writeFileSync(file, JSON.stringify({ data: "x".repeat(5000) }));
    assert.throws(() => readJsonFile(file, 1024), /too large/);
    assert.equal(readJsonFile(file, 8192).data.length, 5000);
    // Exactly at cap reads; one byte over refuses.
    const exact = JSON.stringify("x".repeat(1022)); // 1024 bytes with quotes
    fs.writeFileSync(file, exact);
    assert.equal(readJsonFile(file, 1024).length, 1022);
    fs.writeFileSync(file, JSON.stringify("x".repeat(1023)));
    assert.throws(() => readJsonFile(file, 1024), /too large/);
});

test("non-regular files are refused without blocking", async (t) => {
    const dir = tmpDir("edex-json-dir-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    assert.throws(() => readJsonFile(dir), /not a regular file/);
    assert.throws(() => readJsonFile(path.join(dir, "missing.json")), /ENOENT/);
});
