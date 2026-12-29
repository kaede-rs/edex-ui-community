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

interface AcquireInstanceLockOptions {
    // Relaunch handoff: parent spawns child while holding the lock, then releases; child waits up
    // to waitMs for the holder to go away instead of focusing it and exiting. Normal launches: 0.
    waitMs?: number;
    // How long an ambiguous holder (pid alive, heartbeat stale:
    // sleep/wake pauses the heartbeat timer, or the pid was
    // recycled after a crash) gets to answer a focus probe by
    // refreshing its heartbeat before the lock is judged stale.
    // Test seam; production default 2000.
    heartbeatWaitMs?: number;
    // Test seam for the stale-clear race: swap a live lock between stale read and rename, make the
    // restore link fail, without timing a real race. openSync
    // exposes the heartbeat's open flags, whose Windows failure
    // mode (below) no POSIX test can reproduce. Production gets
    // node:fs.
    fileOps?: {
        renameSync?: (from: string, to: string) => void;
        linkSync?: (from: string, to: string) => void;
        openSync?: (file: string, flags: number) => number;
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

function legacyLockRecord(pid: unknown): LockRecord | null {
    // pid must be a plausible process id: kill(-1, 0) probes the
    // whole process group and a fractional/huge pid is not a holder.
    if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff) {
        return { pid, token: "", startTime: null, createdAt: 0 };
    }
    return null;
}

function parseLockRecord(raw: string): LockRecord | null {
    try {
        const parsed = JSON.parse(raw) as Partial<LockRecord> | number | string | null;
        // Legacy plain-pid lockfile (pre-identity format): "1234"
        // is valid JSON, so it parses as a number and never reaches
        // the catch below. A bare number (or a quoted one) is the
        // legacy pid, not a malformed record.
        if (typeof parsed === "number") return legacyLockRecord(parsed);
        if (typeof parsed === "string") return legacyLockRecord(Number(parsed.trim()));
        if (!parsed || typeof parsed !== "object") return null;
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
        // Not JSON at all (e.g. a leading-zero pid): same legacy
        // plain-pid interpretation.
        return legacyLockRecord(Number.parseInt(raw.trim(), 10));
    }
    return null;
}

function heartbeatFresh(lockFile: string): boolean {
    try {
        return Date.now() - fs.statSync(lockFile).mtimeMs < 120_000;
    } catch {
        return false;
    }
}

function lockHolderAlive(record: LockRecord, lockFile: string): boolean {
    if (record.pid === process.pid || !pidAlive(record.pid)) return false;
    if (record.startTime !== null) {
        // Identity check: same pid, different incarnation = stale.
        return procStartTime(record.pid) === record.startTime;
    }
    // No start time (non-Linux/legacy): fall back to heartbeat freshness. Holder touches the
    // lockfile every 30s; a crashed holder goes stale within 2min even if its pid was recycled.
    return heartbeatFresh(lockFile);
}

// Pid alive but heartbeat stale and no start-time identity:
// either the holder slept (heartbeat timer paused across
// sleep/wake, so a live holder reads stale for up to a full
// interval after wake) or it crashed and the pid was recycled
// (pidAlive alone would then block launches until that
// unrelated process exits). Ambiguous until probed: the caller
// requests focus and a live holder's watcher refreshes the
// heartbeat in answer; silence means recycled/crashed.
function lockHolderAmbiguous(record: LockRecord, lockFile: string): boolean {
    return record.pid !== process.pid && record.startTime === null && pidAlive(record.pid) && !heartbeatFresh(lockFile);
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

// Put a displaced lock record back into the slot: linkSync fails
// rather than clobbering a lock that retook it; filesystems
// without hard links copy the record back with exclusive create,
// likewise failing rather than clobbering. False = slot retaken
// or restore impossible; the moved file is the holder's record.
function restoreDisplacedLock(
    lockFile: string,
    movedName: string,
    // Null = the moved record could not be read back, so its
    // bytes are unknown: only the link restore (which moves the
    // file itself) is safe; a copy would write an empty record.
    movedRaw: string | null,
    linkSync: (from: string, to: string) => void
): boolean {
    try {
        linkSync(movedName, lockFile);
        return true;
    } catch {
        if (movedRaw === null) return false;
        try {
            const fd = fs.openSync(lockFile, "wx");
            try {
                fs.writeSync(fd, movedRaw);
            } finally {
                fs.closeSync(fd);
            }
            return true;
        } catch {
            return false;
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
    const openSync = options.fileOps?.openSync ?? fs.openSync;
    const requestFocus = (): void => {
        try {
            writeFileAtomicSync(focusFile, String(Date.now()));
        } catch {
            // Focus is best-effort; exiting is not.
        }
    };
    // Ambiguous holder (see lockHolderAmbiguous): request focus
    // and give the holder a bounded window to answer by
    // refreshing its heartbeat. A changed token means a new
    // holder took over meanwhile, which also counts as alive.
    // One probe per holder token: contention retries must not
    // stack 2s probes against the same unanswered holder.
    const probedTokens = new Set<string>();
    const probeAmbiguousHolder = async (record: LockRecord): Promise<boolean> => {
        if (probedTokens.has(record.token)) return false;
        probedTokens.add(record.token);
        let beforeMtime: number;
        try {
            beforeMtime = fs.statSync(lockFile).mtimeMs;
        } catch {
            return false;
        }
        requestFocus();
        const deadline = Date.now() + (options.heartbeatWaitMs ?? 2000);
        for (;;) {
            await sleep(50);
            try {
                const current = parseLockRecord(readLockRaw(lockFile));
                if (!current) return false;
                if (current.token !== record.token) return true;
                if (fs.statSync(lockFile).mtimeMs > beforeMtime) return true;
            } catch {
                return false; // Lock gone; caller retries creation.
            }
            if (Date.now() >= deadline) return false;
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
            // Also refreshed when a focus request lands: that is
            // the answer an ambiguous-holder probe (sleep/wake
            // stale heartbeat) waits for.
            const touchHeartbeat = (): void => {
                // Check-then-utimes by path could touch a
                // successor's lock if the slot changed hands
                // between read and touch. Pin the inode with an
                // fd instead: a replaced path leaves us touching
                // the old (unlinked) file, never the successor's.
                // Rename-aside would open an empty-slot window a
                // second starter could claim, so no rename here.
                // O_RDWR, not O_RDONLY: on Windows futimes is
                // SetFileTime, which requires FILE_WRITE_ATTRIBUTES
                // on the handle (carried by GENERIC_WRITE); a
                // read-only handle fails silently in the catch
                // below and the heartbeat never refreshes.
                let fd: number;
                try {
                    fd = openSync(lockFile, fs.constants.O_RDWR | (fs.constants.O_NONBLOCK ?? 0));
                } catch {
                    return; // Lock gone; release() handles cleanup.
                }
                try {
                    const stat = fs.fstatSync(fd);
                    if (!stat.isFile() || stat.size > MAX_LOCK_BYTES) return;
                    const buffer = Buffer.alloc(stat.size);
                    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
                    const current = parseLockRecord(buffer.subarray(0, read).toString("utf-8"));
                    if (current?.token === token) {
                        const now = new Date();
                        fs.futimesSync(fd, now, now);
                    }
                } catch {
                    // Lock replaced mid-touch; next tick re-reads.
                } finally {
                    try {
                        fs.closeSync(fd);
                    } catch {
                        // Already closed.
                    }
                }
            };
            const heartbeat = setInterval(touchHeartbeat, 30_000);
            heartbeat.unref();
            let released = false;
            return {
                release: () => {
                    if (released) return;
                    released = true;
                    clearInterval(heartbeat);
                    watcher?.close();
                    // Token check then unlink by path is not
                    // atomic: a successor that took the slot after
                    // our lock was judged stale (sleep/wake) would
                    // lose its lock to our release. Rename aside
                    // first (stale-clear's method), verify the
                    // moved record is ours, else put it back.
                    const releaseName = `${lockFile}.release-${process.pid}-${randomBytes(4).toString("hex")}`;
                    try {
                        renameSync(lockFile, releaseName);
                    } catch {
                        return; // Already gone; nothing to release.
                    }
                    let movedRaw: string | null = null;
                    let moved: LockRecord | null = null;
                    let movedGone = false;
                    try {
                        movedRaw = readLockRaw(releaseName);
                        moved = parseLockRecord(movedRaw);
                    } catch (err) {
                        // ENOENT: the moved file vanished, nothing
                        // to restore. Any other failure (oversized,
                        // unreadable, non-regular) leaves ownership
                        // unproven: it may be a successor's lock, so
                        // it goes back instead of being deleted.
                        movedGone = (err as NodeJS.ErrnoException).code === "ENOENT";
                    }
                    if (!movedGone && moved?.token !== token) {
                        // Displaced a successor (or its half-written
                        // or unreadable record): restore it; if a
                        // third lock retook the slot, leave the
                        // moved file as that holder's only record.
                        if (!restoreDisplacedLock(lockFile, releaseName, movedRaw, linkSync)) return;
                    }
                    try {
                        fs.unlinkSync(releaseName);
                    } catch {
                        // Already gone.
                    }
                },
                onFocusRequest: (callback) => {
                    // Re-registering replaces the watcher; the old one
                    // must close or it leaks and keeps firing.
                    watcher?.close();
                    watcher = null;
                    const checkFocus = (): void => {
                        try {
                            const mtime = fs.statSync(focusFile).mtimeMs;
                            if (mtime !== lastFocusMtime) {
                                lastFocusMtime = mtime;
                                touchHeartbeat();
                                // A throwing focus handler (window
                                // already destroyed, platform quirk)
                                // must not take the process down
                                // from inside a watcher callback.
                                try {
                                    callback();
                                } catch {
                                    // Focus is best-effort.
                                }
                            }
                        } catch {
                            // Raced with a rewrite; next event covers it.
                        }
                    };
                    // Watch the directory: the focus file may not exist yet and atomic rewrites replace it.
                    // filename is not guaranteed everywhere; null means "check anyway".
                    // fs.watch throws synchronously when the directory is
                    // gone; focus is best-effort, never a launch failure.
                    try {
                        watcher = fs.watch(userDataDir, (_event, filename) => {
                            if (filename && filename !== path.basename(focusFile)) return;
                            checkFocus();
                        });
                    } catch {
                        checkFocus();
                        return;
                    }
                    // An unhandled FSWatcher 'error' (directory deleted,
                    // watch limit) is an uncaught exception; swallow it
                    // — the heartbeat/lock still work without focus.
                    watcher.on("error", () => {});
                    watcher.unref();
                    // A second launch during startup wrote the focus
                    // file before any watcher existed; replay it now
                    // instead of dropping the request. lastFocusMtime
                    // was captured at acquire, so only requests since
                    // then fire, and re-registering does not repeat.
                    checkFocus();
                },
            };
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
            const record = await readLockRecord(lockFile);
            const ambiguous = record !== null && lockHolderAmbiguous(record, lockFile);
            if (record && (lockHolderAlive(record, lockFile) || ambiguous)) {
                if (Date.now() < waitDeadline) {
                    // Relaunch handoff: parent still holds the
                    // lock and is about to release it; wait
                    // instead of focusing/exiting. An ambiguous
                    // parent is waited on, not probed: it is
                    // shutting down either way.
                    await sleep(100);
                    continue;
                }
                if (ambiguous && !(await probeAmbiguousHolder(record))) {
                    // No answer: crashed holder, recycled pid.
                    // Fall through to stale clearing below.
                } else {
                    // Live holder: ask it to focus, then bow out.
                    // (The probe already requested focus once; a
                    // second request is a fresh mtime, harmless.)
                    requestFocus();
                    return null;
                }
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
            let movedRaw: string | null = null;
            let movedGone = false;
            let movedMtimeMs = 0;
            try {
                movedRaw = readLockRaw(staleName);
                moved = parseLockRecord(movedRaw);
                movedMtimeMs = fs.statSync(staleName).mtimeMs;
            } catch (err) {
                // As in release(): only ENOENT proves the moved
                // file is gone; an unreadable one may be a live
                // successor and is restored below, not deleted.
                movedGone = (err as NodeJS.ErrnoException).code === "ENOENT";
                if (!movedGone) {
                    try {
                        movedMtimeMs = fs.statSync(staleName).mtimeMs;
                    } catch {
                        movedGone = true;
                    }
                }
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
                const restored = !movedGone && restoreDisplacedLock(lockFile, staleName, movedRaw, linkSync);
                if (!restored && !movedGone && movedRaw === null) {
                    // Unreadable displaced lock that could not be
                    // put back: leave it as its holder's record
                    // and bow out, like the live-holder case below.
                    requestFocus();
                    return null;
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
