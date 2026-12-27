// Stale-clear race: the judged-stale record can be replaced by a fresh live lock before the clearing
// rename. The displaced live lock must be put back; if a third lock retook the slot, the displacer bows
// out instead of becoming a second holder. Injected via acquireInstanceLock's fileOps seam.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { acquireInstanceLock } from "../../src/lib/instanceLock.ts";
import { tmpDir as makeTmpDir } from "./fsHelpers.mjs";

const tmpDir = () => makeTmpDir("edex-lock-race-");

// Live holder: the parent process, fresh mtime so the
// heartbeat-freshness fallback (no startTime) also reads live.
function liveRecord(token) {
    return JSON.stringify({ pid: process.ppid, token, startTime: null, createdAt: Date.now() });
}

function staleRecord(token) {
    return JSON.stringify({ pid: 999999, token, startTime: null, createdAt: 1 });
}

test("displaced live lock that cannot be restored: starter bows out, records untouched", async () => {
    const dir = tmpDir();
    const lockFile = path.join(dir, ".instance.lock");
    try {
        fs.writeFileSync(lockFile, staleRecord("stale"));
        const displaced = liveRecord("displaced-holder");
        const third = liveRecord("third-holder");
        const lock = await acquireInstanceLock(dir, {
            fileOps: {
                // Between stale read and rename another starter created its live lock; after we rename that away a third
                // takes the slot, so neither link nor copy restore can put the displaced lock back.
                renameSync: (from, to) => {
                    fs.writeFileSync(from, displaced);
                    fs.renameSync(from, to);
                    fs.writeFileSync(lockFile, third);
                },
            },
        });
        assert.equal(lock, null, "bow out rather than become a second holder");
        assert.equal(fs.readFileSync(lockFile, "utf-8"), third, "third lock not clobbered or deleted");
        const moved = fs.readdirSync(dir).filter((name) => name.includes(".stale-"));
        assert.equal(moved.length, 1, "displaced record left in place, not deleted");
        assert.equal(fs.readFileSync(path.join(dir, moved[0]), "utf-8"), displaced);
        assert.ok(fs.existsSync(path.join(dir, ".instance.focus")), "focus requested like a second launch");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("displaced live lock restored by copy when hard links are unavailable", async () => {
    const dir = tmpDir();
    const lockFile = path.join(dir, ".instance.lock");
    try {
        fs.writeFileSync(lockFile, staleRecord("stale"));
        const displaced = liveRecord("displaced-holder");
        const lock = await acquireInstanceLock(dir, {
            fileOps: {
                renameSync: (from, to) => {
                    fs.writeFileSync(from, displaced);
                    fs.renameSync(from, to);
                },
                linkSync: () => {
                    const err = new Error("hard links unsupported");
                    err.code = "EPERM";
                    throw err;
                },
            },
        });
        assert.equal(lock, null, "restored live holder is seen on retry and respected");
        assert.equal(fs.readFileSync(lockFile, "utf-8"), displaced, "lock put back byte for byte");
        assert.deepEqual(
            fs.readdirSync(dir).filter((name) => name.includes(".stale-")),
            [],
            "no displaced copy left behind"
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("displaced dead lock that cannot be restored does not bow out", async () => {
    const dir = tmpDir();
    const lockFile = path.join(dir, ".instance.lock");
    try {
        fs.writeFileSync(lockFile, staleRecord("stale"));
        let swapped = false;
        const lock = await acquireInstanceLock(dir, {
            fileOps: {
                // Moved record is equally dead and the slot retaken by another dead one: only a live displaced holder
                // forces a bow-out; here clearing proceeds and we win.
                renameSync: (from, to) => {
                    if (!swapped) {
                        swapped = true;
                        fs.writeFileSync(from, staleRecord("other-dead"));
                        fs.renameSync(from, to);
                        fs.writeFileSync(lockFile, staleRecord("third-dead"));
                        return;
                    }
                    fs.renameSync(from, to);
                },
            },
        });
        assert.ok(lock, "dead displaced lock: acquire proceeds");
        lock.release();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("instance lock: live holder with stale heartbeat (sleep/wake) is probed, not cleared", async (t) => {
    const dir = makeTmpDir("edex-lock-wake-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const lockFile = path.join(dir, ".instance.lock");
    const record = JSON.stringify({ pid: process.ppid, token: "holder", startTime: null, createdAt: Date.now() });
    fs.writeFileSync(lockFile, record);
    const stale = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(lockFile, stale, stale);
    // Holder wakes and answers the focus request by refreshing
    // its heartbeat, as the focus watcher now does.
    const toucher = setTimeout(() => {
        const now = new Date();
        fs.utimesSync(lockFile, now, now);
    }, 100);
    try {
        const lock = await acquireInstanceLock(dir, { heartbeatWaitMs: 2000 });
        assert.equal(lock, null, "second launch bows out to the live holder");
        assert.equal(fs.readFileSync(lockFile, "utf-8"), record, "holder lock untouched");
        assert.ok(fs.existsSync(path.join(dir, ".instance.focus")), "focus requested");
    } finally {
        clearTimeout(toucher);
    }
});

test("instance lock: stale heartbeat with recycled pid and no answer clears after the probe", async (t) => {
    const dir = makeTmpDir("edex-lock-recycled-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const lockFile = path.join(dir, ".instance.lock");
    // ppid is alive but is not the holder (pid recycled after a
    // crash): nobody answers the focus probe, so the lock clears.
    fs.writeFileSync(
        lockFile,
        JSON.stringify({ pid: process.ppid, token: "crashed", startTime: null, createdAt: Date.now() })
    );
    const stale = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(lockFile, stale, stale);
    const lock = await acquireInstanceLock(dir, { heartbeatWaitMs: 300 });
    assert.ok(lock, "unanswered probe: stale lock cleared and acquired");
    lock.release();
});
