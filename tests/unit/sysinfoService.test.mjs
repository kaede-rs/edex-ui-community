import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { SysinfoService } from "../../src/main/sysinfo.ts";
import { SI_POLL_SCHEDULE, duePollEntries, diffPushValue } from "../../src/lib/siPollSchedule.ts";
import { waitFor, assertStays } from "./waitFor.mjs";

// SysinfoService: cache/dedupe, processes views, poller diff-push, schema boundary. Worker dispatch is
// replaced via the execute seam; one smoke test uses the real worker + systeminformation if installed.

function fakeService(execute, pushes = []) {
    return new SysinfoService((channel, payload) => pushes.push({ channel, payload }), { execute });
}

test("call validates against the schema with legacy messages", async () => {
    const svc = fakeService(async () => ({}));
    await assert.rejects(svc.call("nope"), /sysinfo method not allowed: nope/);
    await assert.rejects(svc.call(42), /sysinfo method must be a string/);
    await assert.rejects(svc.call("mem", "x"), /sysinfo\.mem takes no arguments/);
    await assert.rejects(svc.call("networkStats", "bad iface!"), /interface name/);
    svc.dispose();
});

test("in-flight dedupe and TTL cache share one execution", async () => {
    let executions = 0;
    const svc = fakeService(async (type) => {
        executions++;
        await new Promise((r) => setTimeout(r, 20));
        return { type, executions };
    });
    const [a, b] = await Promise.all([svc.call("mem"), svc.call("mem")]);
    assert.equal(executions, 1);
    assert.deepEqual(a, b);
    // Within mem's 1400ms TTL: cache hit, no new execution.
    const c = await svc.call("mem");
    assert.equal(executions, 1);
    assert.deepEqual(c, a);
    svc.dispose();
});

test("processes views derive from one processes() execution, top-25 trimmed", async () => {
    let executions = 0;
    const list = Array.from({ length: 40 }, (_, i) => ({
        pid: i + 1,
        name: i % 2 ? "dup" : `proc${i}`,
        cpu: i,
        mem: i / 10,
    }));
    const svc = fakeService(async (type) => {
        executions++;
        assert.equal(type, "processes");
        return { all: 40, running: 1, list };
    });
    const [top, agg, count] = await Promise.all([
        svc.call("processesTop"),
        svc.call("processesAggTop"),
        svc.call("processesCount"),
    ]);
    assert.equal(executions, 1);
    assert.equal(top.list.length, 25);
    assert.equal(top.list[0].cpu, 39);
    assert.deepEqual(count, { all: 40 });
    // Same-name rows merged: 20 "dup" rows become one.
    const dup = agg.list.find((row) => row.name === "dup");
    assert.ok(dup);
    assert.equal(
        dup.cpu,
        list.filter((r) => r.name === "dup").reduce((sum, r) => sum + r.cpu, 0)
    );
    svc.dispose();
});

test("poller pushes changed values once, diff-gated, exact payload shape", async () => {
    const pushes = [];
    let load = 1;
    let loadExecutions = 0;
    const svc = fakeService(async (type) => {
        if (type === "currentLoad") {
            loadExecutions++;
            return { currentLoad: load };
        }
        if (type === "processes") return { all: 0, list: [] };
        if (type === "networkStats") return [{ iface: "eth0" }];
        return {};
    }, pushes);
    svc.subscribe();
    svc.setActive(true);
    svc.setIface("eth0");
    await waitFor(() => {
        const keys = pushes.flatMap((push) => Object.keys(push.payload));
        return keys.includes("currentLoad") && keys.includes("networkStats:eth0") && keys.includes("processesCount");
    }, "first poll pushes");
    assert.ok(pushes.length >= 1);
    for (const { channel } of pushes) assert.equal(channel, "edex:sysinfo:update");
    const first = Object.assign({}, ...pushes.map((p) => p.payload));
    assert.deepEqual(first.currentLoad, { value: { currentLoad: 1 }, intervalMs: 1000 });
    assert.deepEqual(first["networkStats:eth0"], { value: [{ iface: "eth0" }], intervalMs: 1000 });
    assert.deepEqual(first.processesCount, { value: { all: 0 }, intervalMs: 2000 });

    // Unchanged values are not re-pushed (heartbeat is 30s away):
    // wait for the next 1s tick to actually run, then confirm no
    // currentLoad push followed it.
    const before = pushes.length;
    const executionsBefore = loadExecutions;
    await waitFor(() => loadExecutions > executionsBefore, "next currentLoad tick ran", 5000);
    await assertStays(
        () => !pushes.slice(before).some((push) => "currentLoad" in push.payload),
        "unchanged currentLoad not re-pushed",
        200
    );
    const repushed = pushes.slice(before).flatMap((p) => Object.keys(p.payload));
    assert.ok(!repushed.includes("currentLoad"), `unchanged currentLoad re-pushed: ${repushed}`);

    // A changed value pushes again on its interval.
    load = 2;
    await waitFor(
        () => pushes.slice(before).some((push) => push.payload.currentLoad?.value.currentLoad === 2),
        "changed currentLoad pushed",
        5000
    );
    const later = Object.assign({}, ...pushes.slice(before).map((p) => p.payload));
    assert.deepEqual(later.currentLoad, { value: { currentLoad: 2 }, intervalMs: 1000 });
    svc.dispose();
});

test("poller timer wakes at next due entry, not on a 250ms interval", async () => {
    const loadRunsAt = [];
    const svc = fakeService(async (type) => {
        if (type === "currentLoad") loadRunsAt.push(Date.now());
        if (type === "processes") return { all: 0, list: [] };
        return {};
    });
    svc.subscribe();
    svc.setActive(true);
    await waitFor(() => loadRunsAt.length >= 1 && svc.poller.timer, "first tick done, poll timer scheduled");
    // Cadence is the 1s wall-second grid, not a 250ms interval:
    // the gap between grid-aligned runs is ~1s (a 250ms poll
    // would show ~250ms gaps; no re-arm would time out here).
    await waitFor(() => loadRunsAt.length >= 3, "currentLoad keeps polling", 5000);
    const gap = loadRunsAt[2] - loadRunsAt[1];
    assert.ok(gap >= 600 && gap <= 1600, `currentLoad grid gap ${gap}ms`);
    svc.setActive(false);
    assert.equal(svc.poller.timer, null);
    svc.dispose();
});

test("poller timer has a minimum delay when entries are overdue", async () => {
    let loadExecutions = 0;
    const svc = fakeService(async (type) => {
        if (type === "currentLoad") loadExecutions++;
        if (type === "processes") return { all: 0, list: [] };
        return {};
    });
    svc.subscribe();
    svc.setActive(true);
    await waitFor(
        () => loadExecutions >= 1 && !svc.poller.ticking && svc.poller.timer,
        "first tick done, poll timer scheduled"
    );
    // Simulate an overrun tick: every entry long overdue, so the
    // computed delay is negative and only the 100ms floor keeps
    // the next tick from chaining immediately.
    for (const entry of SI_POLL_SCHEDULE) svc.poller.lastRunAt.set(entry.type, Date.now() - 60000);
    svc.schedulePollTimer();
    assert.ok(svc.poller.timer, "poll timer scheduled");
    // lastRunAt is the tick marker (executions may cache-hit).
    const before = svc.poller.lastRunAt.get("currentLoad");
    await assertStays(() => svc.poller.lastRunAt.get("currentLoad") === before, "overdue tick delayed by floor", 50);
    await waitFor(() => svc.poller.lastRunAt.get("currentLoad") !== before, "overdue tick eventually runs", 5000);
    svc.setActive(false);
    svc.dispose();
});

test("schedule/diff helpers: iface gating and structural diff", () => {
    const lastRunAt = new Map();
    const noIface = duePollEntries(SI_POLL_SCHEDULE, lastRunAt, Date.now(), false);
    assert.ok(!noIface.some((e) => e.type === "networkStats"));
    const withIface = duePollEntries(SI_POLL_SCHEDULE, lastRunAt, Date.now(), true);
    assert.ok(withIface.some((e) => e.type === "networkStats"));
    assert.equal(diffPushValue({ a: [1, 2] }, { a: [1, 2] }).changed, false);
    assert.equal(diffPushValue({ a: 1 }, { a: 2 }).changed, true);
    assert.equal(diffPushValue(undefined, { a: 1 }).changed, true);
});

test("real worker smoke: call('cpu') via Bun Worker", async (t) => {
    try {
        // Resolve as src/main/sysinfo.ts would (src/node_modules or
        // root node_modules, wherever the bundle puts the dep).
        Bun.resolveSync("systeminformation", fileURLToPath(new URL("../../src/main/", import.meta.url)));
    } catch {
        t.skip("systeminformation not installed");
        return;
    }
    const svc = new SysinfoService(() => {});
    try {
        const cpu = await Promise.race([
            svc.call("cpu"),
            new Promise((_, reject) => setTimeout(() => reject(new Error("smoke timeout")), 10000)),
        ]);
        assert.equal(typeof cpu.brand, "string");
        assert.ok(cpu.cores >= 1);
        const mem = await svc.call("mem");
        assert.ok(mem.total > 0);
    } finally {
        svc.dispose();
    }
});
