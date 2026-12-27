// File-icons warm-up: scheduled after window creation so the matcher require +
// index cost lands while main is idle, not on the first listing. A warm-up
// failure must leave the loader unset so first listing retries (fallback).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createFileIconsLoader } from "../../src/lib/fileIconsLoader.ts";
import { waitFor } from "./waitFor.mjs";
import { clampLongTimers } from "./fakeTimers.mjs";
import { tmpDir } from "./fsHelpers.mjs";

function makeAssetsDir(t) {
    const dir = tmpDir("edex-icons-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "misc"));
    fs.mkdirSync(path.join(dir, "icons"));
    fs.writeFileSync(
        path.join(dir, "misc", "file-icons-match.js"),
        "module.exports = (name) => (name.endsWith('.txt') ? 'file-text' : undefined);\n"
    );
    fs.writeFileSync(
        path.join(dir, "icons", "file-icons.json"),
        JSON.stringify({ "file-text": { width: 10, height: 10, svg: "<path/>" } })
    );
    return dir;
}

test("warmUp loads matcher + icons off the first listing", async (t) => {
    const loader = createFileIconsLoader(makeAssetsDir(t));
    assert.equal(loader.matchIcon, null, "nothing loaded before warm-up");
    const errors = [];
    // The 1500ms first-paint delay is asserted as scheduled,
    // not waited out.
    const timers = clampLongTimers(1500);
    try {
        loader.warmUp((err) => errors.push(err));
        await waitFor(() => loader.matchIcon !== null);
    } finally {
        timers.restore();
    }
    assert.deepEqual(timers.clamped, [1500], "warm-up waits out first paint");
    assert.deepEqual(errors, []);
    assert.equal(loader.matchIcon("a.txt"), "file-text");
    assert.ok(loader.loadFileIcons()["file-text"], "icons indexed by warm-up");
});

test("warmUp failure reports and first load retries (fallback)", async (t) => {
    const dir = makeAssetsDir(t);
    const iconsFile = path.join(dir, "icons", "file-icons.json");
    const saved = fs.readFileSync(iconsFile, "utf8");
    fs.rmSync(iconsFile);
    const loader = createFileIconsLoader(dir);
    const errors = [];
    const timers = clampLongTimers(1500);
    try {
        loader.warmUp((err) => errors.push(err));
        await waitFor(() => errors.length === 1);
    } finally {
        timers.restore();
    }
    assert.deepEqual(timers.clamped, [1500], "warm-up waits out first paint");
    // Assets restored (e.g. mirror finished): the listing-time load must retry
    // from scratch instead of serving a latched failure.
    fs.writeFileSync(iconsFile, saved);
    assert.ok(loader.loadFileIcons()["file-text"], "retry after warm-up failure loads");
    assert.equal(loader.matchIcon("a.txt"), "file-text");
});
