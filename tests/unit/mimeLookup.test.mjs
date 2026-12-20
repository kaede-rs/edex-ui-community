// mimeLookup/mimeCharset parity vs mime-types 3.0.2 over every mime-db extension/type, plus the shapes the
// bridge passes (".ext", bare last segment) and Bun-only extensions mime-types rejects.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mimeLookup, mimeCharset } from "../../src/lib/mimeLookup.ts";

const require = createRequire(import.meta.url);
const mimeTypes = require("../../node_modules/mime-types/index.js");
const db = require("../../node_modules/mime-db/db.json");

test("mimeLookup matches mime-types for every mime-db extension", () => {
    const exts = new Set();
    for (const info of Object.values(db)) {
        for (const ext of info.extensions || []) exts.add(ext);
    }
    assert.ok(exts.size > 1000);
    for (const ext of exts) {
        assert.equal(mimeLookup(ext), mimeTypes.lookup(ext) || false, `lookup(${ext})`);
        assert.equal(mimeLookup(`.${ext}`), mimeTypes.lookup(`.${ext}`) || false, `lookup(.${ext})`);
        assert.equal(
            mimeLookup(ext.toUpperCase()),
            mimeTypes.lookup(ext.toUpperCase()) || false,
            `lookup(${ext.toUpperCase()})`
        );
    }
});

test("mimeLookup matches mime-types on bridge-shaped and edge inputs", () => {
    const inputs = [
        "ts",
        ".ts",
        "file.ts",
        "archive.tar.gz",
        "README",
        "",
        "unknownext123",
        // Bun knows these, mime-types does not: must stay false.
        "cts",
        "tsx",
        "es",
        "mtsx",
        "sfnt",
        "hsj2",
        // Media gate shapes.
        "png",
        "mp4",
        "aac",
        "wav",
        "jpm",
        "bin",
    ];
    for (const input of inputs) {
        assert.equal(mimeLookup(input), mimeTypes.lookup(input) || false, `lookup(${JSON.stringify(input)})`);
    }
    // The .ts editor/media semantics are pinned explicitly:
    // mime-db says video/mp2t (no charset, media-gate passes),
    // Bun alone would say text/javascript.
    assert.equal(mimeLookup("ts"), "video/mp2t");
    assert.equal(mimeCharset(mimeLookup("ts")), false);
});

test("mimeCharset matches mime-types for every mime-db type", () => {
    for (const type of Object.keys(db)) {
        assert.equal(mimeCharset(type), mimeTypes.charset(type) || false, `charset(${type})`);
    }
    for (const type of ["text/plain; charset=utf-8", "TEXT/HTML", "application/json", "image/png", "", "bogus"]) {
        assert.equal(mimeCharset(type), mimeTypes.charset(type) || false, `charset(${JSON.stringify(type)})`);
    }
});
