// getTheme/getKeyboardLayout symlink guard: a link planted in
// themes/keyboards must not read protected config outside the
// dir; same-dir links and plain files keep working. matchIcons
// chunking keeps order/results.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { registerAssetsBridge } from "../../src/bridge/assets.ts";
import { dispatchInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { readJsonFile } from "../../src/lib/jsonFile.ts";
import { tmpDir, trySymlink } from "./fsHelpers.mjs";

function setup(t, matchIcon = (name) => (name.endsWith(".txt") ? "file-text" : undefined)) {
    const userData = tmpDir("edex-assets-guard-");
    t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
    const themesDir = path.join(userData, "themes");
    const kblayoutsDir = path.join(userData, "keyboards");
    fs.mkdirSync(themesDir);
    fs.mkdirSync(kblayoutsDir);
    fs.writeFileSync(path.join(themesDir, "tron.json"), JSON.stringify({ name: "tron" }));
    fs.writeFileSync(path.join(kblayoutsDir, "qwerty.json"), JSON.stringify({ name: "qwerty" }));
    const settingsFile = path.join(userData, "settings.json");
    fs.writeFileSync(settingsFile, JSON.stringify({ maxmindLicenseKey: "secret" }));
    const caps = new FsCapabilities({ protectedFiles: [settingsFile] });
    resetRPCRegistry();
    registerAssetsBridge({
        paths: { themesDir, kblayoutsDir, assetsDir: userData },
        mirrorReady: Promise.resolve(),
        requireName: (value) => value,
        readJsonFile,
        reject: (message) => {
            throw new Error(message);
        },
        loadFileIcons: () => ({}),
        matchIcon,
        fsCaps: caps,
    });
    const invoke = (method, args = []) => dispatchInvoke({ ns: "assets", method, args });
    return { userData, themesDir, kblayoutsDir, settingsFile, invoke };
}

test("plain theme/layout files read normally", async (t) => {
    const { invoke } = setup(t);
    assert.deepEqual(await invoke("getTheme", ["tron"]), { name: "tron" });
    assert.deepEqual(await invoke("getKeyboardLayout", ["qwerty"]), { name: "qwerty" });
});

test("symlink inside themes pointing at settings.json is refused", async (t) => {
    const { themesDir, settingsFile, invoke } = setup(t);
    if (!trySymlink(settingsFile, path.join(themesDir, "evil.json"))) return t.skip("symlink creation needs privilege");
    await assert.rejects(invoke("getTheme", ["evil"]), /outside its directory|not readable/);
});

test("symlink inside keyboards pointing outside is refused", async (t) => {
    const { userData, kblayoutsDir, invoke } = setup(t);
    const outside = path.join(userData, "outside.json");
    fs.writeFileSync(outside, JSON.stringify({ name: "outside" }));
    if (!trySymlink(outside, path.join(kblayoutsDir, "evil.json"))) return t.skip("symlink creation needs privilege");
    await assert.rejects(invoke("getKeyboardLayout", ["evil"]), /outside its directory|not readable/);
});

test("symlink to another file in the same dir still reads", async (t) => {
    const { themesDir, invoke } = setup(t);
    if (!trySymlink(path.join(themesDir, "tron.json"), path.join(themesDir, "alias.json")))
        return t.skip("symlink creation needs privilege");
    assert.deepEqual(await invoke("getTheme", ["alias"]), { name: "tron" });
});

test("matchIcons chunked: order and results preserved across slices", async (t) => {
    const { invoke } = setup(t);
    const names = Array.from({ length: 5000 }, (_, i) => (i % 2 ? `f${i}.txt` : `f${i}.bin`));
    const out = await invoke("matchIcons", [names]);
    assert.equal(out.length, 5000);
    assert.equal(out[0], undefined);
    assert.equal(out[1], "file-text");
    assert.equal(out[4999], "file-text");
    await assert.rejects(invoke("matchIcons", [[...names, 42]]), /at most 512/);
});

test("oversized theme is refused by the bounded handle read", async (t) => {
    const { themesDir, invoke } = setup(t);
    fs.writeFileSync(path.join(themesDir, "big.json"), JSON.stringify({ pad: "x".repeat(1024 * 1024) }));
    await assert.rejects(invoke("getTheme", ["big"]), /too large/);
});

test(
    "non-regular theme file (FIFO) is refused without hanging",
    { skip: process.platform === "win32" ? "win32: no mkfifo/FIFO" : false },
    async (t) => {
        const { themesDir, invoke } = setup(t);
        const fifo = path.join(themesDir, "fifo.json");
        execFileSync("mkfifo", [fifo]);
        await assert.rejects(invoke("getTheme", ["fifo"]), /not a regular file/);
    }
);

test("matchIcons yields on a time budget, not a name count", async (t) => {
    // 500 slow names stay under the old 1024-name chunk, so a
    // count-based slice never yielded; the 8ms budget must.
    const { invoke } = setup(t, (name) => {
        const end = performance.now() + 0.1;
        while (performance.now() < end) {
            // busy-wait: a matcher slow enough to cross the slice budget
        }
        return name.endsWith(".txt") ? "file-text" : undefined;
    });
    const names = Array.from({ length: 500 }, (_, i) => (i % 2 ? `slow${i}.txt` : `slow${i}.bin`));
    let timerFired = false;
    setImmediate(() => {
        timerFired = true;
    });
    const out = await invoke("matchIcons", [names]);
    assert.equal(timerFired, true, "main yielded mid-match");
    assert.equal(out.length, 500);
    assert.equal(out[0], undefined);
    assert.equal(out[499], "file-text");
});
