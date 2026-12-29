import * as fs from "node:fs";
import type { FSWatcher } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { confirmRefusalMessage } from "../lib/confirmQueue.js";
import { sanitizeConfirmText } from "../lib/confirmText.js";
import { mimeLookup, mimeCharset } from "../lib/mimeLookup.js";
import { canonicalRealpathSync } from "../lib/fsCapabilities.js";
import { canonicalUncPath, darwinMountRoots, displayOnlyEntries, isUncShareRoot } from "../lib/fsPathForms.js";
import { registerInvoke } from "../main/rpcRegistry.js";
import type { BootContext } from "../main/bootContext.js";
import { registerFileBytes, registerMediaFile } from "../main/fileBytesServer.js";
import { FS_ENTRY_KIND } from "../shared/rpcSchema.js";
import { readFileCappedSync } from "../lib/jsonFile.js";
import { fsyncParentDir, renameWithRetry, writeTempFile } from "../lib/atomicWrite.js";
import { MAX_LIST_ENTRIES } from "../lib/limits.js";

// O_NONBLOCK on every open of a renderer-named path: a FIFO swapped
// in after listing must not hang main waiting for a writer; the
// handle fstat/identity checks then refuse it. No effect on files.
const OPEN_READ = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
const OPEN_READ_WRITE = fs.constants.O_RDWR | (fs.constants.O_NONBLOCK ?? 0);

// Editor save: temp + fdatasync + rename in the same dir (lib/atomicWrite's
// writeTempFile/renameWithRetry/fsyncParentDir), so a crash leaves old or new, never a
// truncated mix. Rename breaks hardlink aliases/symlinks/foreign ownership (and unwritable-dir
// cases), so those keep the identity-pinned handle write, accepting possible partial content.
// ACLs/xattrs are not carried across rename; mode bits are.

async function writeThroughHandle(handle: FileHandle, content: string): Promise<void> {
    await handle.truncate(0);
    await handle.writeFile(content, "utf-8");
    await handle.datasync();
}

// Pseudo-filesystems are not disk-view mounts: granting /proc chains to environ/maps, /sys to
// kernel knobs, /dev to device nodes. Excluded by fstype and by mountpoint (bind mounts);
// tmpfs/overlay/fuse/network mounts stay grantable (real files).
const PSEUDO_FSTYPES = new Set([
    "proc",
    "sysfs",
    "devtmpfs",
    "devpts",
    "cgroup",
    "cgroup2",
    "mqueue",
    "debugfs",
    "tracefs",
    "securityfs",
    "pstore",
    "bpf",
    "configfs",
    "fusectl",
    "hugetlbfs",
    "autofs",
    "binfmt_misc",
    "efivarfs",
    "rpc_pipefs",
    "nfsd",
    "selinuxfs",
    "smackfs",
    "nsfs",
]);
const PSEUDO_MOUNT_PREFIXES = ["/proc", "/sys", "/dev", "/run/credentials"];

export function parseLinuxMountRoots(mountsText: string): string[] {
    const roots: string[] = [];
    for (const line of mountsText.split("\n")) {
        const fields = line.split(" ");
        const mountPoint = fields[1];
        const fstype = fields[2];
        if (!mountPoint || !fstype) continue;
        // /proc/mounts octal-escapes space/tab/newline/backslash.
        const unescaped = mountPoint.replace(/\\(040|011|012|134)/g, (match) =>
            match === "\\040" ? " " : match === "\\011" ? "\t" : match === "\\012" ? "\n" : "\\"
        );
        if (!unescaped.startsWith("/")) continue;
        if (PSEUDO_FSTYPES.has(fstype)) continue;
        if (PSEUDO_MOUNT_PREFIXES.some((prefix) => unescaped === prefix || unescaped.startsWith(`${prefix}/`))) {
            continue;
        }
        roots.push(unescaped);
    }
    return roots;
}

// Mount-root refresh: TTL cache, one shared in-flight probe, hard timeout (unit-testable with a
// hanging probe). A hung win32 stat/darwin /Volumes entry otherwise wedges every fs call, since
// callers await refresh before grant/list/exists. On timeout previous roots stay, late results
// are discarded, TTL runs from completion (start-based re-probed 0.5s later, stacking hangs),
// and no new probe starts while a timed-out one is still pending — up to the latch cap, so a
// probe that never settles cannot stop refresh for the rest of the session.
interface MountRootRefresherOptions {
    probe: () => Promise<string[]>;
    apply: (roots: string[]) => void;
    onError: (err: unknown) => void;
    timeoutMs?: number;
    ttlMs?: number;
    // Cap on how long a never-settling probe may block refresh.
    latchMs?: number;
}

export function createMountRootRefresher(options: MountRootRefresherOptions): () => Promise<void> {
    const timeoutMs = options.timeoutMs ?? 2500;
    const ttlMs = options.ttlMs ?? 3000;
    const latchMs = options.latchMs ?? 5 * 60 * 1000;
    let refreshedAt = 0;
    let inFlight: Promise<void> | null = null;
    // The underlying probe outlives its timeout race; this
    // tracks it so hung stats cannot pile up one per TTL. The
    // latch is capped, though: a probe that never settles (dead
    // drive stat) must not stop mount refresh for the rest of
    // the session, so past latchMs a fresh probe may start.
    // Generation-tagged so the abandoned probe settling late
    // cannot clear the new probe's latch.
    let probePendingSince = 0;
    let probeGeneration = 0;
    return function refreshMountRoots(): Promise<void> {
        if (inFlight) return inFlight;
        if (probePendingSince && Date.now() - probePendingSince < latchMs) return Promise.resolve();
        if (Date.now() - refreshedAt < ttlMs) return Promise.resolve();
        const timedOut = Symbol("mount-probe-timeout");
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<typeof timedOut>((resolve) => {
            timer = setTimeout(() => resolve(timedOut), timeoutMs);
            timer.unref?.();
        });
        const generation = ++probeGeneration;
        probePendingSince = Date.now();
        // A synchronous throw must take the rejection path below, not escape with
        // the latch held (every later refresh would silently no-op until the cap).
        let probe: Promise<string[]>;
        try {
            probe = options.probe();
        } catch (err) {
            probe = Promise.reject(err);
        }
        const settleProbe = (): void => {
            if (probeGeneration === generation) probePendingSince = 0;
        };
        probe.then(settleProbe, settleProbe);
        inFlight = Promise.race([probe, timeout])
            .then((roots) => {
                if (roots === timedOut) {
                    options.onError(new Error(`mount root probe timed out after ${timeoutMs}ms`));
                    return;
                }
                options.apply(roots);
            })
            .catch((err: unknown) => {
                // Keep the previous roots; the next call past the
                // TTL retries. A failed probe must not fail the
                // grant/list/exists call that triggered it.
                options.onError(err);
            })
            .finally(() => {
                clearTimeout(timer);
                inFlight = null;
                refreshedAt = Date.now();
            });
        return inFlight;
    };
}

// refreshMountRoots runs per grantMount/listDir/exists, re-reading /proc/mounts (or 26 drive
// stats / /Volumes). TTL-cached: a just-removed mount staying known <=3s grants nothing alone
// (grantMount still confirms, listing fails). Probes are async so a hung drive cannot block
// main; concurrent callers share one probe, hard-capped by the refresher timeout.
async function probeMountRoots(): Promise<string[]> {
    if (process.platform === "win32") {
        const letters = Array.from({ length: 26 }, (_, i) => `${String.fromCharCode(65 + i)}:\\`);
        const present = await Promise.all(
            letters.map(async (drive) => {
                try {
                    await fs.promises.stat(drive);
                    return drive;
                } catch {
                    return null;
                }
            })
        );
        return present.filter((drive) => drive !== null);
    }
    if (process.platform === "darwin") {
        // No /proc/mounts on macOS: root + /Volumes/*, probed async into pure darwinMountRoots via
        // lookup callbacks (behaviour unchanged). Failed stat = not-a-directory; failed realpath
        // rethrows into darwinMountRoots' fallback, exactly as the sync callbacks behaved.
        let names: string[] | null = null;
        try {
            names = await fs.promises.readdir("/Volumes");
        } catch {
            names = null;
        }
        const isDirectory = new Map<string, boolean>();
        const realPaths = new Map<string, string>();
        if (names !== null) {
            await Promise.all(
                names.map(async (name) => {
                    const volumePath = `/Volumes/${name}`;
                    try {
                        const stat = await fs.promises.stat(volumePath);
                        isDirectory.set(volumePath, stat.isDirectory());
                        if (stat.isDirectory()) {
                            realPaths.set(volumePath, await fs.promises.realpath(volumePath));
                        }
                    } catch {
                        if (!isDirectory.has(volumePath)) isDirectory.set(volumePath, false);
                    }
                })
            );
        }
        return darwinMountRoots(
            () => {
                if (names === null) throw new Error("/Volumes unreadable");
                return names;
            },
            (volumePath) => isDirectory.get(volumePath) === true,
            (volumePath) => {
                const realPath = realPaths.get(volumePath);
                if (realPath === undefined) throw new Error(`realpath failed: ${volumePath}`);
                return realPath;
            }
        );
    }
    try {
        return parseLinuxMountRoots(readFileCappedSync("/proc/mounts", 4 * 1024 * 1024).toString("utf-8"));
    } catch {
        return ["/"];
    }
}

// Bounded lstat fan-out: unbounded Promise.all queues 20000 syscalls at once. 256 measured
// same as unbounded on 20000 files (~90-110ms); 64 was 2-3x slower.
const LIST_LSTAT_CONCURRENCY = 256;
const MAX_TEXT_FILE_BYTES = 10 * 1024 * 1024;
const MAX_BINARY_FILE_BYTES = 256 * 1024 * 1024;

// Coalescing key for confirm dialogs: hash of the exact operation
// (never shown), so a double-invoked identical operation shares one
// dialog while different content under the same detail does not.
function confirmContentKey(...parts: string[]): string {
    const hash = crypto.createHash("sha256");
    for (const part of parts) hash.update(`${part.length}\0`).update(part);
    return hash.digest("hex");
}

// Bounded head preview of the new content for the write-confirm
// dialog: path+size alone did not show what Allow approves. The
// SHA-256 beside it covers the whole content, so the preview can
// stay short; secret-looking assignment values are masked like
// confirmPolicy's env diff (the dialog is not a shoulder-surfing
// surface). The assembled detail still passes ConfirmQueue's
// size cap, which fails closed instead of truncating.
const WRITE_PREVIEW_MAX_LINES = 20;
const WRITE_PREVIEW_MAX_CHARS = 1200;
const SECRET_ASSIGNMENT =
    /^([^=:\n]*(?:key|token|secret|pass|credential|auth|private|cookie|session)[^=:\n]*[=:]\s*)\S.*$/i;

function writeContentPreview(content: string): string {
    const lines = content.split("\n");
    const shown: string[] = [];
    let chars = 0;
    for (const rawLine of lines.slice(0, WRITE_PREVIEW_MAX_LINES)) {
        const line = rawLine.replace(/\r$/, "").replace(SECRET_ASSIGNMENT, "$1(masked)");
        const sanitized = sanitizeConfirmText(line);
        if (chars + sanitized.length > WRITE_PREVIEW_MAX_CHARS) {
            shown.push(`${sanitized.slice(0, Math.max(0, WRITE_PREVIEW_MAX_CHARS - chars))}…`);
            chars = WRITE_PREVIEW_MAX_CHARS;
            break;
        }
        shown.push(sanitized);
        chars += sanitized.length + 1;
    }
    const truncated = lines.length > shown.length || chars >= WRITE_PREVIEW_MAX_CHARS;
    return [
        `New content preview (first ${shown.length} of ${lines.length} lines):`,
        ...shown,
        ...(truncated ? ["… (preview truncated; SHA-256 below covers the full content)"] : []),
    ].join("\n");
}

type FsWriteDeps = Pick<BootContext, "fsCaps" | "requireAbsolutePath" | "reject" | "confirmInMain" | "log">;

// Per-file save mutex: concurrent saves to one file serialize
// their write phase (writeEditorFileLocked), so neither sees
// the other's half-renamed state, spuriously rejects as
// "changed", or leaves the recorded identity naming a
// superseded inode. Validation/confirmation stay outside the
// lock: identical double-invokes still coalesce into one
// dialog, and a held dialog for one file blocks no other save.
const editorSaveChains = new Map<string, Promise<void>>();

// Mutex keys for one save: the normalized spelled path
// (case-folded where the filesystem is case-insensitive, so
// Note.txt/note.txt and dir/../note.txt spellings share a
// chain) plus dev:ino when the file exists (hardlink/symlink
// aliases under different names share a chain). Both keys are
// claimed: a save-after-delete (no inode yet) still serializes
// against a following save that already sees the recreated
// inode, via the path key they share.
function editorSaveKeys(resolved: string, beforeStat: fs.Stats | null): string[] {
    const normalized = path.resolve(resolved);
    const folded =
        process.platform === "win32" || process.platform === "darwin" ? normalized.toLowerCase() : normalized;
    const keys = [`path:${folded}`];
    if (beforeStat && beforeStat.ino) keys.push(`ino:${beforeStat.dev}:${beforeStat.ino}`);
    return keys;
}

function serializeEditorSave<T>(keys: string[], run: () => Promise<T>): Promise<T> {
    const previous = keys.map((key) => editorSaveChains.get(key) ?? Promise.resolve());
    const result = Promise.all(previous).then(run, run);
    const tail = result.then(
        () => {},
        () => {}
    );
    for (const key of keys) editorSaveChains.set(key, tail);
    void tail.then(() => {
        for (const key of keys) {
            if (editorSaveChains.get(key) === tail) editorSaveChains.delete(key);
        }
    });
    return result;
}

async function writeEditorFile(deps: FsWriteDeps, targetPath: unknown, content: unknown): Promise<boolean> {
    const { fsCaps, requireAbsolutePath, reject, confirmInMain } = deps;
    const resolved = requireAbsolutePath(targetPath, "writeFile path");
    if (typeof content !== "string") reject("writeFile content must be a string");
    if (Buffer.byteLength(content as string, "utf-8") > MAX_TEXT_FILE_BYTES) {
        reject(`writeFile denied: content is larger than ${MAX_TEXT_FILE_BYTES} bytes`);
    }
    if (!fsCaps.canWrite(resolved)) {
        reject("writeFile denied: only a file previously opened in the editor can be saved");
    }
    // Confirm covers config/persistence targets and hardlinked files
    // (nlink > 1 writes through the inode, so every other name for
    // the file — possibly a credential path this name cannot see —
    // changes too). The dialog shows the real target (parent chain
    // resolved), old -> new size, a bounded preview of the new
    // content and its SHA-256, so Allow covers identified bytes.
    const beforeStat = await fs.promises.stat(resolved).catch(() => null);
    const hardlinked = (beforeStat?.nlink ?? 1) > 1;
    const configTarget = fsCaps.requiresWriteConfirmation(resolved);
    // Exact name count the dialog shows (1 when no dialog): a
    // hardlink name gained or lost while confirming is a
    // different write than the one approved, re-checked below.
    const expectedNlink = beforeStat?.nlink ?? null;
    if (configTarget || hardlinked) {
        const realTarget = fsCaps.resolveWriteTarget(resolved);
        const newBytes = Buffer.byteLength(content as string, "utf-8");
        const detail = [
            sanitizeConfirmText(resolved),
            ...(realTarget !== resolved ? [`Resolves to: ${sanitizeConfirmText(realTarget)}`] : []),
            ...(hardlinked ? [`Hardlink: this file has ${beforeStat!.nlink} names; writing changes all of them.`] : []),
            beforeStat ? `Overwrite: ${beforeStat.size} bytes -> ${newBytes} bytes` : `New file: ${newBytes} bytes`,
            `SHA-256 (new content): ${crypto
                .createHash("sha256")
                .update(content as string)
                .digest("hex")}`,
            writeContentPreview(content as string),
        ].join("\n");
        const confirmation = await confirmInMain(
            configTarget ? "Allow writing this config file?" : "Allow writing this hardlinked file?",
            detail,
            confirmContentKey(
                "writeFile",
                resolved,
                realTarget,
                content as string,
                beforeStat ? `${beforeStat.dev}:${beforeStat.ino}:${beforeStat.nlink}` : "new"
            )
        );
        if (!confirmation.allowed) reject(confirmRefusalMessage("writeFile", confirmation));
    }
    // Re-validate immediately before writing: the confirmation
    // dialog (or any await above) is a window where the path
    // could be swapped for a different file, gain a hardlink name
    // the dialog never mentioned, or become a config target.
    if (!fsCaps.canWrite(resolved)) {
        reject("writeFile denied: file changed since it was opened in the editor");
    }
    if (!configTarget && fsCaps.requiresWriteConfirmation(resolved)) {
        reject("writeFile denied: file changed since it was opened in the editor");
    }
    return serializeEditorSave(editorSaveKeys(resolved, beforeStat), () =>
        writeEditorFileLocked(deps, resolved, content as string, expectedNlink)
    );
}

// Write phase of an editor save, serialized per file (see
// serializeEditorSave): identity checks below therefore judge
// the file as the previous save left it, recorded identity
// included, never a concurrent save's intermediate state.
async function writeEditorFileLocked(
    deps: FsWriteDeps,
    resolved: string,
    content: string,
    expectedNlink: number | null
): Promise<boolean> {
    const { fsCaps, reject } = deps;
    let writtenIdentity: { dev: number; ino: number; mode?: number } | undefined;
    // Opened handle pins the recorded inode: swap after open cannot redirect a handle write, swap
    // before open fails identity check. Rename path re-checks identity just before renaming, so
    // only a swap inside that final window could be clobbered (unavoidable without renameat2).
    const lstat = await fs.promises.lstat(resolved).catch((err) => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
    });
    if (lstat === null) {
        // Save-after-delete: recreate only while canWrite allows. Temp + link() appears atomically and
        // fails EEXIST if something reappeared (rename would clobber); no-hardlink filesystems fall
        // back to exclusive create.
        if (!fsCaps.canWrite(resolved)) {
            reject("writeFile denied: file changed since it was opened in the editor");
        }
        // Recreate with the mode recorded at read time; unknown
        // mode recreates owner-only, never umask-loose.
        const recreateMode = fsCaps.recordedMode(resolved) ?? 0o600;
        let tmp: string | null = null;
        try {
            tmp = await writeTempFile(resolved, content, { mode: recreateMode });
            const tmpStat = await fs.promises.stat(tmp);
            writtenIdentity = { dev: tmpStat.dev, ino: tmpStat.ino, mode: tmpStat.mode };
            await fs.promises.link(tmp, resolved);
            await fsyncParentDir(resolved);
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === "EEXIST") {
                reject("writeFile denied: file changed since it was opened in the editor");
            }
            if (code !== "EPERM" && code !== "EXDEV" && code !== "EOPNOTSUPP" && code !== "ENOTSUP") throw err;
            // Exclusive create fails rather than following a swapped-in path, so the lstat race cannot
            // redirect the write.
            // codeql[js/file-system-race]
            const handle = await fs.promises.open(resolved, "wx", 0o600);
            try {
                const created = await handle.stat();
                writtenIdentity = { dev: created.dev, ino: created.ino, mode: recreateMode };
                await writeThroughHandle(handle, content);
                await handle.chmod(recreateMode);
            } finally {
                // Close failure after the content landed must not
                // report the save as failed (see closeHandle below).
                await handle
                    .close()
                    .catch((err) =>
                        deps.log.warn(
                            `Editor save: closing recreated file failed: ${err instanceof Error ? err.message : String(err)}`
                        )
                    );
            }
        } finally {
            if (tmp) await fs.promises.unlink(tmp).catch(() => {});
        }
    } else {
        // Handle identity checked against the recorded inode right after open: swap before open fails,
        // swap after cannot redirect handle writes.
        // codeql[js/file-system-race]
        const handle = await fs.promises.open(resolved, OPEN_READ_WRITE);
        // Close the handle before renaming over the target: on Windows an open handle without
        // FILE_SHARE_DELETE makes rename-over fail with a sharing violation. Close exactly once.
        let handleClosed = false;
        // Log-only: once the write/rename has landed, a close
        // failure (NFS flush, dying fd) must not turn the save
        // into a reported failure or skip the identity record
        // below — the next save would then refuse the file this
        // save just wrote. Before the rename, a still-open handle
        // surfaces as the rename's own sharing error instead.
        const closeHandle = async (): Promise<void> => {
            if (handleClosed) return;
            handleClosed = true;
            await handle
                .close()
                .catch((err) =>
                    deps.log.warn(
                        `Editor save: closing file failed: ${err instanceof Error ? err.message : String(err)}`
                    )
                );
        };
        try {
            const stat = await handle.stat();
            if (!fsCaps.matchesRecordedIdentity(resolved, stat)) {
                reject("writeFile denied: file changed since it was opened in the editor");
            }
            // expectedNlink null = file missing at validation; it
            // exists now with the recorded identity, so it is the
            // file a serialized save just recreated (an external
            // recreation would carry a different inode and fail
            // the identity check above), not a change to refuse.
            if (expectedNlink === null) expectedNlink = stat.nlink;
            if (stat.nlink !== expectedNlink) {
                reject("writeFile denied: file changed since it was opened in the editor");
            }
            writtenIdentity = { dev: stat.dev, ino: stat.ino, mode: stat.mode };
            const preserveInode =
                lstat.isSymbolicLink() ||
                stat.nlink > 1 ||
                (typeof process.getuid === "function" && stat.uid !== process.getuid());
            if (preserveInode) {
                await writeThroughHandle(handle, content);
            } else {
                let tmp: string | null = null;
                try {
                    // Full 0o7777: setuid/setgid/sticky survive the
                    // rename. Safe here because the rename path only
                    // runs for the user's own single-link file (other
                    // owners keep the pinned-handle write), the temp
                    // is chmodded only after its content is complete,
                    // and an executable target already confirmed.
                    // Dropping the bits silently broke setuid helpers.
                    tmp = await writeTempFile(resolved, content, { mode: stat.mode & 0o7777 });
                } catch (err) {
                    const code = (err as NodeJS.ErrnoException).code;
                    // Directory not writable but file is: rename impossible, pinned handle write is the only save.
                    // Other failures (ENOSPC etc.) must not fall back — truncating first loses old content for a
                    // write that may not fit.
                    if (code !== "EACCES" && code !== "EPERM" && code !== "EROFS") throw err;
                    await writeThroughHandle(handle, content);
                }
                if (tmp) {
                    try {
                        const tmpStat = await fs.promises.stat(tmp);
                        writtenIdentity = { dev: tmpStat.dev, ino: tmpStat.ino, mode: tmpStat.mode };
                        // Identity re-check at rename moment: a swap since the temp write began must not be clobbered.
                        // Handle closes (Windows sharing) and identity re-checks once more immediately before rename,
                        // so closing does not widen the check->rename window beyond the stat that follows.
                        const assertUnchanged = async (): Promise<void> => {
                            const current = await fs.promises.stat(resolved).catch(() => null);
                            if (
                                !current ||
                                current.nlink !== expectedNlink ||
                                !fsCaps.canWrite(resolved) ||
                                !fsCaps.matchesRecordedIdentity(resolved, current)
                            ) {
                                reject("writeFile denied: file changed since it was opened in the editor");
                            }
                        };
                        await assertUnchanged();
                        await closeHandle();
                        await assertUnchanged();
                        await renameWithRetry(tmp, resolved);
                        tmp = null;
                        await fsyncParentDir(resolved);
                    } finally {
                        if (tmp) await fs.promises.unlink(tmp).catch(() => {});
                    }
                }
            }
        } finally {
            await closeHandle();
        }
    }
    // Refresh the pinned identity: rename/recreate produced a
    // new inode, and the next save must match the file just
    // saved. Identity is the written handle/temp's, not a fresh
    // path stat a post-write swap could redirect.
    fsCaps.recordRead(resolved, writtenIdentity);
    return true;
}

// Handler deps: the ctx fields fs handlers use, plus the mount refresher registerFsBridge
// creates. Handlers are module-level so registerFsBridge is only the registration list.
type FsDeps = Pick<
    BootContext,
    "fsCaps" | "requireAbsolutePath" | "reject" | "confirmInMain" | "log" | "pushToRenderer"
> & { refreshMountRoots: () => Promise<void> };

async function grantMount(deps: FsDeps, dirPath: unknown): Promise<boolean> {
    const { fsCaps, requireAbsolutePath, reject, confirmInMain, refreshMountRoots } = deps;
    const resolved = requireAbsolutePath(dirPath, "grantMount dirPath");
    await refreshMountRoots();
    // The bridge call carries no proof of a disk-view click, so granting a mount not covered by a
    // root needs the main-side dialog. Disk view still works: pick mount -> Allow -> granted.
    const verdict = fsCaps.mountGrantVerdict(resolved);
    if (!verdict.known) {
        reject("grantMount denied: not a known mount root");
    }
    // UNC share root: no network touch before the dialog — a
    // pre-confirm probe is an SMB connection (NTLM leak) to a
    // renderer-chosen server. The async probe runs after Allow
    // below, with a hard timeout so a dead share cannot hang main.
    // NOT verified on real Windows.
    const uncShare = process.platform === "win32" && isUncShareRoot(resolved);
    // A symlinked mount (/Volumes/<name> -> real volume) must
    // show what the grant actually covers, not just the alias.
    // UNC shows the canonical share root, whatever spelling
    // (\\?\UNC\..., GLOBALROOT\Mup\...) requested it, so the
    // dialog names the server/share being granted.
    let realResolved = uncShare ? (canonicalUncPath(resolved) ?? path.resolve(resolved)) : resolved;
    if (!uncShare) {
        try {
            realResolved = canonicalRealpathSync(resolved);
        } catch {
            // Keep the spelled path; grantMount re-checks anyway.
        }
    }
    if (verdict.needsConfirmation) {
        const confirmation = await confirmInMain(
            "Allow browsing this mount?",
            `The UI requested filesystem access to ${sanitizeConfirmText(resolved)}${
                realResolved !== resolved ? ` (resolves to ${sanitizeConfirmText(realResolved)})` : ""
            }. Entries you open there become readable in the file browser.`,
            confirmContentKey("grantMount", resolved, realResolved)
        );
        if (!confirmation.allowed) reject(confirmRefusalMessage("grantMount", confirmation));
        if (uncShare) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const reachable = await Promise.race([
                fs.promises.stat(resolved).then(
                    (stat) => stat.isDirectory(),
                    () => false
                ),
                new Promise<boolean>((resolve) => {
                    timer = setTimeout(() => resolve(false), 2500);
                    timer.unref?.();
                }),
            ]).finally(() => clearTimeout(timer));
            if (!reachable) reject("grantMount denied: network share is not reachable");
        }
    }
    // The dialog is a swap window: a symlink repointed at another
    // mount while it was open must not inherit this approval.
    // grantMount re-checks the pinned real target at grant time.
    let realAfter = uncShare ? (canonicalUncPath(resolved) ?? path.resolve(resolved)) : resolved;
    if (!uncShare) {
        try {
            realAfter = canonicalRealpathSync(resolved);
        } catch {
            // Keep the spelled path; the comparison below decides.
        }
    }
    if (realAfter !== realResolved) {
        reject("grantMount denied: mount changed while confirming");
    }
    if (!fsCaps.grantMount(resolved, true, realResolved)) {
        reject("grantMount denied: not a known mount root");
    }
    return true;
}

// Fan-out gate for one symlink/junction, judged on the readlink
// spelling alone: stat/realpath through a link to an ungranted
// UNC share is an SMB connection before any confirm, and through
// a sensitive-named target touches what recording would refuse.
// Relative targets resolve against the link's dir (spelled, not
// realpath'd); a UNC-spelled target is judged as spelled.
export function linkTargetMustNotTouch(
    fsCaps: Pick<BootContext["fsCaps"], "isSpelledOnlyPath" | "isSensitiveSpelling">,
    linkPath: string,
    target: string
): boolean {
    const judged = canonicalUncPath(target) !== null ? target : path.resolve(path.dirname(linkPath), target);
    return fsCaps.isSpelledOnlyPath(judged) || fsCaps.isSensitiveSpelling(judged);
}

async function listDir(deps: FsDeps, dirPath: unknown) {
    const { fsCaps, requireAbsolutePath, reject, refreshMountRoots } = deps;
    const resolved = requireAbsolutePath(dirPath, "listDir dirPath");
    await refreshMountRoots();
    const verdict = fsCaps.canList(resolved);
    if (!verdict.ok) reject("listDir denied: directory was not opened in the file browser");
    // Pin the real dir before reading: if the path is swapped for
    // another directory mid-listing, the contents read must not be
    // returned (or recorded) under this name — re-checked below.
    // The recording pin is captured in FsCapabilities' canonical
    // sync form: the async realpath spelling (8.3-expanded on
    // Windows) need not string-match the sync form recording
    // re-derives, which refused unchanged dirs under RUNNER~1.
    const realBefore = await fs.promises.realpath(resolved).catch(() => null);
    // Granted listings only: a display-only ancestor may be an
    // ungranted UNC spelling a sync realpath must not touch.
    let pinReal: string | null = null;
    if (verdict.grant) {
        try {
            pinReal = canonicalRealpathSync(resolved);
        } catch {
            pinReal = null;
        }
    }
    // Sequential opendir read with the cap applied as entries
    // arrive: readdir materialized the whole directory (unbounded)
    // before the 20000 cap could reject it.
    const entries: fs.Dirent[] = [];
    const dirHandle = await fs.promises.opendir(resolved);
    try {
        for await (const entry of dirHandle) {
            entries.push(entry);
            if (entries.length > MAX_LIST_ENTRIES) {
                reject(`listDir denied: directory has more than ${MAX_LIST_ENTRIES} entries`);
            }
        }
    } finally {
        await dirHandle.close().catch(() => {});
    }
    // Internal entries carry path + realpath hints for capability
    // recording; the payload drops them (every entry is a direct
    // child, renderer rebuilds dirpath + name — path duplicated
    // the dir prefix per entry, ~0.9MiB JSON at the 20000 cap).
    type ListDirEntry =
        | { name: string; path: string; lstatFailed: true }
        | {
              name: string;
              path: string;
              isDirectory: boolean;
              isFile: boolean;
              isSymbolicLink: boolean;
              targetIsDirectory: boolean;
              size: number;
              mtimeMs: number;
              realPath?: string;
              targetMissing?: boolean;
              targetUntouched?: boolean;
          };
    const out = new Array<ListDirEntry>(entries.length);
    let nextIndex = 0;
    await Promise.all(
        Array.from({ length: Math.min(LIST_LSTAT_CONCURRENCY, entries.length) }, async () => {
            for (let i = nextIndex++; i < entries.length; i = nextIndex++) {
                const entry = entries[i];
                if (!entry) continue;
                const full = path.join(resolved, entry.name);
                let lstat;
                try {
                    lstat = await fs.promises.lstat(full);
                } catch {
                    out[i] = { name: entry.name, path: full, lstatFailed: true };
                    continue;
                }
                let targetIsDirectory = false;
                let targetIsFile = false;
                let realPath: string | undefined;
                let targetMissing = false;
                let targetUntouched = false;
                // Kind from the lstat just fetched, not the
                // Dirent type bits: DT_UNKNOWN filesystems report
                // every Dirent predicate false, which classified
                // the whole listing as "other".
                if (lstat.isSymbolicLink()) {
                    // Judge the link spelling before touching the
                    // target: stat/realpath through a link planted
                    // in a browsed (or display-only ancestor) dir
                    // to an ungranted UNC share connects to that
                    // server before recording could refuse it, and
                    // a sensitive-named target needs no touch to
                    // refuse. Untouched links display as links and
                    // are never recorded. A failed readlink (swap
                    // mid-listing) is untouched too: the name may
                    // no longer be the link the Dirent described.
                    const linkTarget = await fs.promises.readlink(full).catch(() => null);
                    if (linkTarget === null || linkTargetMustNotTouch(fsCaps, full, linkTarget)) {
                        targetUntouched = true;
                    } else {
                        // stat + realpath in the async fan-out: recording
                        // 20000 symlinks sync-realpath'd in main cost
                        // ~360ms; the hint makes recording pure CPU.
                        const [targetStat, targetReal] = await Promise.allSettled([
                            fs.promises.stat(full),
                            fs.promises.realpath(full),
                        ]);
                        if (targetStat.status === "fulfilled") {
                            targetIsDirectory = targetStat.value.isDirectory();
                            targetIsFile = targetStat.value.isFile();
                        }
                        if (targetReal.status === "fulfilled") {
                            realPath = targetReal.value;
                        } else if ((targetReal.reason as NodeJS.ErrnoException)?.code === "ENOENT") {
                            // Dangling: recording keeps the link's own
                            // real location (dirReal + name). Other
                            // errors (ELOOP/EACCES) leave no hint, so
                            // recording re-derives it.
                            targetMissing = true;
                        }
                    }
                }
                out[i] = {
                    name: entry.name,
                    path: full,
                    isDirectory: lstat.isDirectory(),
                    isFile: lstat.isFile() || targetIsFile,
                    isSymbolicLink: lstat.isSymbolicLink(),
                    targetIsDirectory,
                    size: lstat.size,
                    mtimeMs: lstat.mtimeMs,
                    ...(realPath !== undefined ? { realPath } : {}),
                    ...(targetMissing ? { targetMissing } : {}),
                    ...(targetUntouched ? { targetUntouched } : {}),
                };
            }
        })
    );
    // Swapped during the fan-out: these names/sizes belong to a
    // directory the verdict never covered — return nothing and
    // record nothing, rather than listing first and refusing the
    // capability record afterwards.
    const realAfter = await fs.promises.realpath(resolved).catch(() => null);
    const verdictAfter = fsCaps.canList(resolved);
    if (realAfter !== realBefore || !verdictAfter.ok || verdictAfter.grant !== verdict.grant) {
        reject("listDir denied: directory changed while listing");
    }
    // Awaited: capability recording must finish before the
    // renderer can click/read what the listing displays. Pinned
    // to pinReal: a swap after the check above (incl. while
    // queued behind another recording) records nothing and the
    // listing is refused, not shown unrecorded.
    if (verdict.grant && (realBefore === null || pinReal === null)) {
        reject("listDir denied: directory changed while listing");
    }
    const recorded = await fsCaps.recordListingChunked(resolved, out, verdict.grant, pinReal ?? undefined);
    if (verdict.grant && !recorded) {
        reject("listDir denied: directory changed while listing");
    }
    // Ancestor (display-only) listings leak no sizes/mtimes.
    if (!verdict.grant) return displayOnlyEntries(out);
    // Wire form: kind bits instead of four booleans (see
    // FS_ENTRY_KIND); targetIsDirectory stays main-side for
    // capability recording, the renderer never read it.
    return out.map((entry) =>
        "lstatFailed" in entry
            ? { name: entry.name, kind: FS_ENTRY_KIND.lstatFailed }
            : {
                  name: entry.name,
                  kind:
                      (entry.isDirectory ? FS_ENTRY_KIND.directory : 0) |
                      (entry.isFile ? FS_ENTRY_KIND.file : 0) |
                      (entry.isSymbolicLink ? FS_ENTRY_KIND.symlink : 0),
                  size: entry.size,
                  mtimeMs: entry.mtimeMs,
              }
    );
}

// One watched directory at a time; watch/unwatch share the watcher handle.
function createFsWatcher(deps: FsDeps): { watchDir: (dirPath: unknown) => boolean; unwatch: () => boolean } {
    let fsWatcher: FSWatcher | null = null;
    // Coalesce change pushes: a burst (build output, git checkout)
    // is one renderer refresh, not one RPC message per file event.
    let pushTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingPush: [string, string | null] | null = null;
    const cancelPush = (): void => {
        if (pushTimer) clearTimeout(pushTimer);
        pushTimer = null;
        pendingPush = null;
    };
    const queuePush = (eventType: string, filename: string | null): void => {
        pendingPush = [eventType, filename];
        if (pushTimer) return;
        pushTimer = setTimeout(() => {
            pushTimer = null;
            if (pendingPush) deps.pushToRenderer("edex:fs:changed", pendingPush[0], pendingPush[1]);
            pendingPush = null;
        }, 100);
        pushTimer.unref?.();
    };
    return {
        watchDir: (dirPath: unknown): boolean => {
            const { fsCaps, requireAbsolutePath, reject } = deps;
            const resolved = requireAbsolutePath(dirPath, "watchDir dirPath");
            if (!fsCaps.canWatch(resolved)) reject("watchDir denied: directory was not opened in the file browser");
            // Create the new watcher first: if fs.watch throws, the
            // existing watch must survive, not be closed already.
            const watcher = fs.watch(resolved, (eventType, filename) => {
                if (fsWatcher === watcher) {
                    queuePush(eventType, filename ? String(filename).slice(0, 512) : null);
                }
            });
            const previous = fsWatcher;
            fsWatcher = watcher;
            cancelPush();
            if (previous) {
                try {
                    previous.close();
                } catch {
                    // Already closed.
                }
            }
            // A deleted/renamed watched dir emits 'error'; without a listener that crashes main. Notify the
            // renderer (re-lists next tick) and drop the watcher. Capture this instance: an error from a
            // just-replaced watcher must not close its replacement.
            watcher.on("error", (err) => {
                deps.log.warn(`Filesystem watcher error: ${err.message}`);
                try {
                    watcher.close();
                } catch {
                    // Already closed.
                }
                if (fsWatcher === watcher) {
                    fsWatcher = null;
                    cancelPush();
                    deps.pushToRenderer("edex:fs:changed", "rename", null);
                }
            });
            return true;
        },
        unwatch: (): boolean => {
            cancelPush();
            if (fsWatcher) {
                try {
                    fsWatcher.close();
                } catch {
                    // Already closed.
                }
                fsWatcher = null;
            }
            return true;
        },
    };
}

async function exists(deps: FsDeps, targetPath: unknown): Promise<boolean> {
    const { fsCaps, requireAbsolutePath, refreshMountRoots } = deps;
    const resolved = requireAbsolutePath(targetPath, "exists path");
    await refreshMountRoots();
    if (!fsCaps.canExists(resolved)) return false;
    try {
        await fs.promises.access(resolved);
        return true;
    } catch {
        return false;
    }
}

// A hardlinked file's other names are invisible from this path: one
// may be a credential/protected path the sensitive-name checks would
// have denied. Reading (or serving) it therefore confirms explicitly,
// like writing it does. Ordinary single-link files never prompt.
// The dialog is a window where another name can appear, so the
// handle's nlink is re-checked afterwards (write side does the
// same): a name count the dialog never showed refuses the read.
// The coalescing key carries dev+ino+nlink, so approval for one
// inode never coalesces with a different file at the same path.
async function confirmHardlinkRead(
    deps: FsDeps,
    resolved: string,
    handle: FileHandle,
    stat: fs.Stats,
    operation: string
): Promise<void> {
    if (stat.nlink > 1) {
        const confirmation = await deps.confirmInMain(
            "Allow reading this hardlinked file?",
            `${sanitizeConfirmText(resolved)}\nHardlink: this file has ${stat.nlink} names; another name may be a credential or protected file.`,
            confirmContentKey("hardlinkRead", operation, resolved, `${stat.dev}:${stat.ino}:${stat.nlink}`)
        );
        if (!confirmation.allowed) deps.reject(confirmRefusalMessage(operation, confirmation));
    }
    const after = await handle.stat();
    if (after.nlink !== stat.nlink) {
        deps.reject(`${operation} denied: file changed while confirming`);
    }
}

async function readCappedFile(
    deps: FsDeps,
    resolved: string,
    maxBytes: number,
    encoding: "utf-8" | "ascii" | "latin1" | null
): Promise<{ data: string | Buffer; identity: { dev: number; ino: number; mode: number } }> {
    const { fsCaps, reject } = deps;
    // Stat and read through one handle: a swap between separate stat/readFile could serve a
    // different file than size-checked. Identity also checked against the listed entry, so a swap
    // between canRead and open cannot serve a different inode under the listed name.
    const handle = await fs.promises.open(resolved, OPEN_READ);
    try {
        const stat = await handle.stat();
        if (!stat.isFile()) reject("readFile denied: not a regular file");
        if (!fsCaps.matchesListedIdentity(resolved, stat)) {
            reject("readFile denied: file changed since it was listed in the file browser");
        }
        if (stat.size > maxBytes) reject(`readFile denied: file is larger than ${maxBytes} bytes`);
        await confirmHardlinkRead(deps, resolved, handle, stat, "readFile");
        // Read with the cap enforced as bytes arrive: a file growing
        // after the stat (append during the dialog above, say) must
        // not be buffered past maxBytes by a whole-file read.
        const chunks: Buffer[] = [];
        let total = 0;
        for (;;) {
            const chunk = Buffer.alloc(Math.min(1024 * 1024, maxBytes + 1 - total));
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
            if (bytesRead === 0) break;
            total += bytesRead;
            if (total > maxBytes) reject(`readFile denied: file is larger than ${maxBytes} bytes`);
            chunks.push(chunk.subarray(0, bytesRead));
        }
        const buffer = Buffer.concat(chunks, total);
        const data = encoding ? buffer.toString(encoding) : buffer;
        return { data, identity: { dev: stat.dev, ino: stat.ino, mode: stat.mode } };
    } finally {
        await handle.close();
    }
}

async function readFile(deps: FsDeps, targetPath: unknown, encoding: unknown) {
    const { fsCaps, requireAbsolutePath, reject } = deps;
    const resolved = requireAbsolutePath(targetPath, "readFile path");
    const enc = encoding === undefined ? "utf-8" : encoding;
    if (enc !== "utf-8" && enc !== "ascii" && enc !== "latin1")
        reject("readFile encoding must be utf-8, ascii or latin1");
    if (!fsCaps.canRead(resolved)) reject("readFile denied: file was not listed in the file browser");
    const { data, identity } = await readCappedFile(
        deps,
        resolved,
        MAX_TEXT_FILE_BYTES,
        enc as "utf-8" | "ascii" | "latin1"
    );
    // Pin only if the path still names the inode just read:
    // a swap during the read must not record the read
    // identity against a different target.
    if (fsCaps.matchesListedIdentity(resolved, identity)) fsCaps.recordRead(resolved, identity);
    return data;
}

// RPC is JSON-only, so bytes use the loopback side channel (main/fileBytesServer): validate
// capability + cap here, return an opaque single-use URL marker. Stat-checked via handle,
// never read into main memory.

async function readFileBytes(deps: FsDeps, targetPath: unknown) {
    const { fsCaps, requireAbsolutePath, reject } = deps;
    const resolved = requireAbsolutePath(targetPath, "readFileBytes path");
    if (!fsCaps.canRead(resolved)) reject("readFileBytes denied: file was not listed in the file browser");
    const handle = await fs.promises.open(resolved, OPEN_READ);
    try {
        const stat = await handle.stat();
        if (!stat.isFile()) reject("readFile denied: not a regular file");
        // Same listed-identity pin as readFile: the identity
        // registered for serving must be the listed file's,
        // not a swap-in between canRead and open.
        if (!fsCaps.matchesListedIdentity(resolved, stat)) {
            reject("readFileBytes denied: file changed since it was listed in the file browser");
        }
        if (stat.size > MAX_BINARY_FILE_BYTES) {
            reject(`readFile denied: file is larger than ${MAX_BINARY_FILE_BYTES} bytes`);
        }
        await confirmHardlinkRead(deps, resolved, handle, stat, "readFileBytes");
        return registerFileBytes(resolved, stat.size, MAX_BINARY_FILE_BYTES, {
            dev: stat.dev,
            ino: stat.ino,
            nlink: stat.nlink,
        });
    } finally {
        await handle.close();
    }
}

// Media src: views:// cannot load an absolute fs path, so register on the loopback channel
// (multi-fetch + Range for seeking). Content type restricted to image/audio/video so this is
// not a general file-serving oracle. No size cap (old file:// had none; video exceeds the
// bytes cap); streamed from disk, never buffered in main.

async function mediaUrl(deps: FsDeps, targetPath: unknown) {
    const { fsCaps, requireAbsolutePath, reject } = deps;
    const resolved = requireAbsolutePath(targetPath, "mediaUrl path");
    if (!fsCaps.canRead(resolved)) reject("mediaUrl denied: file was not listed in the file browser");
    const contentType = mimeLookup(path.extname(resolved));
    if (!contentType || !/^(image|audio|video)\//.test(contentType)) {
        reject("mediaUrl denied: not an image, audio or video file");
    }
    // Open + handle stat, not path stat: identity registered for serving is checked against the
    // listed entry, so a swap after canRead cannot register a different file.
    const handle = await fs.promises.open(resolved, OPEN_READ).catch(() => null);
    if (!handle) reject("mediaUrl denied: not a regular file");
    try {
        const stat = await handle!.stat();
        if (!stat.isFile() || !fsCaps.matchesListedIdentity(resolved, stat)) {
            reject("mediaUrl denied: not a regular file");
        }
        await confirmHardlinkRead(deps, resolved, handle!, stat, "mediaUrl");
        return registerMediaFile(resolved, contentType as string, { dev: stat.dev, ino: stat.ino, nlink: stat.nlink });
    } finally {
        await handle!.close();
    }
}

function resolveFsPath(deps: FsDeps, base: unknown, ...parts: unknown[]): string {
    const { requireAbsolutePath, reject } = deps;
    const resolvedBase = requireAbsolutePath(base, "resolvePath base");
    if (parts.length > 16) reject("resolvePath accepts at most 16 parts");
    for (const part of parts) {
        if (typeof part !== "string" || part.length > 4096 || part.includes("\0")) {
            reject("resolvePath parts must be strings of at most 4096 characters without NUL");
        }
    }
    const resolvedPath = path.resolve(resolvedBase, ...(parts as string[]));
    if (resolvedPath.length > 32768) reject("resolvePath result is too long");
    return resolvedPath;
}

function lookupMime(deps: FsDeps, ext: unknown): string | false {
    const { reject } = deps;
    if (typeof ext !== "string" || ext.length > 64) reject("lookupMime ext must be a string of at most 64 characters");
    return mimeLookup(ext as string) || false;
}

function getMimeCharset(deps: FsDeps, type: unknown): string | false {
    const { reject } = deps;
    if (typeof type !== "string" || type.length > 128)
        reject("getMimeCharset type must be a string of at most 128 characters");
    return mimeCharset(type as string) || false;
}

export function registerFsBridge(ctx: BootContext): void {
    const refreshMountRoots = createMountRootRefresher({
        probe: probeMountRoots,
        apply: (roots) => ctx.fsCaps.setMountRoots(roots),
        onError: (err) => {
            ctx.log.warn(`Mount root refresh failed: ${err instanceof Error ? err.message : String(err)}`);
        },
    });
    void refreshMountRoots();
    // fs bridge: capability-checked listing/watching/read/write (lib/fsCapabilities). Reads/opens
    // only for entries a listing displayed (or granted config); writes only to the exact file read
    // as text. Size caps keep a huge file from freezing renderer or main.
    const { fsCaps, requireAbsolutePath, reject, confirmInMain, log, pushToRenderer } = ctx;
    const deps: FsDeps = { fsCaps, requireAbsolutePath, reject, confirmInMain, log, pushToRenderer, refreshMountRoots };
    const watcher = createFsWatcher(deps);
    registerInvoke("fs", "grantMount", (dirPath) => grantMount(deps, dirPath));
    registerInvoke("fs", "listDir", (dirPath) => listDir(deps, dirPath));
    registerInvoke("fs", "watchDir", watcher.watchDir);
    registerInvoke("fs", "unwatch", watcher.unwatch);
    registerInvoke("fs", "exists", (targetPath) => exists(deps, targetPath));
    registerInvoke("fs", "readFile", (targetPath, encoding) => readFile(deps, targetPath, encoding));
    registerInvoke("fs", "readFileBytes", (targetPath) => readFileBytes(deps, targetPath));
    registerInvoke("fs", "mediaUrl", (targetPath) => mediaUrl(deps, targetPath));
    registerInvoke("fs", "writeFile", (targetPath, content) => writeEditorFile(ctx, targetPath, content));
    registerInvoke("fs", "getParentDir", (targetPath) =>
        path.dirname(ctx.requireAbsolutePath(targetPath, "getParentDir path"))
    );
    registerInvoke("fs", "resolvePath", (base, ...parts) => resolveFsPath(deps, base, ...parts));
    registerInvoke("fs", "lookupMime", (ext) => lookupMime(deps, ext));
    registerInvoke("fs", "getMimeCharset", (type) => getMimeCharset(deps, type));
}
