import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mirrorAssetsAsync, mirrorDecision } from "../../src/lib/assetMirror.ts";
import { tmpDir } from "./fsHelpers.mjs";

test("mirrorDecision: copy missing/bundle-updated, preserve user edits, skip identical", () => {
    assert.deepEqual(mirrorDecision("a", null, undefined), { action: "copy", recordHash: "a" });
    assert.deepEqual(mirrorDecision("b", "a", "a"), { action: "copy", recordHash: "b" });
    assert.deepEqual(mirrorDecision("b", "mine", "a"), { action: "preserve", recordHash: null });
    assert.deepEqual(mirrorDecision("b", "legacy", undefined), { action: "preserve", recordHash: "b" });
    assert.deepEqual(mirrorDecision("a", "a", "a"), { action: "skip", recordHash: null });
    assert.deepEqual(mirrorDecision("a", "a", undefined), { action: "skip", recordHash: "a" });
});

test("mirrorAssetsAsync matches sync semantics: fresh copy, user edit preserved, bundle update applied", async () => {
    const base = tmpDir("edex-mirror12b-");
    const src = path.join(base, "src");
    const dest = path.join(base, "dest");
    fs.mkdirSync(src);
    // dest does not exist yet: async mirror creates it.
    fs.writeFileSync(path.join(src, "tron.json"), '{"v":1}');
    await mirrorAssetsAsync(src, dest);
    assert.equal(fs.readFileSync(path.join(dest, "tron.json"), "utf-8"), '{"v":1}');
    fs.writeFileSync(path.join(dest, "tron.json"), '{"v":1,"mine":true}');
    fs.writeFileSync(path.join(src, "tron.json"), '{"v":2}');
    await mirrorAssetsAsync(src, dest);
    assert.equal(fs.readFileSync(path.join(dest, "tron.json"), "utf-8"), '{"v":1,"mine":true}');
    fs.writeFileSync(path.join(src, "blade.json"), '{"v":1}');
    await mirrorAssetsAsync(src, dest);
    fs.writeFileSync(path.join(src, "blade.json"), '{"v":2}');
    await mirrorAssetsAsync(src, dest);
    assert.equal(fs.readFileSync(path.join(dest, "blade.json"), "utf-8"), '{"v":2}');
    // Atomic manifest/copy writes leave no temp files behind.
    assert.deepEqual(fs.readdirSync(dest).sort(), [".edex-mirror-manifest", "blade.json", "tron.json"]);
    // Legacy dest with no manifest entry is preserved, not clobbered.
    const legacyDest = path.join(base, "legacy");
    fs.mkdirSync(legacyDest);
    fs.writeFileSync(path.join(legacyDest, "tron.json"), '{"legacy":true}');
    await mirrorAssetsAsync(src, legacyDest);
    assert.equal(fs.readFileSync(path.join(legacyDest, "tron.json"), "utf-8"), '{"legacy":true}');
});

import { SI_POLL_SCHEDULE, duePollEntries, diffPushValue } from "../../src/lib/siPollSchedule.ts";
import { safeParseSysinfoCall } from "../../src/lib/sysinfoSchema.ts";

function sysinfoArgs(type, args) {
    const result = safeParseSysinfoCall(type, args);
    return result.success ? result.output.args : result.issues[0].message;
}

test("si poll schedule: chart data 1s, slow panels lengthened, cpu bounded", () => {
    const byType = new Map(SI_POLL_SCHEDULE.map((e) => [e.type, e.intervalMs]));
    assert.equal(byType.get("currentLoad"), 1000);
    assert.equal(byType.get("networkStats"), 1000);
    assert.equal(byType.get("cpuCurrentSpeed"), 2000);
    assert.equal(byType.get("mem"), 2000);
    assert.equal(byType.get("battery"), 15000);
    assert.equal(byType.get("cpu"), 3600000);
    assert.equal(byType.get("system"), 3600000);
    assert.equal(byType.get("chassis"), 3600000);
    assert.equal(byType.get("cpuTemperature"), 10000);
    // Effective executions/s: schedule rate minus main-cache hits (networkInterfaces 30s TTL, static types).
    // Old panel-driven rate was ~4.5 exec/s + ~6 invokes/s; the invoke collapse is the big win.
    const cacheHitTypes = new Set(["networkInterfaces", "system", "chassis", "cpu"]);
    const execPerSec = SI_POLL_SCHEDULE.filter((e) => !cacheHitTypes.has(e.type)).reduce(
        (sum, e) => sum + 1000 / e.intervalMs,
        0
    );
    assert.ok(execPerSec < 4.2, `schedule implies ${execPerSec} exec/s`);
});

test("duePollEntries: never-run is due, interval gates, iface gates networkStats", () => {
    const last = new Map([
        ["currentLoad", 1000],
        ["mem", 1000],
    ]);
    const due = duePollEntries(SI_POLL_SCHEDULE, last, 2500, false).map((e) => e.type);
    assert.ok(due.includes("currentLoad")); // 1500ms >= 1000
    assert.ok(!due.includes("mem")); // 1500ms < 2000
    assert.ok(!due.includes("networkStats")); // no iface yet
    assert.ok(due.includes("battery")); // never run
    const dueWithIface = duePollEntries(SI_POLL_SCHEDULE, last, 2500, true).map((e) => e.type);
    assert.ok(dueWithIface.includes("networkStats"));
});

test("diffPushValue: unchanged static data does not push", () => {
    const first = diffPushValue(undefined, { percent: 80 });
    assert.equal(first.changed, true);
    assert.equal(diffPushValue(first.value, { percent: 80 }).changed, false);
    assert.equal(diffPushValue(first.value, { percent: 79 }).changed, true);
    // Structural, not JSON: key order and nesting.
    assert.equal(diffPushValue({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }).changed, false);
    assert.equal(diffPushValue({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] }).changed, true);
    assert.equal(diffPushValue([1, 2], [1, 2, 3]).changed, true);
});

test("sysinfo policy allows processesAggTop view, still rejects unknown", () => {
    assert.deepEqual(sysinfoArgs("processesAggTop", []), []);
    assert.match(sysinfoArgs("processesAggTop", ["x"]), /takes no arguments/);
    assert.match(sysinfoArgs("nope", []), /not allowed/);
});

import { planRowDiff } from "../../src/lib/fsRowDiff.ts";

test("planRowDiff: reuse unchanged, create new, changed on signature, remove vanished", async () => {
    const prev = new Map([
        ["open-file:/a.txt", "sig-a"],
        ["open-file:/b.txt", "sig-b"],
        ["cd-dir:/gone", "sig-g"],
    ]);
    const plan = await planRowDiff(prev, [
        { key: "open-file:/a.txt", html: "sig-a" },
        { key: "open-file:/b.txt", html: "sig-b2" },
        { key: "open-file:/c.txt", html: "sig-c" },
    ]);
    assert.ok(plan.nextKeys.has("open-file:/a.txt"), "nextKeys carries every next key for the caller prune");
    assert.equal(plan.nextKeys.size, 3);
    assert.deepEqual(plan.changed, ["open-file:/b.txt"]);
    assert.deepEqual(plan.create, ["open-file:/c.txt"]);
    assert.deepEqual(plan.remove, ["cd-dir:/gone"]);
    const identical = await planRowDiff(
        prev,
        [...prev].map(([key, html]) => ({ key, html }))
    );
    assert.deepEqual(identical.create, []);
    assert.deepEqual(identical.changed, []);
    assert.deepEqual(identical.remove, []);
});

test("planRowDiff: sliced plan yields and aborts null when superseded", async () => {
    const prev = new Map(Array.from({ length: 5000 }, (_, i) => [`k${i}`, "sig"]));
    const next = Array.from({ length: 5000 }, (_, i) => ({ key: `k${i}`, html: "sig" }));
    let yields = 0;
    const plan = await planRowDiff(prev, next, async () => {
        yields++;
        return false;
    });
    assert.ok(yields >= 4, `plan checked the slice budget (${yields} times)`);
    assert.deepEqual(plan.create, []);
    assert.deepEqual(plan.remove, []);
    // Superseded at the first slice check: no partial plan leaks
    // to the caller, which re-plans against untouched signatures.
    assert.equal(await planRowDiff(prev, next, async () => true), null);
});
