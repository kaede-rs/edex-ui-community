import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { writeFileAtomicSync, writeFileAtomic, copyFileAtomic } from "../../src/lib/atomicWrite.ts";
import { reserveExtraTerminalSlot, releaseExtraTerminalSlot } from "../../src/lib/terminalSlots.ts";
import { isPortFree, findFreePort, isBindConflict, attemptPorts } from "../../src/lib/portProbe.ts";
import { createWorkerBackoff } from "../../src/lib/workerBackoff.ts";
import { terminalFitCorrection } from "../../src/lib/terminalFit.ts";
import { tmpDir } from "./fsHelpers.mjs";

test("extra terminal slots: failed spawn returns its slot, live terminal never clobbered", () => {
    const extraTtys = { 3002: null, 3003: null, 3004: null, 3005: null };
    // Four synchronous spawn failures must not exhaust the pool.
    for (let i = 0; i < 4; i++) {
        const port = reserveExtraTerminalSlot(extraTtys);
        assert.equal(port, 3002);
        assert.equal(releaseExtraTerminalSlot(extraTtys, port), true);
        assert.equal(extraTtys[port], null);
    }
    // Busy-port exclusion skips to the next slot.
    assert.equal(reserveExtraTerminalSlot(extraTtys, new Set([3002])), 3003);
    // A live terminal (has close()) is not released by a failure path.
    extraTtys[3004] = { close() {} };
    assert.equal(releaseExtraTerminalSlot(extraTtys, 3004), false);
    assert.equal(typeof extraTtys[3004].close, "function");
    // Full pool reserves nothing.
    extraTtys[3002] = {};
    extraTtys[3005] = {};
    assert.equal(reserveExtraTerminalSlot(extraTtys), null);
});

test("worker backoff: exponential delay, cap, fallback, intentional/idle exits ignored", () => {
    const policy = createWorkerBackoff({
        baseMs: 250,
        maxMs: 1000,
        rapidMs: 5000,
        maxRapidExits: 4,
        fallbackCooldownMs: 60000,
    });
    let now = 100000;
    // Idle-stop (intentional) never counts, even with tiny uptime.
    assert.deepEqual(policy.noteExit({ now, uptimeMs: 10, intentional: true }), {
        action: "none",
        delayMs: 0,
        rapidExits: 0,
    });
    assert.equal(policy.canFork(now), true);
    // Rapid exits: 250, 500, 1000 (capped), then fallback on the 4th.
    assert.equal(policy.noteExit({ now, uptimeMs: 10 }).delayMs, 250);
    assert.equal(policy.canFork(now), false);
    assert.equal(policy.canFork(now + 250), true);
    now += 250;
    assert.equal(policy.noteExit({ now, uptimeMs: 10 }).delayMs, 500);
    now += 500;
    assert.equal(policy.noteExit({ now, uptimeMs: 10 }).delayMs, 1000);
    now += 1000;
    const verdict = policy.noteExit({ now, uptimeMs: 10 });
    assert.equal(verdict.action, "fallback");
    assert.equal(policy.inFallback(now), true);
    assert.equal(policy.canFork(now), false);
    // After the cooldown a fork is allowed and resets the budget.
    now += 60000;
    assert.equal(policy.inFallback(now), false);
    assert.equal(policy.canFork(now), true);
    policy.noteFork(now);
    assert.equal(policy.noteExit({ now, uptimeMs: 10 }).delayMs, 250);
    // A long-lived worker crashing is not a crash loop: counter resets.
    assert.deepEqual(policy.noteExit({ now, uptimeMs: 60000 }), { action: "respawn", delayMs: 0, rapidExits: 0 });
});

test("port probe: occupied port detected, findFreePort skips it", async () => {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const taken = server.address().port;
    try {
        assert.equal(await isPortFree(taken), false);
        const free = await findFreePort(taken, { attempts: 50 });
        assert.ok(free > taken, `expected fallback above ${taken}, got ${free}`);
        assert.equal(await isPortFree(free), true);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
    // Injected probe: all busy -> null; range past 65535 -> null.
    assert.equal(await findFreePort(3000, { attempts: 3, probe: async () => false }), null);
    assert.equal(await findFreePort(65535, { attempts: 3, probe: async (p) => p > 65535 }), null);
});

test("findFreePort: free start probes once; busy range scans in parallel batches, first free wins", async () => {
    let calls = 0;
    assert.equal(
        await findFreePort(41000, {
            attempts: 100,
            probe: async () => {
                calls++;
                return true;
            },
        }),
        41000
    );
    assert.equal(calls, 1, "common case stays one probe");
    // 40 busy then free, each probe yields: serial would never
    // overlap; batches must, and the answer is still the first free.
    let active = 0;
    let maxActive = 0;
    const free = await findFreePort(41000, {
        attempts: 100,
        probe: async (port) => {
            active++;
            maxActive = Math.max(maxActive, active);
            await new Promise((resolve) => setTimeout(resolve, 1));
            active--;
            return port >= 41040;
        },
    });
    assert.equal(free, 41040);
    assert.ok(maxActive > 1, `probes overlapped (max ${maxActive})`);
});

test("attemptPorts: bind conflict retries next port, other errors propagate, exhaustion is bounded", async () => {
    const conflict = () => Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" });
    assert.equal(isBindConflict(conflict()), true);
    // Windows excluded ranges refuse with EACCES: conflict there,
    // privilege error (not a conflict) on POSIX.
    const eacces = () => Object.assign(new Error("listen EACCES"), { code: "EACCES" });
    assert.equal(isBindConflict(eacces(), "win32"), true);
    assert.equal(isBindConflict(eacces(), "linux"), false);
    assert.equal(isBindConflict(new Error("nope")), false);
    assert.equal(isBindConflict(null), false);

    // Taken in the probe->bind window twice, third port binds; the
    // caller learns the actual port.
    const tried = [];
    const bound = await attemptPorts([3000, 3001, 3002], async (port) => {
        tried.push(port);
        if (port < 3002) throw conflict();
        return { port };
    });
    assert.deepEqual(tried, [3000, 3001, 3002]);
    assert.equal(bound.port, 3002);
    assert.equal(bound.value.port, 3002);
    assert.equal(bound.error, null);

    // Non-conflict failure: no retry on later ports.
    let calls = 0;
    await assert.rejects(
        attemptPorts([3000, 3001], async () => {
            calls++;
            throw new Error("shell spawn failed");
        }),
        /shell spawn failed/
    );
    assert.equal(calls, 1);

    // All conflict: bounded exhaustion carries the last error for
    // the caller's guidance message.
    const exhausted = await attemptPorts([3000, 3001], async () => {
        throw conflict();
    });
    assert.equal(exhausted.port, null);
    assert.equal(exhausted.value, null);
    assert.match(exhausted.error.message, /EADDRINUSE/);
});

test("atomic write: replaces content, leaves no temp, failure keeps original", async () => {
    const dir = tmpDir("edex-atomic-");
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, '{"old":true}');
    writeFileAtomicSync(file, '{"new":true}');
    assert.equal(fs.readFileSync(file, "utf-8"), '{"new":true}');
    await writeFileAtomic(file, '{"async":true}');
    assert.equal(fs.readFileSync(file, "utf-8"), '{"async":true}');
    assert.deepEqual(fs.readdirSync(dir), ["settings.json"]);
    // fdatasync runs before the rename (durability, not just
    // atomicity): count it through an instrumented fsImpl.
    let fdatasyncs = 0;
    const countingFs = {
        openSync: fs.openSync,
        fchmodSync: fs.fchmodSync,
        writeFileSync: fs.writeFileSync,
        fdatasyncSync(fd) {
            fdatasyncs++;
            return fs.fdatasyncSync(fd);
        },
        fsyncSync: fs.fsyncSync,
        closeSync: fs.closeSync,
        renameSync: fs.renameSync,
        unlinkSync: fs.unlinkSync,
    };
    writeFileAtomicSync(file, '{"durable":true}', countingFs);
    assert.equal(fdatasyncs, 1);
    assert.equal(fs.readFileSync(file, "utf-8"), '{"durable":true}');
    // Atomic copy (asset mirror): replaces content, no temp left.
    const src = path.join(dir, "src.json");
    fs.writeFileSync(src, '{"copied":"async"}');
    await copyFileAtomic(src, file);
    assert.equal(fs.readFileSync(file, "utf-8"), '{"copied":"async"}');
    assert.deepEqual(fs.readdirSync(dir).sort(), ["settings.json", "src.json"]);
    // Rename failure: original untouched, temp cleaned up.
    const failingFs = {
        ...countingFs,
        renameSync() {
            throw new Error("rename boom");
        },
    };
    assert.throws(() => writeFileAtomicSync(file, "corrupt", failingFs), /rename boom/);
    assert.equal(fs.readFileSync(file, "utf-8"), '{"copied":"async"}');
    assert.deepEqual(fs.readdirSync(dir).sort(), ["settings.json", "src.json"]);
});

test("fit correction: keyed on window size, fullscreen values unchanged", () => {
    // 1920x1080 gcd 120: base correction only.
    assert.deepEqual(terminalFitCorrection(1920, 1080, 15), { x: 1, y: 0 });
    // gcd 100 (e.g. 1600x900): +3 cols, +1 row.
    assert.deepEqual(terminalFitCorrection(1600, 900, 15), { x: 3, y: 1 });
    // gcd 256 (e.g. 1792x768): +2 cols.
    assert.deepEqual(terminalFitCorrection(1792, 768, 15), { x: 2, y: 0 });
    // Small font drops a row; degenerate size is safe.
    assert.deepEqual(terminalFitCorrection(1920, 1080, 12), { x: 1, y: -1 });
    assert.deepEqual(terminalFitCorrection(0, 0, 15), { x: 1, y: 0 });
});

function flakyRenameFs(failures, code = "EPERM") {
    let renames = 0;
    return {
        renames: () => renames,
        openSync: fs.openSync,
        fchmodSync: fs.fchmodSync,
        writeFileSync: fs.writeFileSync,
        fdatasyncSync: fs.fdatasyncSync,
        fsyncSync: fs.fsyncSync,
        closeSync: fs.closeSync,
        unlinkSync: fs.unlinkSync,
        renameSync(from, to) {
            renames++;
            if (renames <= failures) {
                const err = new Error(`rename ${code}`);
                err.code = code;
                throw err;
            }
            return fs.renameSync(from, to);
        },
    };
}

test("atomic write: transient rename EPERM/EBUSY retries, other errors do not", async (t) => {
    const dir = tmpDir("edex-atomic-retry-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, "old");
    const flaky = flakyRenameFs(2, "EPERM");
    writeFileAtomicSync(file, "new", flaky, { renameRetryDelaysMs: [0, 0, 0] });
    assert.equal(fs.readFileSync(file, "utf-8"), "new");
    assert.equal(flaky.renames(), 3);

    let asyncRenames = 0;
    const flakyAsync = {
        promises: {
            open: fs.promises.open,
            unlink: fs.promises.unlink,
            copyFile: fs.promises.copyFile,
            rename: async (from, to) => {
                asyncRenames++;
                if (asyncRenames <= 1) {
                    const err = new Error("rename EBUSY");
                    err.code = "EBUSY";
                    throw err;
                }
                return fs.promises.rename(from, to);
            },
        },
    };
    await writeFileAtomic(file, "async-new", flakyAsync, { renameRetryDelaysMs: [0, 0] });
    assert.equal(fs.readFileSync(file, "utf-8"), "async-new");
    assert.equal(asyncRenames, 2);

    const permanent = flakyRenameFs(99, "EACCES");
    assert.throws(() => writeFileAtomicSync(file, "nope", permanent, { renameRetryDelaysMs: [0, 0] }), /rename EACCES/);
    assert.equal(permanent.renames(), 1, "non-transient rename errors are not retried");
    assert.equal(fs.readFileSync(file, "utf-8"), "async-new", "original kept on failure");
    assert.deepEqual(fs.readdirSync(dir), ["settings.json"], "temp cleaned up");
});
