// One-time userData migration (fork rename + Electron -> Electrobun): both moves relocate
// userData (Electron: ~/.config, %APPDATA%, ~/Library/Application Support; Electrobun:
// ~/.local/share, %LOCALAPPDATA%, same macOS folder) and would silently reset settings/themes/
// keyboards/fonts. If new userData lacks settings.json and an old one has it, copy user-owned
// items once. Never overwrite existing files, never follow symlinks (source or dest parent),
// log-and-ignore failures: migration must never block startup.

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readFileCappedSync } from "./jsonFile.js";
import { writeFileAtomicSync } from "./atomicWrite.js";

const MIGRATION_ITEMS: string[] = ["settings.json", "shortcuts.json", "themes", "keyboards", "fonts"];
// Exported so tests pin the real cap while injecting a small
// one (copying 10000 real files was the suite's slowest test).
export const MAX_MIGRATION_FILES = 10000;
// Listing cap is higher than the per-boot copy cap so a tree just
// over MAX_MIGRATION_FILES still enumerates fully and the deferred tail
// (counted as failures, marker held) lands on the next boot
// instead of the listing truncating at the same subset forever.
const MAX_LISTED_ENTRIES = 100000;
// Boots a permanent failure (oversized, symlinked dest parent)
// may hold the pending marker before migration gives up on it:
// unbounded, it re-ran every boot and resurrected themes/fonts
// the user had since deleted; zero would strand an item the
// user fixes (shrinks the file, removes the link) right after.
const MAX_PERMANENT_ATTEMPTS = 3;
const MAX_FILE_BYTES = 64 * 1024 * 1024;

export interface MigrationSourceOptions {
    platform: string;
    homeDir: string;
    // Electrobun Utils.paths.appData of the running build.
    appDataDir: string;
    // The running build's userData; excluded from the candidates.
    userDataDir?: string;
    env?: Record<string, string | undefined>;
}

// Candidate generation, newest first: per app name (Community before upstream), Electron-era
// userData then Electrobun appData; macOS bases coincide so dedupe leaves two. Absolute only:
// a relative env override/empty home must never become a cwd-relative source.
export function migrationSourceCandidates(options: MigrationSourceOptions): string[] {
    const isWindows = options.platform === "win32";
    const pathImpl = isWindows ? path.win32 : path.posix;
    const env = options.env ?? {};

    const absoluteEnvDir = (value: string | undefined): string | null => {
        if (!value || !pathImpl.isAbsolute(value)) return null;
        const normalized = pathImpl.resolve(value);
        return normalized === pathImpl.parse(normalized).root ? null : normalized;
    };

    let electronAppData: string;
    if (options.platform === "darwin") {
        electronAppData = pathImpl.join(options.homeDir, "Library", "Application Support");
    } else if (isWindows) {
        electronAppData = absoluteEnvDir(env.APPDATA) ?? pathImpl.join(options.homeDir, "AppData", "Roaming");
    } else {
        electronAppData = absoluteEnvDir(env.XDG_CONFIG_HOME) ?? pathImpl.join(options.homeDir, ".config");
    }

    const candidates: string[] = [];
    const seen = new Set<string>();
    const add = (candidate: string): void => {
        if (!pathImpl.isAbsolute(candidate)) return;
        const resolved = pathImpl.resolve(candidate);
        // Windows paths compare case-insensitively; POSIX do not.
        const key = isWindows ? resolved.toLowerCase() : resolved;
        if (seen.has(key)) return;
        if (options.userDataDir && pathImpl.isAbsolute(options.userDataDir)) {
            const userData = pathImpl.resolve(options.userDataDir);
            if ((isWindows ? userData.toLowerCase() : userData) === key) return;
        }
        seen.add(key);
        candidates.push(resolved);
    };

    for (const appName of ["eDEX-UI Community", "eDEX-UI"]) {
        add(pathImpl.join(electronAppData, appName));
        add(pathImpl.join(options.appDataDir, appName));
    }
    return candidates;
}

// Pure planning: from old-tree entries + paths already in the new tree, decide copies. Only
// allowlisted top-level items, regular files, never onto an existing path or under a dest symlink.
export interface TreeEntry {
    rel: string;
    type: "file" | "dir" | "symlink" | "other";
}

export function planUserDataMigration(
    oldEntries: TreeEntry[],
    newEntries: TreeEntry[]
): { copies: string[]; skipped: string[] } {
    const existing = new Set(newEntries.map((e) => e.rel));
    const destSymlinks = newEntries.filter((e) => e.type === "symlink").map((e) => e.rel);
    const copies = [];
    const skipped = [];
    for (const entry of oldEntries) {
        const segments = entry.rel.split("/");
        const top = segments[0] ?? "";
        // Segment check, not substring: themes/my..theme.json is a
        // legal name, only a whole ".." segment escapes.
        if (!MIGRATION_ITEMS.includes(top) || segments.includes("..")) {
            skipped.push(entry.rel);
            continue;
        }
        if (entry.type !== "file") {
            if (entry.type === "symlink") skipped.push(entry.rel);
            continue;
        }
        if (existing.has(entry.rel)) {
            skipped.push(entry.rel);
            continue;
        }
        if (destSymlinks.some((s) => entry.rel === s || entry.rel.startsWith(`${s}/`))) {
            skipped.push(entry.rel);
            continue;
        }
        copies.push(entry.rel);
    }
    return { copies, skipped };
}

// Recursively list the migration items of a tree without
// following symlinks. Only allowlisted top-level items are
// entered: an old Electron userData also holds Cache etc., and
// listing that would burn the entry cap (and report the source
// incomplete) over files that never migrate. `incomplete` means
// part of the tree could not be enumerated (entry cap, depth
// cap, unreadable dir/entry): those items are unknown, so the
// caller must not treat the migration as done.
function listTree(root: string): { entries: TreeEntry[]; incomplete: boolean } {
    const entries: TreeEntry[] = [];
    let incomplete = false;
    const walk = (dir: string, prefix: string, depth: number): void => {
        if (depth > 8) {
            // Only a non-empty dir past the cap actually loses items.
            try {
                if (fs.readdirSync(dir).length > 0) incomplete = true;
            } catch {
                incomplete = true;
            }
            return;
        }
        let names;
        try {
            names = fs.readdirSync(dir);
        } catch {
            incomplete = true;
            return;
        }
        for (const name of names) {
            if (!prefix && !MIGRATION_ITEMS.includes(name)) continue;
            if (entries.length >= MAX_LISTED_ENTRIES) {
                incomplete = true;
                return;
            }
            const rel = prefix ? `${prefix}/${name}` : name;
            let stat;
            try {
                stat = fs.lstatSync(path.join(dir, name));
            } catch {
                incomplete = true;
                continue;
            }
            if (stat.isSymbolicLink()) entries.push({ rel, type: "symlink" });
            else if (stat.isDirectory()) {
                entries.push({ rel, type: "dir" });
                walk(path.join(dir, name), rel, depth + 1);
            } else if (stat.isFile()) entries.push({ rel, type: "file" });
            else entries.push({ rel, type: "other" });
        }
    };
    walk(root, "", 0);
    return { entries, incomplete };
}

// Copy src onto dest exclusively and atomically: copy to a temp
// in the dest dir, fdatasync, then hard-link into place (link
// fails EEXIST rather than overwriting). A crash mid-copy leaves
// only the temp, never a truncated dest that later boots treat
// as migrated settings. Filesystems without hard links fall
// back to rename after re-checking dest is still absent.
function copyFileExclusiveAtomic(src: string, dest: string): void {
    const tmp = `${dest}.edex-migrate-tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    try {
        fs.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
        // Best-effort durability: a read-only source copies to a
        // read-only temp that cannot open r+ for fdatasync; the
        // link below still gives atomicity without it.
        try {
            const fd = fs.openSync(tmp, "r+");
            try {
                fs.fdatasyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
        } catch {
            // Sync is a bonus; never block the copy on it.
        }
        try {
            fs.linkSync(tmp, dest);
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code !== "EPERM" && code !== "EINVAL" && code !== "ENOTSUP" && code !== "EXDEV") throw err;
            try {
                fs.lstatSync(dest);
            } catch {
                fs.renameSync(tmp, dest);
                return;
            }
            const exists = new Error(`destination already exists: ${dest}`) as NodeJS.ErrnoException;
            exists.code = "EEXIST";
            throw exists;
        }
    } finally {
        try {
            fs.unlinkSync(tmp);
        } catch {
            // Temp renamed away or never created; outcome stands.
        }
    }
}

// Run the migration. Returns the list of copied relative paths
// (empty when not applicable). Never throws.
export function migrateUserData(
    newUserDataDir: string,
    oldUserDataDir: string,
    log: (message: string) => void,
    maxFiles: number = MAX_MIGRATION_FILES
): string[] {
    const cap = Math.max(1, maxFiles);
    try {
        if (path.resolve(newUserDataDir) === path.resolve(oldUserDataDir)) return [];
        const newSettings = path.join(newUserDataDir, "settings.json");
        const oldSettings = path.join(oldUserDataDir, "settings.json");
        // A partial migration leaves a pending marker naming its
        // source: settings.json alone does not mean "done" while
        // items failed. Only that source resumes; other candidates
        // still see settings present and stay out.
        const pendingFile = path.join(newUserDataDir, ".edex-migration-pending");
        let pendingSource: string | null = null;
        let pendingAttempts = 0;
        try {
            // "<source>\n<permanent-failure attempts>"; a legacy
            // marker is just the source line (attempts 0).
            const [sourceLine, attemptsLine] = readFileCappedSync(pendingFile, 4096).toString("utf-8").split("\n");
            // No trim: leading/trailing spaces are legal in a
            // directory name, and trimming would make the marker
            // never match its source again. Only a CRLF remnant goes.
            pendingSource = (sourceLine ?? "").replace(/\r$/, "") || null;
            // Clamp: a corrupt/hand-edited marker (negative, huge)
            // must not stretch or skip the permanent-failure cap.
            pendingAttempts = Math.min(
                MAX_PERMANENT_ATTEMPTS,
                Math.max(0, Number.parseInt(attemptsLine ?? "", 10) || 0)
            );
        } catch {
            // No pending migration.
        }
        const resuming = pendingSource === path.resolve(oldUserDataDir);
        if (fs.existsSync(newSettings) && !resuming) return [];
        let oldStat;
        try {
            oldStat = fs.lstatSync(oldSettings);
        } catch (err) {
            // Source settings are gone (deleted old userData): the
            // pending migration can never resume, so drop its
            // marker instead of re-checking a dead source (and
            // blocking other candidates) every boot. Other errors
            // (permissions) may clear, so the marker stays.
            const code = (err as NodeJS.ErrnoException).code;
            if (resuming && (code === "ENOENT" || code === "ENOTDIR")) {
                try {
                    fs.unlinkSync(pendingFile);
                    log(`userData migration: source settings gone, dropping pending marker for ${oldUserDataDir}`);
                } catch {
                    // Best-effort; retried next boot.
                }
            }
            return [];
        }
        if (!oldStat.isFile() || oldStat.isSymbolicLink()) return [];

        const oldTree = listTree(oldUserDataDir);
        const newEntries = listTree(newUserDataDir).entries;
        const { copies, skipped } = planUserDataMigration(oldTree.entries, newEntries);
        // settings.json is verified above; if a truncated listing
        // never reached it and no dest exists yet, it still copies
        // this boot — otherwise boot seeds default settings and the
        // resumed migration can no longer land the user's own.
        if (!copies.includes("settings.json")) {
            try {
                fs.lstatSync(newSettings);
            } catch {
                copies.push("settings.json");
            }
        }

        const copied = [];
        // Retryable failures hold the pending marker unbounded;
        // permanent ones (oversized source, symlinked dest parent)
        // only up to MAX_PERMANENT_ATTEMPTS boots. Existing dests
        // are never re-copied (plan + exclusive link). The copy-cap
        // tail and any unenumerated part of the source tree count
        // as failures too: silently truncating either would strand
        // the remainder once settings.json lands and migration
        // stops re-running.
        // settings.json last: an interruption before it simply retries
        // whole next boot; failures after it are tracked by the marker.
        const ordered = [...copies].sort((a, b) => (a === "settings.json" ? 1 : b === "settings.json" ? -1 : 0));
        const deferred = Math.max(0, ordered.length - cap);
        let failures = deferred + (oldTree.incomplete ? 1 : 0);
        let permanentFailures = 0;
        if (deferred > 0) {
            log(`userData migration: deferring ${deferred} file(s) past the per-boot cap to the next boot`);
        }
        if (oldTree.incomplete) {
            log("userData migration: source tree could not be fully listed; remaining items deferred");
        }
        const selected = ordered.slice(0, cap);
        if (deferred > 0 && ordered.includes("settings.json") && !selected.includes("settings.json")) {
            // Settings copies this boot (still last) instead of
            // being deferred past the cap: boot seeds defaults when
            // settings.json is absent, and a resumed migration
            // cannot overwrite that seed with the user's settings.
            selected[selected.length - 1] = "settings.json";
        }
        for (const rel of selected) {
            const src = path.join(oldUserDataDir, ...rel.split("/"));
            const dest = path.join(newUserDataDir, ...rel.split("/"));
            try {
                const stat = fs.lstatSync(src);
                if (!stat.isFile() || stat.isSymbolicLink()) continue;
                if (stat.size > MAX_FILE_BYTES) {
                    permanentFailures++;
                    log(`userData migration: skipping oversized ${rel} (${stat.size} bytes)`);
                    continue;
                }
                // Check destination parents before mkdir: creating dirs through a symlinked parent would write
                // outside userData. Only existing components can be symlinks; missing ones mkdir creates.
                let parent = path.dirname(dest);
                let parentIsSymlink = false;
                while (path.resolve(parent) !== path.resolve(newUserDataDir)) {
                    try {
                        if (fs.lstatSync(parent).isSymbolicLink()) {
                            parentIsSymlink = true;
                            break;
                        }
                    } catch {
                        // Does not exist yet; ancestors above may.
                    }
                    parent = path.dirname(parent);
                }
                if (!parentIsSymlink) fs.mkdirSync(path.dirname(dest), { recursive: true });
                if (parentIsSymlink) {
                    permanentFailures++;
                    log(`userData migration: skipping ${rel} (destination parent is a symlink)`);
                    continue;
                }
                copyFileExclusiveAtomic(src, dest);
                copied.push(rel);
            } catch (err) {
                // EEXIST: dest appeared since planning; it exists,
                // which is the migrated end state, not a retry.
                if ((err as NodeJS.ErrnoException).code !== "EEXIST") failures++;
                log(`userData migration: could not copy ${rel}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        if (copied.length > 0) {
            log(
                `userData migration: copied ${copied.length} file(s) from ${oldUserDataDir} ` +
                    `to ${newUserDataDir} (settings carry over once; old directory left untouched)`
            );
        }
        try {
            const attempts = (resuming ? pendingAttempts : 0) + 1;
            if (failures > 0 || (permanentFailures > 0 && attempts < MAX_PERMANENT_ATTEMPTS)) {
                fs.mkdirSync(newUserDataDir, { recursive: true });
                // Atomic rename replaces a planted symlink itself
                // instead of writing through it to its target. A
                // retryable failure resets the permanent counter:
                // the cap counts consecutive permanent-only boots.
                writeFileAtomicSync(pendingFile, `${path.resolve(oldUserDataDir)}\n${failures > 0 ? 0 : attempts}`);
            } else if (resuming) {
                if (permanentFailures > 0) {
                    log(
                        `userData migration: giving up on ${permanentFailures} item(s) after ` +
                            `${MAX_PERMANENT_ATTEMPTS} attempts (see skips above)`
                    );
                }
                fs.unlinkSync(pendingFile);
            }
        } catch {
            // Marker is best-effort; copied files already landed.
        }
        if (skipped.length > 0) {
            log(`userData migration: skipped ${skipped.length} item(s) (existing, symlink, or not migrated)`);
        }
        return copied;
    } catch (err) {
        log(`userData migration failed (continuing startup): ${err instanceof Error ? err.message : String(err)}`);
        return [];
    }
}
