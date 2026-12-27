// Atomic config writes: same-directory temp + fdatasync + rename, so a crash leaves old or new,
// never a truncated settings.json. Same-dir keeps rename on one filesystem (atomic POSIX;
// MoveFileEx+REPLACE_EXISTING on Windows). fdatasync before rename (cheaper than fsync, enough:
// name metadata is the rename's own) + best-effort dir fsync after, skipped where unsupported.
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as path from "node:path";

// Injection points: only the fs surface used here, so tests can
// pass a counting/failing subset instead of the whole module.
export interface AtomicWriteOptions {
    // Permission bits for the written file (0o600 for settings.json, which can hold a MaxMind key),
    // applied to the temp before rename so the target never exists looser. POSIX only.
    mode?: number;
    // Rename retry delays (test seam); defaults to a short
    // exponential ladder, see renameWithRetrySync.
    renameRetryDelaysMs?: number[];
}

export interface AtomicWriteFsSync {
    openSync: typeof fs.openSync;
    fchmodSync: typeof fs.fchmodSync;
    writeFileSync: typeof fs.writeFileSync;
    fdatasyncSync: typeof fs.fdatasyncSync;
    fsyncSync: typeof fs.fsyncSync;
    closeSync: typeof fs.closeSync;
    renameSync: typeof fs.renameSync;
    unlinkSync: typeof fs.unlinkSync;
}

export interface AtomicWriteFs {
    promises: Pick<typeof fs.promises, "open" | "rename" | "unlink" | "copyFile">;
}

// Windows: renaming over a file an external editor/AV scanner
// momentarily holds open fails EPERM/EBUSY; the holder releases
// within milliseconds, so a short exponential retry (310ms worst
// case) saves the save instead of surfacing a spurious error.
// All platforms: the codes are transient wherever they occur,
// and a permanent failure only pays the ladder once.
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 160];

function isTransientRenameError(err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM" || code === "EBUSY";
}

function sleepSync(ms: number): void {
    if (ms <= 0) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithRetrySync(
    fsImpl: AtomicWriteFsSync,
    from: string,
    to: string,
    delays: number[] = RENAME_RETRY_DELAYS_MS
): void {
    for (let attempt = 0; ; attempt++) {
        try {
            fsImpl.renameSync(from, to);
            return;
        } catch (err) {
            const delay = delays[attempt];
            if (delay === undefined || !isTransientRenameError(err)) throw err;
            sleepSync(delay);
        }
    }
}

// Shared with bridge/fs editor saves, which rename their temp
// over the target the same way (same transient-holder retry).
export async function renameWithRetry(
    from: string,
    to: string,
    options: { fsImpl?: AtomicWriteFs; delaysMs?: number[] | undefined } = {}
): Promise<void> {
    const fsImpl = options.fsImpl ?? fs;
    const delays = options.delaysMs ?? RENAME_RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
        try {
            await fsImpl.promises.rename(from, to);
            return;
        } catch (err) {
            const delay = delays[attempt];
            if (delay === undefined || !isTransientRenameError(err)) throw err;
            await new Promise<void>((resolve) => setTimeout(resolve, delay));
        }
    }
}

function tmpPathFor(filePath: string): string {
    // Unpredictable suffix + O_EXCL at creation: a pre-planted symlink at a guessed temp path must
    // not redirect the write (userData is 0700, but this helper also writes shared theme dirs).
    return `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
}

function fsyncDirSync(filePath: string, fsImpl: AtomicWriteFsSync): void {
    let fd: number | undefined;
    try {
        fd = fsImpl.openSync(path.dirname(filePath), fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
        fsImpl.fsyncSync(fd);
    } catch {
        // Best effort only; the rename already happened.
    } finally {
        if (fd !== undefined) {
            try {
                fsImpl.closeSync(fd);
            } catch {
                // Nothing useful to do about a failed close here.
            }
        }
    }
}

// Best-effort fsync of filePath's parent dir after a rename/link
// into it, so the new name itself is durable. Shared with
// bridge/fs editor saves.
export async function fsyncParentDir(filePath: string, fsImpl: AtomicWriteFs = fs): Promise<void> {
    let handle: FileHandle | undefined;
    try {
        handle = await fsImpl.promises.open(
            path.dirname(filePath),
            fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0)
        );
        await handle.sync();
    } catch {
        // Best effort only; the rename already happened.
    } finally {
        if (handle) await handle.close().catch(() => {});
    }
}

// Write content to a same-directory temp and return its path,
// ready for the caller's rename/link. Created owner-only
// regardless of umask — the temp holds the full new content
// beside the target, and a world-readable window would leak a
// 0600 file's buffer — then widened to mode (default: the
// umask-masked 0666 a plain create would get) once written.
// fdatasync before close. On error the temp is removed.
export async function writeTempFile(
    filePath: string,
    content: string | Buffer,
    options: { mode?: number | undefined; fsImpl?: AtomicWriteFs } = {}
): Promise<string> {
    const fsImpl = options.fsImpl ?? fs;
    const tmp = tmpPathFor(filePath);
    let handle: FileHandle | undefined;
    try {
        handle = await fsImpl.promises.open(tmp, "wx", 0o600);
        await handle.writeFile(content, { encoding: "utf-8" });
        await handle.chmod(options.mode ?? 0o666 & ~process.umask());
        await handle.datasync();
        await handle.close();
        return tmp;
    } catch (err) {
        if (handle) await handle.close().catch(() => {});
        try {
            await fsImpl.promises.unlink(tmp);
        } catch {
            // Temp may never have been created; original error wins.
        }
        throw err;
    }
}

export function writeFileAtomicSync(
    filePath: string,
    content: string | Buffer,
    fsImpl: AtomicWriteFsSync = fs,
    options: AtomicWriteOptions = {}
): void {
    const tmp = tmpPathFor(filePath);
    let fd: number | undefined;
    try {
        // Owner-only window like writeTempFile; fchmod then pins
        // the exact bits (openSync mode alone is umask-masked).
        fd = fsImpl.openSync(tmp, "wx", 0o600);
        fsImpl.writeFileSync(fd, content, { encoding: "utf-8" });
        fsImpl.fchmodSync(fd, options.mode ?? 0o666 & ~process.umask());
        fsImpl.fdatasyncSync(fd);
        fsImpl.closeSync(fd);
        fd = undefined;
        renameWithRetrySync(fsImpl, tmp, filePath, options.renameRetryDelaysMs);
    } catch (err) {
        if (fd !== undefined) {
            try {
                fsImpl.closeSync(fd);
            } catch {
                // Original error wins.
            }
        }
        try {
            fsImpl.unlinkSync(tmp);
        } catch {
            // Temp may never have been created; original error wins.
        }
        throw err;
    }
    fsyncDirSync(filePath, fsImpl);
}

export async function writeFileAtomic(
    filePath: string,
    content: string | Buffer,
    fsImpl: AtomicWriteFs = fs,
    options: AtomicWriteOptions = {}
): Promise<void> {
    const tmp = await writeTempFile(filePath, content, { mode: options.mode, fsImpl });
    try {
        await renameWithRetry(tmp, filePath, { fsImpl, delaysMs: options.renameRetryDelaysMs });
    } catch (err) {
        try {
            await fsImpl.promises.unlink(tmp);
        } catch {
            // Original error wins.
        }
        throw err;
    }
    await fsyncParentDir(filePath, fsImpl);
}

// Copy src over dest atomically (same temp+fdatasync+rename dance):
// a crash mid-copy must not leave a truncated theme/keyboard file.
export async function copyFileAtomic(src: string, dest: string, fsImpl: AtomicWriteFs = fs): Promise<void> {
    const tmp = tmpPathFor(dest);
    let handle: FileHandle | undefined;
    try {
        await fsImpl.promises.copyFile(src, tmp, fs.constants.COPYFILE_EXCL);
        handle = await fsImpl.promises.open(tmp, "r+");
        await handle.datasync();
        await handle.close();
        handle = undefined;
        await renameWithRetry(tmp, dest, { fsImpl });
    } catch (err) {
        if (handle) await handle.close().catch(() => {});
        try {
            await fsImpl.promises.unlink(tmp);
        } catch {
            // Temp may never have been created; original error wins.
        }
        throw err;
    }
    await fsyncParentDir(dest, fsImpl);
}
