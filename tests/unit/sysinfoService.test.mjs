import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { SysinfoService } from "../../src/main/sysinfo.ts";
import { SI_POLL_SCHEDULE, duePollEntries, diffPushValue } from "../../src/lib/siPollSchedule.ts";
import { installFakeTimers } from "./fakeTimers.mjs";
import { DEFAULT_WAIT_TIMEOUT_MS } from "./waitFor.mjs";

// SysinfoService: cache/dedupe, processes views, poller diff-push, schema boundary. Worker dispatch is
// replaced via the execute seam; one smoke test uses the real worker + systeminformation if installed.

// Poller tests run on a manual clock: the 1s grid, diff gate
// and 100ms floor are asserted by advancing time, not waiting
// it out (these were ~3.5s of wall clock and load-sensitive).
const GRID_START = 1_700_000_000_000;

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
        assert.equal(type, "processesViews");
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
    const timers = installFakeTimers(GRID_START);
    const pushes = [];
    let load = 1;
    let loadExecutions = 0;
    const svc = fakeService(async (type) => {
        if (type === "currentLoad") {
            loadExecutions++;
            return { currentLoad: load, cpus: [{ load }] };
        }
        if (type === "processesViews") return { all: 0, list: [] };
        if (type === "networkStats") return [{ iface: "eth0", tx_sec: 1, rx_sec: 2, tx_bytes: 3, rx_bytes: 4 }];
        return {};
    }, pushes);
    try {
        svc.subscribe();
        svc.setActive(true);
        svc.setIface("eth0");
        // subscribe+setActive double-tick clears lastRunAt
        // mid-tick; the 100ms floor tick settles every entry.
        await timers.advance(100);
        const keys = pushes.flatMap((push) => Object.keys(push.payload));
        assert.ok(
            keys.includes("currentLoad") && keys.includes("networkStats:eth0") && keys.includes("processesCount"),
            `first poll pushes: ${keys}`
        );
        for (const { channel } of pushes) assert.equal(channel, "edex:sysinfo:update");
        const first = Object.assign({}, ...pushes.map((p) => p.payload));
        assert.deepEqual(first.currentLoad, { value: { cpus: [{ load: 1 }] }, intervalMs: 1000 });
        assert.deepEqual(first["networkStats:eth0"], {
            value: [{ tx_sec: 1, rx_sec: 2, tx_bytes: 3, rx_bytes: 4 }],
            intervalMs: 1000,
        });
        assert.deepEqual(first.processesCount, { value: { all: 0 }, intervalMs: 2000 });

        // Next 1s tick runs but unchanged values are not
        // re-pushed (heartbeat is 30s away).
        const before = pushes.length;
        const executionsBefore = loadExecutions;
        await timers.advance(900);
        assert.ok(loadExecutions > executionsBefore, "next currentLoad tick ran");
        const repushed = pushes.slice(before).flatMap((p) => Object.keys(p.payload));
        assert.ok(!repushed.includes("currentLoad"), `unchanged currentLoad re-pushed: ${repushed}`);

        // A changed value pushes again on its interval.
        load = 2;
        await timers.advance(1000);
        const later = Object.assign({}, ...pushes.slice(before).map((p) => p.payload));
        assert.deepEqual(later.currentLoad, { value: { cpus: [{ load: 2 }] }, intervalMs: 1000 });
    } finally {
        svc.dispose();
        timers.restore();
    }
});

test("poller timer wakes at next due entry, not on a 250ms interval", async () => {
    const timers = installFakeTimers(GRID_START);
    const loadRunsAt = [];
    const svc = fakeService(async (type) => {
        if (type === "currentLoad") loadRunsAt.push(Date.now());
        if (type === "processesViews") return { all: 0, list: [] };
        return {};
    });
    try {
        svc.subscribe();
        svc.setActive(true);
        // subscribe+setActive double-tick clears lastRunAt
        // mid-tick; the 100ms floor tick settles every entry.
        await timers.advance(100);
        assert.ok(loadRunsAt.length >= 1, "first tick ran immediately");
        assert.ok(svc.poller.timer, "poll timer scheduled");
        // Next wake is the 1s grid point, not a 250ms interval:
        // nothing runs before it, the tick lands exactly on it.
        // (pendingDelays also holds the 5s retire interval.)
        assert.equal(Math.min(...timers.pendingDelays()), 900, "timer armed for next due entry");
        const runsBefore = loadRunsAt.length;
        await timers.advance(899);
        assert.equal(loadRunsAt.length, runsBefore, "no early wake");
        await timers.advance(1);
        assert.equal(loadRunsAt.length, runsBefore + 1, "currentLoad keeps polling");
        assert.equal(loadRunsAt.at(-1), GRID_START + 1000, "tick lands on the wall-second grid");
        svc.setActive(false);
        assert.equal(svc.poller.timer, null);
    } finally {
        svc.dispose();
        timers.restore();
    }
});

test("poller timer has a minimum delay when entries are overdue", async () => {
    const timers = installFakeTimers(GRID_START);
    let loadExecutions = 0;
    const svc = fakeService(async (type) => {
        if (type === "currentLoad") loadExecutions++;
        if (type === "processesViews") return { all: 0, list: [] };
        return {};
    });
    try {
        svc.subscribe();
        svc.setActive(true);
        await timers.advance(100);
        assert.ok(loadExecutions >= 1 && !svc.poller.ticking && svc.poller.timer, "first tick done, timer scheduled");
        // Simulate an overrun tick: every entry long overdue, so
        // the computed delay is negative and only the 100ms floor
        // keeps the next tick from chaining immediately.
        for (const entry of SI_POLL_SCHEDULE) svc.poller.lastRunAt.set(entry.type, Date.now() - 60000);
        svc.schedulePollTimer();
        assert.ok(svc.poller.timer, "poll timer scheduled");
        assert.equal(Math.min(...timers.pendingDelays()), 100, "overdue tick delayed by the floor");
        const before = svc.poller.lastRunAt.get("currentLoad");
        await timers.advance(99);
        assert.equal(svc.poller.lastRunAt.get("currentLoad"), before, "floor not yet elapsed");
        await timers.advance(1);
        assert.notEqual(svc.poller.lastRunAt.get("currentLoad"), before, "overdue tick runs at the floor");
        svc.setActive(false);
    } finally {
        svc.dispose();
        timers.restore();
    }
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

test("real worker smoke: call('cpu') via Bun Worker", { timeout: 30000 }, async (t) => {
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
            new Promise((_, reject) => setTimeout(() => reject(new Error("smoke timeout")), DEFAULT_WAIT_TIMEOUT_MS)),
        ]);
        assert.equal(typeof cpu.brand, "string");
        assert.ok(cpu.cores >= 1);
        const mem = await svc.call("mem");
        assert.ok(mem.total > 0);
    } finally {
        svc.dispose();
    }
});
