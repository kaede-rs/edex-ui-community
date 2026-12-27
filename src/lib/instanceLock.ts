// Single-instance lock (Electrobun has no API): lockfile with pid + incarnation identity; a
// second launch drops a focus-request file the first watches, then exits. File-based = same on
// Linux/macOS/Windows. In lib so the races are unit-testable.
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomicSync } from "./atomicWrite.js";
import { readFileCappedSync } from "./jsonFile.js";

// Lock records are ~120 bytes; a planted huge/FIFO lockfile must not
// wedge or balloon a launch reading it.
const MAX_LOCK_BYTES = 64 * 1024;

function readLockRaw(lockFile: string): string {
    return readFileCappedSync(lockFile, MAX_LOCK_BYTES).toString("utf-8");
}

export interface InstanceLock {
    release: () => void;
    onFocusRequest: (callback: () => void) => void;
}

export interface AcquireInstanceLockOptions {
    // Relaunch handoff: parent spawns child while holding the lock, then releases; child waits up
    // to waitMs for the holder to go away instead of focusing it and exiting. Normal launches: 0.
    waitMs?: number;
    // Test seam for the stale-clear race: swap a live lock between stale read and rename, make the
    // restore link fail, without timing a real race. Production gets node:fs.
    fileOps?: {
        renameSync?: (from: string, to: string) => void;
        linkSync?: (from: string, to: string) => void;
    };
}

function pidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        // EPERM means the process exists but is not ours to signal.
        return (err as NodeJS.ErrnoException).code === "EPERM";
    }
}

// Process start time from /proc (field 22, clock ticks since
// boot): pid + starttime identifies one process incarnation, so
// a recycled pid cannot impersonate a crashed holder forever.
function procStartTime(pid: number): string | null {
    try {
        const stat = readFileCappedSync(`/proc/${pid}/stat`, MAX_LOCK_BYTES).toString("utf-8");
        // comm may contain spaces/parens; fields resume after ") ".
        const rest = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
        return rest[19] ?? null; // field 22 overall = index 19 here
    } catch {
        return null;
    }
}

interface LockRecord {
    pid: number;
    token: string;
    startTime: string | null;
    createdAt: number;
}

function parseLockRecord(raw: string): LockRecord | null {
    try {
        const parsed = JSON.parse(raw) as Partial<LockRecord>;
        // pid must be a plausible process id: kill(-1, 0) probes the
        // whole process group and a fractional/huge pid is not a holder.
        if (
            typeof parsed.pid === "number" &&
            Number.isInteger(parsed.pid) &&
            parsed.pid > 0 &&
            parsed.pid <= 0x7fffffff &&
            typeof parsed.token === "string"
        ) {
            return {
                pid: parsed.pid,
                token: parsed.token,
                startTime: typeof parsed.startTime === "string" ? parsed.startTime : null,
                createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
            };
        }
    } catch {
        // Legacy plain-pid lockfile (pre-identity format).
        const pid = Number.parseInt(raw.trim(), 10);
        if (Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff)
            return { pid, token: "", startTime: null, createdAt: 0 };
    }
    return null;
}

function lockHolderAlive(record: LockRecord, lockFile: string): boolean {
    if (record.pid === process.pid || !pidAlive(record.pid)) return false;
    if (record.startTime !== null) {
        // Identity check: same pid, different incarnation = stale.
        return procStartTime(record.pid) === record.startTime;
    }
    // No start time (non-Linux/legacy): fall back to heartbeat freshness. Holder touches the
    // lockfile every 30s; a crashed holder goes stale within 2min even if its pid was recycled.
    try {
        return Date.now() - fs.statSync(lockFile).mtimeMs < 120_000;
    } catch {
        return false;
    }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Grace for an empty/unparseable lockfile to fill in, and mtime age an unparseable moved file
// must exceed to be cleared: twice the grace, so a starter created during our window (record
// write pending) is restored/re-read, not deleted on two unparseable reads matching.
const LOCK_GRACE_MS = 500;
const UNPARSEABLE_CLEAR_AGE_MS = LOCK_GRACE_MS * 2;

// Read the holder record, retrying while empty/unparseable: a starter that created the lockfile
// but has not written its record must not read as stale and be renamed away. After the grace
// window an unparseable lock really is stale.
async function readLockRecord(lockFile: string): Promise<LockRecord | null> {
    const deadline = Date.now() + LOCK_GRACE_MS;
    for (;;) {
        let raw: string;
        try {
            raw = readLockRaw(lockFile);
        } catch {
            return null; // Gone/unreadable: caller retries creation.
        }
        const record = parseLockRecord(raw);
        if (record) return record;
        if (Date.now() >= deadline) return null;
        await sleep(25);
    }
}

// Create the lockfile with record complete: temp + linkSync into place (atomic, EEXIST if a
// holder exists). No empty-file window for a concurrent starter to misread as stale.
function createLockFile(lockFile: string, record: LockRecord): void {
    const tmp = `${lockFile}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    try {
        fs.writeFileSync(tmp, JSON.stringify(record), { flag: "wx" });
        try {
            fs.linkSync(tmp, lockFile);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EEXIST") throw err;
            // Filesystem without hard links: fall back to the
            // exclusive-create path (readers grace-retry above).
            const fd = fs.openSync(lockFile, "wx");
            try {
                fs.writeSync(fd, JSON.stringify(record));
            } finally {
                fs.closeSync(fd);
            }
        }
    } finally {
        try {
            fs.unlinkSync(tmp);
        } catch {
            // Temp already gone; the lock outcome stands.
        }
    }
}

export async function acquireInstanceLock(
    userDataDir: string,
    options: AcquireInstanceLockOptions = {}
): Promise<InstanceLock | null> {
    const lockFile = path.join(userDataDir, ".instance.lock");
    const focusFile = path.join(userDataDir, ".instance.focus");
    const token = `${process.pid}-${Date.now()}-${randomBytes(8).toString("hex")}`;
    const waitDeadline = Date.now() + (options.waitMs ?? 0);
    const renameSync = options.fileOps?.renameSync ?? fs.renameSync;
    const linkSync = options.fileOps?.linkSync ?? fs.linkSync;
    const requestFocus = (): void => {
        try {
            writeFileAtomicSync(focusFile, String(Date.now()));
        } catch {
            // Focus is best-effort; exiting is not.
        }
    };
    for (let attempt = 0; ; attempt++) {
        try {
            createLockFile(lockFile, {
                pid: process.pid,
                token,
                startTime: procStartTime(process.pid),
                createdAt: Date.now(),
            });
            let watcher: fs.FSWatcher | null = null;
            let lastFocusMtime = 0;
            try {
                lastFocusMtime = fs.statSync(focusFile).mtimeMs;
            } catch {
                // No focus request yet.
            }
            // Heartbeat for platforms without /proc start times.
            const heartbeat = setInterval(() => {
                try {
                    const current = parseLockRecord(readLockRaw(lockFile));
                    if (current?.token === token) {
                        const now = new Date();
                        fs.utimesSync(lockFile, now, now);
                    }
                } catch {
                    // Lock gone/replaced; release() handles cleanup.
                }
            }, 30_000);
            heartbeat.unref();
            let released = false;
            return {
                release: () => {
                    if (released) return;
                    released = true;
                    clearInterval(heartbeat);
                    watcher?.close();
                    try {
                        if (parseLockRecord(readLockRaw(lockFile))?.token === token) {
                            fs.unlinkSync(lockFile);
                        }
                    } catch {
                        // Already gone; nothing to release.
                    }
                },
                onFocusRequest: (callback) => {
                    // Re-registering replaces the watcher; the old one
                    // must close or it leaks and keeps firing.
                    watcher?.close();
                    // Watch the directory: the focus file may not exist yet and atomic rewrites replace it.
                    // filename is not guaranteed everywhere; null means "check anyway".
                    watcher = fs.watch(userDataDir, (_event, filename) => {
                        if (filename && filename !== path.basename(focusFile)) return;
                        try {
                            const mtime = fs.statSync(focusFile).mtimeMs;
                            if (mtime !== lastFocusMtime) {
                                lastFocusMtime = mtime;
                                callback();
                            }
                        } catch {
                            // Raced with a rewrite; next event covers it.
                        }
                    });
                    watcher.unref();
                },
            };
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
            const record = await readLockRecord(lockFile);
            if (record && lockHolderAlive(record, lockFile)) {
                if (Date.now() < waitDeadline) {
                    // Relaunch handoff: parent still holds the
                    // lock and is about to release it; wait
                    // instead of focusing/exiting.
                    await sleep(100);
                    continue;
                }
                // Live holder: ask it to focus, then bow out.
                requestFocus();
                return null;
            }
            if (attempt >= 10 && Date.now() >= waitDeadline) {
                // Giving up after repeated contention: still ask the
                // holder to focus, so the launch is not silently lost.
                requestFocus();
                return null;
            }
            // Stale lock: rename to a unique name first, so two starters cannot unlink each other's fresh
            // lock — only the renamer proceeds. But the moved file may be a fresh live lock created after
            // our stale read; verify it is the record judged stale, else put it back (linkSync fails rather
            // than clobbering a third lock) and retry. Null record = unparseable past grace: only an equally
            // unparseable moved file older than the clear age may be cleared; a fresh one is put back.
            const staleName = `${lockFile}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
            try {
                renameSync(lockFile, staleName);
            } catch {
                // Someone else cleared/replaced it; retry the loop.
                await sleep(25);
                continue;
            }
            let moved: LockRecord | null = null;
            let movedRaw = "";
            let movedGone = false;
            let movedMtimeMs = 0;
            try {
                movedRaw = readLockRaw(staleName);
                moved = parseLockRecord(movedRaw);
                movedMtimeMs = fs.statSync(staleName).mtimeMs;
            } catch {
                movedGone = true;
            }
            const isStaleRecord =
                !movedGone &&
                (record === null
                    ? moved === null && Date.now() - movedMtimeMs > UNPARSEABLE_CLEAR_AGE_MS
                    : moved !== null &&
                      moved.pid === record.pid &&
                      moved.token === record.token &&
                      moved.startTime === record.startTime &&
                      moved.createdAt === record.createdAt);
            if (!isStaleRecord) {
                let restored = false;
                if (!movedGone) {
                    try {
                        linkSync(staleName, lockFile);
                        restored = true;
                    } catch {
                        // No hard links: copy the record back with exclusive create, likewise failing rather than
                        // clobbering a lock that retook the slot. Heartbeat/release token checks work on the copy.
                        try {
                            const fd = fs.openSync(lockFile, "wx");
                            try {
                                fs.writeSync(fd, movedRaw);
                            } finally {
                                fs.closeSync(fd);
                            }
                            restored = true;
                        } catch {
                            // Slot retaken or restore impossible.
                        }
                    }
                }
                if (!restored && !movedGone && moved !== null && lockHolderAlive(moved, staleName)) {
                    // A live holder's lock was displaced and cannot be put back (third lock took the slot, or both
                    // restore paths refused). Deleting + retrying could leave two holders, so bow out: leave the
                    // moved file as that holder's only record, ask for focus, exit like any second launch.
                    requestFocus();
                    return null;
                }
                try {
                    fs.unlinkSync(staleName);
                } catch {
                    // Already gone.
                }
                await sleep(25);
                continue;
            }
            try {
                fs.unlinkSync(staleName);
            } catch {
                // Already gone; the slot is clear either way.
            }
        }
    }
}
