// Capability FS bridge: renderer script reaches only roots/entries the user opened
// (cwd + userData asset subdirs seeded, mounts need main confirmation, ancestors
// display-only, symlink escapes unrecorded), so listing cannot chain into the
// whole disk; the terminal is unaffected. Settings/shortcuts are
// bridge-unreachable and credential paths denied even inside roots
// (case-insensitive), asset-dir writes confirm, state files are sealed;
// grants/records are LRU-capped with eviction only revoking, and reads pin
// dev+ino so a swapped path cannot be saved.
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import {
    hasHomeAgentDotdir,
    HOME_AGENT_DOTDIRS,
    isHomeDirSegments,
    isSensitiveBasename,
    isSensitiveSegment,
    PSEUDO_ROOT_SEGMENTS,
    SENSITIVE_PAIRS,
    SENSITIVE_TRIPLES,
    WRITE_CONFIRM_FILES,
    WRITE_CONFIRM_SUFFIXES,
} from "./fsSensitivePaths.js";
import { hasWriteConfirmExtension } from "./openPathPolicy.js";
import { FS_ENTRY_KIND } from "../shared/rpcSchema.js";

// Injection points: only the fs/path surface used here, so tests
// can drive mac/win-shaped paths with a fake fs on any platform.
export interface FsCapabilitiesFs {
    // Plain realpathSync is a JS walk that preserves the spelled
    // components (Windows 8.3 short names like RUNNER~1, typed
    // case); the native form (and async fs.realpath, which the
    // bridge pins/hints with) expands to the on-disk spelling.
    // Comparing the two forms made the same directory unequal, so
    // canonicalization prefers native wherever it exists.
    realpathSync: {
        (path: string): string;
        native?: (path: string) => string;
    };
    statSync(path: string): { dev: number; ino: number; mode?: number };
    // Optional: filesystem type (statfs f_type magic), used to
    // tell synthesized exec bits (FAT/exFAT/NTFS mounts) from real
    // ones. Absent in fakes: exec bits are then taken at face value.
    statfsSync?: (path: string) => { type: number };
}

// Sync realpath in the same canonical form async fs.realpath
// returns (see FsCapabilitiesFs), minus the \\?\ device prefix
// Windows native realpath may carry: bridge pins captured with
// this compare equal to FsCapabilities' internal real forms,
// and dialogs show the plain expanded spelling.
export function canonicalRealpathSync(p: string): string {
    const real = (nodeFs.realpathSync.native ?? nodeFs.realpathSync)(p);
    return real.replace(/^\\\\[?.]\\UNC\\/i, "\\\\").replace(/^\\\\[?.]\\(?=[a-zA-Z]:\\)/, "");
}

export interface FsCapabilitiesPath {
    sep: string;
    resolve(...paths: string[]): string;
    relative(from: string, to: string): string;
    isAbsolute(path: string): boolean;
    parse(path: string): { root: string };
    dirname(path: string): string;
    basename(path: string): string;
    join(...paths: string[]): string;
}

export interface FsCapabilitiesOptions {
    fsImpl?: FsCapabilitiesFs;
    pathImpl?: FsCapabilitiesPath;
    // Injectable for tests; defaults to the running platform.
    platform?: string;
    seedRoots?: string[];
    mountRoots?: string[];
    protectedFiles?: string[];
    sealedFiles?: string[];
    protectedDirs?: string[];
    // Chunked-recording slice budget; injectable so tests can
    // force a yield per slice instead of depending on how fast
    // the machine records a fixed entry count.
    listingSliceBudgetMs?: number;
}

export interface ListedEntryInput {
    path?: unknown;
    // Basename as displayed (listDir's Dirent name). With
    // isSymbolicLink === false it enables recordListing's direct
    // -child fast path; absent, the general path runs.
    name?: unknown;
    isDirectory?: unknown;
    targetIsDirectory?: unknown;
    isFile?: unknown;
    // Explicit false (from listDir's lstat) lets recordListing
    // skip the per-entry realpath for direct children; undefined
    // keeps the realpath path.
    isSymbolicLink?: unknown;
    // Main-side hints from listDir's async fan-out (never renderer
    // supplied: recordListing only receives bridge-built entries).
    // realPath spares a sync realpath per symlink (20k links cost
    // ~360ms sync); a swap after the hint is caught by canRead/
    // canList re-resolving against the recorded realPath.
    // targetMissing (realpath ENOENT) records the link's own
    // real location (dirReal + name): the spelled path may sit
    // under a symlinked alias (/var -> /private/var on macOS)
    // that no root prefix matches.
    realPath?: unknown;
    targetMissing?: unknown;
    // listDir refused to touch this link's target (ungranted UNC
    // or sensitive spelling): display-only, never recorded, or
    // recording's sync realpath would make the touch anyway.
    targetUntouched?: unknown;
}

interface ListedEntry {
    realPath: string;
    // Real path of the directory whose listing displayed this
    // entry: re-listing that dir under any spelling (symlink
    // alias) replaces exactly its entries.
    dirReal: string;
    isDirectory: boolean;
    isFile: boolean;
}

// Per-listing precomputation shared by recordListing's entry
// paths: roots/dir spellings/sensitivity decided once, not per
// entry (a listing holds up to 20000 entries).
interface ListingContext {
    dirReal: string;
    dirNormalized: string;
    dirPrefix: string;
    dirRealPrefix: string;
    dirnameKey: string;
    dirRealKey: string;
    keyPrefix: string;
    realKeyPrefix: string;
    roots: string[];
    // Root + sep prefixes (case-folded when needed) for the
    // escape check: path.relative per root per entry was the
    // symlink-listing tax once realpath was hinted away.
    rootPrefixes: string[];
    // Folded roots for the exact-match half of the escape check
    // (target is itself a root, so its parent dir is outside).
    rootExact: Set<string>;
    dirSensitive: boolean;
    dirLastSegments: string[];
    dirLastPairs: string[];
    dirIsRunUserDir: boolean;
    dirIsHomeDir: boolean;
    // Per-listing memos: many symlinks share one target/dir, and
    // the verdicts are pure functions of those strings.
    sensitiveRealMemo: Map<string, boolean>;
    pseudoDirMemo: Map<string, boolean>;
    // Escape verdict per target dir: scanning up to 256 root
    // prefixes per entry made symlink farms ~5x slower.
    escapeDirMemo: Map<string, boolean>;
}

interface ReadRecord {
    realPath: string;
    dev: number | null;
    ino: number | null;
    // Permission bits at read/write time, for save-after-delete
    // recreation; null when never observed.
    mode: number | null;
}

export class FsCapabilities {
    private readonly fs: FsCapabilitiesFs;
    private readonly path: FsCapabilitiesPath;
    private readonly platform: string;
    private readonly caseInsensitivePaths: boolean;
    // Lazily resolved device ids of the known pseudo-filesystem
    // mountpoints (Linux); null until first use.
    private pseudoDevs: Set<number> | null = null;
    // LRU caps (insertion order = recency; re-adding refreshes).
    // listedEntries must hold at least one full listDir listing
    // (bridge cap 20000) plus the previous dirs still on screen.
    private static readonly BROWSED_DIRS_MAX = 256;
    private static readonly LISTED_ENTRIES_MAX = 50000;
    private static readonly READ_FILES_MAX = 1024;
    private readonly seedRoots = new Set<string>();
    private cwdRoots: string[] = [];
    private readonly browsedDirs = new Set<string>();
    private knownMounts: Set<string>;
    // Path key -> entry as displayed by a granted listing.
    private readonly listedEntries = new Map<string, ListedEntry>();
    // Dir index for wholesale replacement in recordListing: bucketed by real path + spelled dirname,
    // so re-listing touches only that dir's entries, not every listed entry (up to 50000).
    private readonly listedByDir = new Map<string, Set<string>>();
    private readonly listingSliceBudgetMs: number;
    private readonly protectedFiles = new Set<string>();
    private readonly sealedFiles = new Set<string>();
    private readonly protectedDirs = new Set<string>();
    // Path key -> identity pinned at read time.
    private readonly readFiles = new Map<string, ReadRecord>();

    constructor({
        fsImpl = nodeFs,
        pathImpl = nodePath,
        platform = process.platform,
        seedRoots = [],
        mountRoots = [],
        protectedFiles = [],
        sealedFiles = [],
        protectedDirs = [],
        listingSliceBudgetMs = 8,
    }: FsCapabilitiesOptions = {}) {
        this.listingSliceBudgetMs = Math.max(0, listingSliceBudgetMs);
        this.fs = fsImpl;
        this.path = pathImpl;
        this.platform = platform;
        // Windows is case-insensitive and APFS is by default (case-sensitive volume is rare opt-in):
        // treat darwin as insensitive too, the safe side for protected/sensitive matching. Linux stays
        // sensitive. Sensitive-name matching is always insensitive (".SSH" is not safe either way).
        this.caseInsensitivePaths = pathImpl.sep === "\\" || platform === "darwin";
        // cwd grants in grant order, capped (see grantRoot); seed roots exempt. Known mounts are NOT
        // grants — a mount becomes a root via grantMount() after main-side confirmation.
        this.knownMounts = this._mountKeySet(mountRoots);
        // Sealed files (lastWindowState.json, versions_log.json): like protected but not even openable
        // externally. Protected dirs (themes/keyboards/fonts) need write confirmation: persistence the
        // renderer must not rewrite silently.
        for (const file of protectedFiles) this.protectFile(file);
        for (const file of sealedFiles) this.sealFile(file);
        for (const dir of protectedDirs) this.protectDir(dir);
        for (const root of seedRoots) this.grantRoot(root, { exempt: true });
    }

    private _normalize(p: string): string {
        // UNC spellings normalize to the canonical share form, so
        // keys/verdicts agree across spellings. Server-only forms
        // stay as canonicalized: path.resolve collapses \\server
        // to a rooted local path, losing the network host.
        if (this.platform === "win32") {
            // Extended-length/device drive spellings (\\?\C:\...,
            // the form Windows realpath returns) name the same
            // local file as the plain drive spelling; canonicalize
            // so sync/async realpath forms compare equal.
            const deviceDrive = /^\\\\[?.]\\([a-zA-Z]:\\[\s\S]*)$/.exec(p);
            if (deviceDrive) return this.path.resolve(deviceDrive[1] as string);
            const canonical = canonicalUncPath(p);
            if (canonical !== null) {
                return /^\\\\[^\\]+\\[^\\]+/.test(canonical) ? this.path.resolve(canonical) : canonical;
            }
        }
        return this.path.resolve(p);
    }

    // Case fold for path comparison, with Unicode NFC
    // normalization: APFS/NTFS treat an NFD spelling (e + combining
    // accent, the form macOS listings produce) as the same file
    // as the NFC spelling, so folding case alone let an NFD
    // request slip past protected/sensitive verdicts keyed on
    // the NFC form. ASCII fast path: most paths, and NFC is the
    // identity there. Sensitive-name matching folds on every
    // platform (".SSH" is not safe either way); key folding
    // (_foldKey) stays case-insensitive-filesystems only, since
    // on Linux NFC/NFD are genuinely different files.
    private _fold(p: string): string {
        // eslint-disable-next-line no-control-regex -- ASCII range check is the point
        return (/^[\u0000-\u007f]*$/.test(p) ? p : p.normalize("NFC")).toLowerCase();
    }

    private _foldKey(p: string): string {
        return this.caseInsensitivePaths ? this._fold(p) : p;
    }

    private _key(p: string): string {
        const normalized = this._normalize(p);
        return this._foldKey(normalized);
    }

    // Real-form equality: on case-insensitive filesystems a hint
    // may carry typed case while _real re-derives on-disk case;
    // both name the same file, so compare folded there.
    private _sameReal(a: string, b: string): boolean {
        return this.caseInsensitivePaths ? this._fold(a) === this._fold(b) : a === b;
    }

    // Ungranted UNC in any spelling (\\server\share, \\?\UNC\...,
    // \\?\GLOBALROOT\Device\Mup\...): any sync fs touch is an SMB
    // connection to a renderer-chosen server (NTLM leak, main hang
    // on a dead share) before the user confirms the mount, so
    // verdicts are spelled-path only until a root covers the
    // canonical share. Non-network GLOBALROOT/Device namespace
    // spellings are spelled-only too (never grantable, and a Mup
    // variant we fail to parse must not be touched to find out);
    // drive-letter device prefixes (\\?\C:\...) stay local.
    private _isSpelledOnlyPath(normalized: string): boolean {
        if (this.platform !== "win32") return false;
        const canonical = canonicalUncPath(normalized);
        if (canonical !== null) {
            return !this._withinRoots(canonical) && !this._withinRoots(normalized);
        }
        return /^(?:\\\\[?.]\\|\\\?\?\\)GLOBALROOT(?:\\|$)/i.test(normalized) || /^\\Device(?:\\|$)/i.test(normalized);
    }

    // Bridge fan-out gate: a symlink/junction target this returns
    // true for must not be stat/realpath'd (see _isSpelledOnlyPath).
    isSpelledOnlyPath(p: string): boolean {
        return this._isSpelledOnlyPath(this._normalize(p));
    }

    // Spelled sensitivity only, no fs touch: the fan-out gate must
    // judge a link target without realpath'ing it first.
    isSensitiveSpelling(p: string): boolean {
        if (this._isSensitivePath(this._normalize(p))) return true;
        const canonical = this.platform === "win32" ? canonicalUncPath(p) : null;
        return canonical !== null && this._isSensitivePath(canonical);
    }

    // Real identity of a path, missing targets included: a
    // dangling link or not-yet-created child under a symlinked
    // alias (/var -> /private/var) resolves through its parent
    // chain, so roots/entries/ancestors compare in one spelling
    // instead of the alias form no root prefix matches.
    private _real(p: string): string {
        return this._realOrParent(p);
    }

    private _isWithin(child: string, parent: string): boolean {
        const c = this._foldKey(child);
        const p = this._foldKey(parent);
        const rel = this.path.relative(p, c);
        return rel === "" || (rel !== ".." && !rel.startsWith(`..${this.path.sep}`) && !this.path.isAbsolute(rel));
    }

    private _roots(): string[] {
        return [...this.seedRoots, ...this.cwdRoots, ...this.browsedDirs];
    }

    // Browsed/confirmed-mount root, LRU-capped: re-adding moves
    // it to most-recent, overflow evicts the oldest grant.
    private _addBrowsedDir(real: string): void {
        this.browsedDirs.delete(real);
        this.browsedDirs.add(real);
        while (this.browsedDirs.size > FsCapabilities.BROWSED_DIRS_MAX) {
            this.browsedDirs.delete(this.browsedDirs.values().next().value as string);
        }
    }

    // Prefix form of _isWithin for absolute real paths (roots and
    // realpaths always are): path.relative per root plus a fresh
    // _roots() spread per loop was canList's tax at 256 browsed dirs.
    private _isWithinAny(child: string, parents: readonly string[]): boolean {
        const c = this._foldKey(child);
        const sep = this.path.sep;
        for (const parent of parents) {
            const p = this._foldKey(parent);
            if (c === p || c.startsWith(p.endsWith(sep) ? p : p + sep)) return true;
        }
        return false;
    }

    private _withinRoots(real: string): boolean {
        return this._isWithinAny(real, this._roots());
    }

    private _indexListed(key: string, dirReal: string, dirnameKey: string = this.path.dirname(key)): void {
        // dirReal === dirnameKey for the common unaliased listing:
        // index once, not twice into the same bucket.
        for (const bucketKey of dirReal === dirnameKey ? [dirReal] : [dirReal, dirnameKey]) {
            let bucket = this.listedByDir.get(bucketKey);
            if (!bucket) {
                bucket = new Set();
                this.listedByDir.set(bucketKey, bucket);
            }
            bucket.add(key);
        }
    }

    private _deleteListed(key: string, dirnameKey: string = this.path.dirname(key)): void {
        const listed = this.listedEntries.get(key);
        if (!listed) return;
        this.listedEntries.delete(key);
        for (const bucketKey of listed.dirReal === dirnameKey ? [listed.dirReal] : [listed.dirReal, dirnameKey]) {
            const bucket = this.listedByDir.get(bucketKey);
            if (bucket) {
                bucket.delete(key);
                if (bucket.size === 0) this.listedByDir.delete(bucketKey);
            }
        }
    }

    // Device ids of pseudo-filesystem mountpoints: a bind mount of /proc onto an innocent path keeps
    // the source superblock, so its device id betrays it though no segment does — deny like /proc
    // itself. Only mountpoint roots count (ino 1), root fs device excluded (plain /proc dir on tmpfs
    // root must not condemn the tree), and <2 distinct devices = stats untrusted (fake fs), deny none.
    private _pseudoDevs(): Set<number> {
        if (this.pseudoDevs) return this.pseudoDevs;
        const devs = new Set<number>();
        if (this.platform === "linux" && this.path.sep === "/") {
            let rootDev: number | null = null;
            try {
                rootDev = this.fs.statSync("/").dev;
            } catch {
                // No root stat: fall through, ino/distinct guards remain.
            }
            for (const mountpoint of [
                "/proc",
                "/sys",
                "/dev",
                "/sys/fs/cgroup",
                "/sys/kernel/debug",
                "/sys/kernel/tracing",
                "/dev/pts",
                "/dev/mqueue",
            ]) {
                try {
                    const stat = this.fs.statSync(mountpoint);
                    if (stat.ino === 1 && stat.dev !== rootDev) devs.add(stat.dev);
                } catch {
                    // Not mounted here; the anchored path check covers it.
                }
            }
            if (devs.size < 2) devs.clear();
        }
        this.pseudoDevs = devs;
        return devs;
    }

    private _isOnPseudoFs(real: string): boolean {
        const devs = this._pseudoDevs();
        if (devs.size === 0) return false;
        // Missing target (save-after-delete): the nearest existing
        // ancestor's device is where the write would land.
        let current = real;
        for (;;) {
            try {
                return devs.has(this.fs.statSync(current).dev);
            } catch {
                const parent = this.path.dirname(current);
                if (parent === current) return false;
                current = parent;
            }
        }
    }

    // Sensitive check runs on both the named path and its realpath,
    // so a symlink into ~/.ssh is denied too. A missing file resolves
    // through its parent chain (_realOrParent): save-after-delete with
    // the parent swapped for a ~/.ssh symlink must not slip through on
    // the spelled path alone.
    isSensitive(p: string): boolean {
        return this._isSensitiveCandidates(this._normalize(p), this._realOrParent(p));
    }

    // Segment/pair/triple/basename scan of one candidate spelling
    // (no pseudo-device stat; callers add that where it applies).
    private _isSensitivePath(candidate: string, includeBasename = true): boolean {
        const segments = candidate
            .split(this.path.sep)
            .filter(Boolean)
            .map((segment) => this._fold(segment));
        if (this.path.sep === "/" && candidate.startsWith("/") && PSEUDO_ROOT_SEGMENTS.has(segments[0] || "")) {
            return true;
        }
        if (segments.some((segment) => isSensitiveSegment(segment))) return true;
        // Agent dotdir directly under a home directory: whole
        // tree sensitive; the project spelling stays readable.
        if (hasHomeAgentDotdir(segments)) return true;
        for (let i = 0; i + 1 < segments.length; i++) {
            if (SENSITIVE_PAIRS.has(`${segments[i]}/${segments[i + 1]}`)) return true;
            if (
                i + 2 < segments.length &&
                SENSITIVE_TRIPLES.has(`${segments[i]}/${segments[i + 1]}/${segments[i + 2]}`)
            ) {
                return true;
            }
            // Runtime agent sockets: /run/user/<uid>/gnupg and
            // /run/user/<uid>/keyring (the uid segment varies,
            // so no fixed pair can express this).
            if (
                segments[i] === "run" &&
                segments[i + 1] === "user" &&
                (segments[i + 3] === "gnupg" || segments[i + 3] === "keyring")
            ) {
                return true;
            }
        }
        return includeBasename && isSensitiveBasename(segments[segments.length - 1] || "");
    }

    // includeBasename=false checks only what a child inherits from this dir (segments/pairs/pseudo),
    // for recordListing's fast path; the child's basename is checked separately there.
    private _isSensitiveCandidates(normalized: string, real: string, includeBasename = true): boolean {
        if (this._isSensitivePath(normalized, includeBasename)) return true;
        if (real !== normalized && this._isSensitivePath(real, includeBasename)) return true;
        // Bind-mounted pseudo-fs under an innocent name: the real path's device betrays it (_pseudoDevs).
        // Real candidate only — stat follows symlinks, so one stat covers both spellings.
        return this._isOnPseudoFs(real);
    }

    // Register a main-owned config file that the FS bridge must
    // never read/write. Call again once the file exists
    // so its realpath is captured too (symlink-to-config denial).
    protectFile(file: unknown): void {
        if (typeof file !== "string" || !this.path.isAbsolute(file)) return;
        this.protectedFiles.add(this._key(file));
        this.protectedFiles.add(this._key(this._real(file)));
    }

    isProtected(p: string): boolean {
        return this._isProtectedKeys(this._key(p), this._key(this._realOrParent(p)));
    }

    private _isProtectedKeys(key: string, realKey: string): boolean {
        return (
            this.protectedFiles.has(key) ||
            this.protectedFiles.has(realKey) ||
            this.sealedFiles.has(key) ||
            this.sealedFiles.has(realKey)
        );
    }

    sealFile(file: unknown): void {
        if (typeof file !== "string" || !this.path.isAbsolute(file)) return;
        this.sealedFiles.add(this._key(file));
        this.sealedFiles.add(this._key(this._real(file)));
    }

    protectDir(dir: unknown): void {
        if (typeof dir !== "string" || !this.path.isAbsolute(dir)) return;
        // Store both spellings: the dir may not exist yet at
        // construction (asset mirror creates it later), and a
        // symlinked userData resolves differently once it does.
        this.protectedDirs.add(this._normalize(dir));
        this.protectedDirs.add(this._real(dir));
    }

    isInProtectedDir(p: string): boolean {
        for (const candidate of [this._normalize(p), this._realOrParent(p)]) {
            for (const dir of this.protectedDirs) {
                if (this._isWithin(candidate, dir)) return true;
            }
        }
        return false;
    }

    // Seed/cwd roots. "/" is refused here (cd / shows display-only ancestors; browsable "/" needs the
    // confirmed mount grant); sensitive dirs refused. cwd grants capped at current + 4 recent so a
    // long cd session cannot accumulate a readable tree. Revoking a cwd root does not revoke dirs
    // actually browsed (own LRU cap); exempt seed roots never expire.
    grantRoot(dir: unknown, { exempt = false }: { exempt?: boolean } = {}): boolean {
        if (typeof dir !== "string" || !this.path.isAbsolute(dir) || this.isSensitive(dir)) return false;
        // UNC cwd/seed root stored canonical, so every spelling of
        // the share is covered by the one grant (and seeding never
        // touches the share to learn its realpath). A server-only
        // spelling names no share and grants nothing; device
        // namespace spellings never become roots.
        const canonical = this._uncCanonical(dir);
        if (canonical !== null && !/^\\\\[^\\]+\\[^\\]+/.test(canonical)) return false;
        if (canonical === null && this._isSpelledOnlyPath(this._normalize(dir))) return false;
        const real = canonical ?? this._real(dir);
        if (real === this.path.parse(real).root) return false;
        if (exempt) {
            this.seedRoots.add(real);
            return true;
        }
        if (this.seedRoots.has(real)) return true;
        this.cwdRoots = this.cwdRoots.filter((root) => root !== real);
        this.cwdRoots.push(real);
        while (this.cwdRoots.length > 5) this.cwdRoots.shift();
        return true;
    }

    private _uncCanonical(dir: string): string | null {
        return this.platform === "win32" ? canonicalUncPath(this._normalize(dir)) : null;
    }

    // Known mounts keyed by spelled form only, never
    // sync-realpath'd: refresh applies every mount the OS
    // reports, and one dead network mount hung main here before
    // any user action on it. The probe supplies canonical roots
    // (drive roots, /proc/mounts mountpoints, darwin volumes
    // realpath'd async under the refresher timeout); an
    // alias-spelled request still matches via isKnownMount's
    // _real fallback on the requested path alone.
    private _mountKeySet(roots: string[]): Set<string> {
        return new Set(roots.map((root) => this._key(root)));
    }

    setMountRoots(roots: string[]): void {
        this.knownMounts = this._mountKeySet(roots);
    }

    isKnownMount(dir: string): boolean {
        if (this.knownMounts.has(this._key(dir))) return true;
        // UNC candidate check spelled-only: sync realpath on an
        // ungranted share is a network connection before confirm
        // (the bridge probes async after Allow instead). Only the
        // canonical share root is a candidate, never a subpath,
        // whatever spelling (\\?\UNC\..., GLOBALROOT\Mup\...) named it.
        const canonical = this._uncCanonical(dir);
        if (canonical !== null && isUncShareRoot(canonical)) return true;
        if (this._isSpelledOnlyPath(this._normalize(dir))) return false;
        return this.knownMounts.has(this._key(this._real(dir)));
    }

    // Renderer mount-grant policy: already covered by a root needs nothing; any other known mount
    // needs main confirmation, because the bridge call carries no proof of a disk-view click.
    mountGrantVerdict(dir: string): { known: boolean; needsConfirmation: boolean; alreadyGranted: boolean } {
        // UNC sensitivity is spelled-only even when already granted:
        // this verdict runs before any dialog, and a dead granted
        // share must not hang main on a sync realpath either.
        const canonical = this._uncCanonical(dir);
        const sensitive =
            canonical !== null && isUncShareRoot(canonical)
                ? this._isSensitivePath(this._normalize(dir)) || this._isSensitivePath(canonical)
                : this.isSensitive(dir);
        if (!this.isKnownMount(dir) || sensitive) {
            return { known: false, needsConfirmation: false, alreadyGranted: false };
        }
        // UNC: compare the canonical root (grantMount stores it),
        // never sync-realpath a possibly dead share here.
        const alreadyGranted = this._withinRoots(
            canonical !== null && isUncShareRoot(canonical) ? canonical : this._real(dir)
        );
        return { known: true, needsConfirmation: !alreadyGranted, alreadyGranted };
    }

    // Grant exactly this mount root. `confirmed` must be true when
    // the verdict says confirmation is needed — the RPC handler
    // passes it only after the user allows the main-side dialog.
    // `expectedReal` pins the target the dialog showed: a symlink
    // swapped to a different mount during the dialog grants nothing.
    grantMount(dir: string, confirmed = false, expectedReal?: string): boolean {
        const verdict = this.mountGrantVerdict(dir);
        if (!verdict.known) return false;
        if (verdict.needsConfirmation && !confirmed) return false;
        const canonical = this._uncCanonical(dir);
        const real = canonical !== null && isUncShareRoot(canonical) ? canonical : this._real(dir);
        // The dialog pin may carry any spelling of the same share.
        const expected =
            expectedReal === undefined ? undefined : (canonicalUncPath(expectedReal) ?? this._normalize(expectedReal));
        if (expected !== undefined && real !== expected) return false;
        this._addBrowsedDir(real);
        return true;
    }

    // May the renderer list/watch this dir? grant=true means a listing makes it a browsed root and
    // records entries; ancestor listings are display-only (grant=false, never recorded).
    canList(dir: string): { ok: boolean; grant: boolean } {
        if (this.isSensitive(dir) || this.isProtected(dir)) return { ok: false, grant: false };
        const real = this._real(dir);
        const entry = this.listedEntries.get(this._key(dir));
        // A displayed symlink dir only chains inside the roots; an
        // escape target was never recorded (recordListing), and this
        // re-check covers a target swapped after listing.
        const roots = this._roots();
        if (entry && entry.isDirectory && this._sameReal(real, entry.realPath) && this._isWithinAny(real, roots)) {
            return { ok: true, grant: true };
        }
        if (this._isWithinAny(real, roots)) return { ok: true, grant: true };
        // A UNC server root (\\server, no share) is an ancestor of
        // a granted share by prefix, but listing it enumerates
        // every share on that server: never display-only.
        const canonical = this._uncCanonical(dir);
        if (canonical !== null && /^\\\\[^\\]+$/.test(canonical)) return { ok: false, grant: false };
        // Ancestor of a root: display-only.
        const realKey = this._foldKey(real);
        const realPrefix = realKey.endsWith(this.path.sep) ? realKey : realKey + this.path.sep;
        for (const root of roots) {
            const rootKey = this._foldKey(root);
            if (rootKey === realKey || rootKey.startsWith(realPrefix)) return { ok: true, grant: false };
        }
        return { ok: false, grant: false };
    }

    // Watching requires a granted (not display-only) directory:
    // ancestor watch would leak change events for dirs the user
    // never opened.
    canWatch(dir: string): boolean {
        return this.canList(dir).grant;
    }

    // expectedReal pins the dir the caller actually listed
    // (listDir's realBefore): if the path now resolves elsewhere,
    // nothing is recorded and false returns, so the old listing's
    // names never become capabilities on the swapped-in dir.
    recordListing(
        dir: string,
        entries: readonly (ListedEntryInput | null | undefined)[],
        grant: boolean,
        expectedReal?: string
    ): boolean {
        const ctx = this._beginRecordListing(dir, grant, expectedReal);
        if (!ctx) return false;
        this._recordListingSlice(ctx, entries, 0, entries.length);
        this._capListedEntries();
        return true;
    }

    // Chunked recording for the bridge: a 20000-entry listing
    // recorded sync blocked main ~50-100ms (symlink-heavy far
    // more before hints). Yielding between slices keeps main
    // responsive; listDir still awaits completion before the
    // renderer sees the listing, so no click can race a
    // half-recorded dir. Recordings serialize on a queue so two
    // listings cannot interleave revoke/store; a capability check
    // landing mid-recording sees fewer entries (deny-side), never
    // a grant the finished recording would not give.
    private listingQueue: Promise<boolean> = Promise.resolve(false);

    recordListingChunked(
        dir: string,
        entries: readonly (ListedEntryInput | null | undefined)[],
        grant: boolean,
        expectedReal?: string
    ): Promise<boolean> {
        const run = async (): Promise<boolean> => {
            const ctx = this._beginRecordListing(dir, grant, expectedReal);
            if (!ctx) return false;
            // Time budget, not a fixed count: 1024 symlink-farm
            // entries (sync realpath each) blocked main ~15-28ms,
            // while 1024 direct children take ~1ms. Check the
            // clock every 32 entries and yield past ~8ms; a
            // capability check mid-recording still sees a partial
            // (deny-side) listing.
            let sliceStart = performance.now();
            for (let from = 0; from < entries.length;) {
                const to = Math.min(from + 32, entries.length);
                this._recordListingSlice(ctx, entries, from, to);
                from = to;
                if (from < entries.length && performance.now() - sliceStart >= this.listingSliceBudgetMs) {
                    await new Promise<void>((resolve) => setImmediate(resolve));
                    sliceStart = performance.now();
                }
            }
            // Swap during the yielded slices: entries recorded
            // against the pinned dir are revoked (only this
            // recording's, matched by dirReal) and false returns,
            // so listDir refuses instead of showing a listing
            // whose names now point into another dir.
            if (!this._sameReal(this._real(dir), ctx.dirReal)) {
                for (const key of [...(this.listedByDir.get(ctx.dirReal) ?? [])]) {
                    const listed = this.listedEntries.get(key);
                    if (listed && this._sameReal(listed.dirReal, ctx.dirReal)) this._deleteListed(key);
                }
                return false;
            }
            this._capListedEntries();
            return true;
        };
        this.listingQueue = this.listingQueue.then(run, run);
        return this.listingQueue;
    }

    private _beginRecordListing(dir: string, grant: boolean, expectedReal?: string): ListingContext | null {
        // Display-only (ancestor) listings record nothing, or
        // listing / would chain into reading /etc/passwd.
        if (!grant) return null;
        // Only dirs inside the roots become browsed roots
        // (grantMount/grantRoot add roots explicitly).
        const dirReal = this._real(dir);
        // The pin may carry another spelling of the same dir
        // (async realpath's \\?\ form on Windows, or plain
        // realpathSync's 8.3-preserved form); compare canonical
        // forms, not raw strings. A pin naming a different dir
        // still mismatches after canonicalization.
        if (
            expectedReal !== undefined &&
            dirReal !== this._normalize(expectedReal) &&
            dirReal !== this._realOrParent(expectedReal)
        ) {
            return null;
        }
        if (!this._withinRoots(dirReal)) return null;
        this._addBrowsedDir(dirReal);
        this._revokeStaleListing(dir, dirReal);
        return this._listingContext(dir, dirReal);
    }

    private _recordListingSlice(
        ctx: ListingContext,
        entries: readonly (ListedEntryInput | null | undefined)[],
        from: number,
        to: number
    ): void {
        for (let i = from; i < to; i++) {
            const entry = entries[i];
            if (!entry || (typeof entry.path !== "string" && typeof entry.name !== "string")) continue;
            if (this._recordDirectChild(ctx, entry)) continue;
            this._recordGeneralEntry(ctx, entry);
        }
    }

    private _capListedEntries(): void {
        while (this.listedEntries.size > FsCapabilities.LISTED_ENTRIES_MAX) {
            this._deleteListed(this.listedEntries.keys().next().value as string);
        }
    }

    // Replace this dir's previous entries wholesale: deleted/renamed files must not keep capability.
    // Match real path + spelled key both, so symlink-alias re-listing revokes the other spelling.
    private _revokeStaleListing(dir: string, dirReal: string): void {
        const stale = new Set<string>([
            ...(this.listedByDir.get(dirReal) ?? []),
            ...(this.listedByDir.get(this._key(dir)) ?? []),
        ]);
        for (const key of stale) this._deleteListed(key);
    }

    private _listingContext(dir: string, dirReal: string): ListingContext {
        const sep = this.path.sep;
        const dirNormalized = this._normalize(dir);
        const dirPrefix = dirNormalized.endsWith(sep) ? dirNormalized : dirNormalized + sep;
        const dirRealPrefix = dirReal.endsWith(sep) ? dirReal : dirReal + sep;
        const segmentsLower = (p: string): string[] =>
            p
                .split(sep)
                .filter(Boolean)
                .map((segment) => this._fold(segment));
        const lastSegmentLower = (p: string): string => segmentsLower(p).at(-1) ?? "";
        const lastPairLower = (p: string): string => segmentsLower(p).slice(-2).join("/");
        // /run/user/<uid> is listable, but its gnupg/keyring
        // children are sensitive (see _isSensitiveCandidates).
        const isRunUserDir = (p: string): boolean => {
            const parts = segmentsLower(p);
            return parts[parts.length - 3] === "run" && parts[parts.length - 2] === "user";
        };
        const roots = this._roots();
        return {
            dirReal,
            dirNormalized,
            dirPrefix,
            dirRealPrefix,
            dirnameKey: this._foldKey(dirNormalized),
            dirRealKey: this._foldKey(dirReal),
            keyPrefix: this._foldKey(dirPrefix),
            realKeyPrefix: this._foldKey(dirRealPrefix),
            // Roots built once (browsedDirs can hold 256): direct
            // children pass on the dir itself, escapes scan rest.
            roots,
            rootPrefixes: roots.map((root) => {
                const prefix = root.endsWith(sep) ? root : root + sep;
                return this._foldKey(prefix);
            }),
            rootExact: new Set(roots.map((root) => this._foldKey(root))),
            // Dir sensitivity is inherited by every child; decided
            // once so the fast path checks only the basename (a
            // 20000-entry listing otherwise re-splits per entry).
            dirSensitive: this._isSensitiveCandidates(dirNormalized, dirReal, false),
            dirLastSegments: [...new Set([lastSegmentLower(dirNormalized), lastSegmentLower(dirReal)])],
            // Last two segments per spelling, for SENSITIVE_TRIPLES
            // children (System32/config/SAM listed from config/).
            dirLastPairs: [...new Set([lastPairLower(dirNormalized), lastPairLower(dirReal)])],
            dirIsRunUserDir: isRunUserDir(dirNormalized) || isRunUserDir(dirReal),
            // A home dir is listable, but its agent dotdirs are
            // sensitive children (hasHomeAgentDotdir).
            dirIsHomeDir: isHomeDirSegments(segmentsLower(dirNormalized)) || isHomeDirSegments(segmentsLower(dirReal)),
            sensitiveRealMemo: new Map(),
            pseudoDirMemo: new Map(),
            escapeDirMemo: new Map(),
        };
    }

    // Direct-child name sensitivity given the dir verdict is
    // already decided (ctx): basename + boundary pair/triple +
    // run/user agent dirs. Shared by both record paths.
    private _childNameSensitive(ctx: ListingContext, baseLower: string): boolean {
        return (
            isSensitiveSegment(baseLower) ||
            isSensitiveBasename(baseLower) ||
            ctx.dirLastSegments.some((segment) => SENSITIVE_PAIRS.has(`${segment}/${baseLower}`)) ||
            ctx.dirLastPairs.some((pair) => SENSITIVE_TRIPLES.has(`${pair}/${baseLower}`)) ||
            (ctx.dirIsRunUserDir && (baseLower === "gnupg" || baseLower === "keyring")) ||
            (ctx.dirIsHomeDir && HOME_AGENT_DOTDIRS.has(baseLower))
        );
    }

    private _validChildName(name: unknown): name is string {
        return (
            typeof name === "string" &&
            name.length > 0 &&
            name !== "." &&
            name !== ".." &&
            !name.includes(this.path.sep)
        );
    }

    // Fast path: non-symlink direct child named by the listing (on-disk spelling, so join(dirReal,
    // name) is its realpath even case-insensitively). False = needs general path; later symlink
    // swap is caught by canRead/canList re-checking _real vs recorded realPath. Path may be
    // absent (listDir payload no longer carries it); when present it must agree.
    private _recordDirectChild(ctx: ListingContext, entry: ListedEntryInput): boolean {
        if (
            entry.isSymbolicLink !== false ||
            !this._validChildName(entry.name) ||
            (typeof entry.path === "string" && entry.path !== ctx.dirPrefix + entry.name)
        ) {
            return false;
        }
        if (ctx.dirSensitive) return true;
        const baseLower = this._fold(entry.name);
        if (this._childNameSensitive(ctx, baseLower)) return true;
        const realPath = ctx.dirRealPrefix + entry.name;
        const key = this.caseInsensitivePaths ? ctx.keyPrefix + baseLower : ctx.dirPrefix + entry.name;
        const realKey = this.caseInsensitivePaths ? ctx.realKeyPrefix + baseLower : realPath;
        if (this._isProtectedKeys(key, realKey)) return true;
        this._storeListed(ctx, key, realPath, entry, ctx.dirnameKey);
        return true;
    }

    private _recordGeneralEntry(ctx: ListingContext, entry: ListedEntryInput): void {
        if (entry.targetUntouched === true) return;
        const entryPath =
            typeof entry.path === "string"
                ? entry.path
                : this._validChildName(entry.name)
                  ? ctx.dirPrefix + entry.name
                  : null;
        if (entryPath === null) return;
        const normalized = this._normalize(entryPath);
        const isDirectChild = this.path.dirname(normalized) === ctx.dirNormalized;
        // Real path, cheapest exact source first: listDir's async
        // hint, dangling hint, non-symlink direct child by
        // construction (case-sensitive only; realpath may respell
        // case otherwise), else sync realpath. Post-listing swap
        // is caught by canRead/canList re-checking _real.
        const hinted = typeof entry.realPath === "string";
        let realPath = hinted
            ? // A hint in plain-realpath spelling preserves
              // Windows 8.3 components (RUNNER~1) that roots and
              // _real carry expanded, so it would fail the escape
              // prefix check below and go unrecorded. Expand
              // 8.3-looking hints up front; other alias spellings
              // canonicalize on escape rejection below. Canonical
              // hints (the bridge's async form) stay pure CPU.
              /~\d/.test(entry.realPath as string)
                ? this._realOrParent(entry.realPath as string)
                : this._normalize(entry.realPath as string)
            : entry.targetMissing === true
              ? isDirectChild
                  ? ctx.dirRealPrefix + this.path.basename(normalized)
                  : this._realOrParent(entryPath)
              : entry.isSymbolicLink === false && !this.caseInsensitivePaths && isDirectChild
                ? this.path.join(ctx.dirReal, this.path.basename(normalized))
                : this._real(entryPath);
        const key = this._foldKey(normalized);
        // Spelled-side sensitivity: a direct child inherits the
        // dir verdict + name checks (no per-entry split/scan);
        // anything else gets the full scan.
        const spelledSensitive = isDirectChild
            ? ctx.dirSensitive || this._childNameSensitive(ctx, this._fold(this.path.basename(normalized)))
            : this._isSensitivePath(normalized);
        if (spelledSensitive) return;
        // Verdicts run on the hint as spelled first; an escape
        // rejection retries once on the canonical form (alias
        // spellings like darwin /var vs /private/var), with every
        // verdict re-run there, so canonicalization can only
        // reveal the true target, never launder it.
        for (let attempt = 0; ; attempt++) {
            const realKey = this._foldKey(realPath);
            if (this._isProtectedKeys(key, realKey)) return;
            // Real-side sensitivity, memoized per target: symlink
            // farms point thousands of names at one target.
            let realSensitive = realPath === normalized ? false : ctx.sensitiveRealMemo.get(realPath);
            if (realSensitive === undefined) {
                realSensitive = this._isSensitivePath(realPath);
                ctx.sensitiveRealMemo.set(realPath, realSensitive);
            }
            if (realSensitive) return;
            // Pseudo-device check memoized per target dir (one stat
            // per dir, not per entry). A mountpoint entry inside a
            // memoized dir can slip recording, but canRead/canList/
            // canOpen re-run the unmemoized isSensitive before any
            // access, so nothing is reachable through the record.
            const realDir = this.path.dirname(realPath);
            let pseudo = ctx.pseudoDirMemo.get(realDir);
            if (pseudo === undefined) {
                pseudo = this._isOnPseudoFs(realPath);
                ctx.pseudoDirMemo.set(realDir, pseudo);
            }
            if (pseudo) return;
            // Symlink escape: displayed name inside a root, target
            // outside every grant — recording it would chain out.
            // Prefix checks (case-folded when needed) instead of
            // path.relative per root.
            const withinDir = realKey === ctx.dirRealKey || realKey.startsWith(ctx.realKeyPrefix);
            if (!withinDir && !ctx.rootExact.has(realKey)) {
                // Child of a root iff its dir is the root or under it,
                // so the verdict memoizes per target dir.
                const realDirKey = this._foldKey(realDir);
                let dirWithin = ctx.escapeDirMemo.get(realDirKey);
                if (dirWithin === undefined) {
                    const dirPrefix = realDirKey.endsWith(this.path.sep) ? realDirKey : realDirKey + this.path.sep;
                    dirWithin = ctx.rootPrefixes.some((prefix) => dirPrefix.startsWith(prefix));
                    ctx.escapeDirMemo.set(realDirKey, dirWithin);
                }
                if (!dirWithin) {
                    if (attempt === 0 && hinted) {
                        const canonical = this._realOrParent(realPath);
                        if (canonical !== realPath) {
                            realPath = canonical;
                            continue;
                        }
                    }
                    return;
                }
            }
            break;
        }
        this._storeListed(ctx, key, realPath, entry);
    }

    private _storeListed(
        ctx: ListingContext,
        key: string,
        realPath: string,
        entry: ListedEntryInput,
        dirnameKey?: string
    ): void {
        // Delete first so re-listing refreshes LRU recency.
        this._deleteListed(key, dirnameKey);
        this.listedEntries.set(key, {
            realPath,
            dirReal: ctx.dirReal,
            isDirectory: !!entry.isDirectory || !!entry.targetIsDirectory,
            isFile: !!entry.isFile,
        });
        this._indexListed(key, ctx.dirReal, dirnameKey);
    }
    canRead(file: string): boolean {
        if (this.isProtected(file) || this.isSensitive(file)) return false;
        const entry = this.listedEntries.get(this._key(file));
        if (!entry || !entry.isFile) return false;
        // The entry must still resolve to what the listing saw; a
        // swapped symlink target is a different file than displayed.
        return this._sameReal(this._real(file), entry.realPath) && this._withinRoots(entry.realPath);
    }

    // Does this opened-handle stat still name the displayed file? canRead checks path resolution,
    // but a swap between check and open() would serve a different inode under the listed name;
    // comparing handle identity vs listed target closes it, swap-back included. ino 0 (some
    // Windows filesystems) falls back to realpath equality alone.
    matchesListedIdentity(file: string, stat: { dev: number; ino: number }): boolean {
        const entry = this.listedEntries.get(this._key(file));
        if (!entry || !entry.isFile) return false;
        if (!this._sameReal(this._real(file), entry.realPath) || !this._withinRoots(entry.realPath)) return false;
        if (!stat.ino) return true;
        try {
            const target = this.fs.statSync(entry.realPath);
            return !target.ino || (target.dev === stat.dev && target.ino === stat.ino);
        } catch {
            return false;
        }
    }

    recordRead(file: string, identity?: { dev: number; ino: number; mode?: number }): void {
        if (this.isProtected(file) || this.isSensitive(file)) return;
        // Pin identity (dev+ino of resolved target), not just path: a rename/symlink swap between read
        // and save must not redirect the editor write. ino 0 = no usable identity. Read path passes
        // the opened handle's identity, naming the inode actually read.
        let dev: number | null = null;
        let ino: number | null = null;
        let mode: number | null = null;
        try {
            const stat = identity ?? this.fs.statSync(file);
            if (stat.ino) {
                dev = stat.dev;
                ino = stat.ino;
            }
            if (typeof stat.mode === "number") mode = stat.mode & 0o7777;
        } catch {
            // Identity unknown; canWrite falls back to realpath.
        }
        const key = this._key(file);
        // A re-record that could not observe the mode (deleted
        // between write and record) keeps the previous one:
        // save-after-delete still recreates with the original
        // bits instead of falling back to owner-only.
        if (mode === null) mode = this.readFiles.get(key)?.mode ?? null;
        this.readFiles.delete(key);
        this.readFiles.set(key, { realPath: this._real(file), dev, ino, mode });
        while (this.readFiles.size > FsCapabilities.READ_FILES_MAX) {
            this.readFiles.delete(this.readFiles.keys().next().value as string);
        }
    }

    // Permission bits recorded at read time, or null when never
    // observed (editor save-after-delete then recreates 0600).
    recordedMode(file: string): number | null {
        return this.readFiles.get(this._key(file))?.mode ?? null;
    }

    // Does this write-handle stat still name the file that was read? The handle pins the inode, so
    // a swap after open cannot redirect the write; this catches a swap before open.
    matchesRecordedIdentity(file: string, stat: { dev: number; ino: number }): boolean {
        const recorded = this.readFiles.get(this._key(file));
        if (!recorded) return false;
        if (recorded.ino === null) return true;
        return stat.dev === recorded.dev && stat.ino === recorded.ino;
    }

    canWrite(file: string): boolean {
        if (this.isProtected(file) || this.isSensitive(file)) return false;
        const recorded = this.readFiles.get(this._key(file));
        if (!recorded || !this._withinRoots(recorded.realPath)) return false;
        let stat;
        try {
            stat = this.fs.statSync(file);
        } catch {
            // Save-after-delete: recreating is the editor's normal
            // case, but only at the exact target that was read. A
            // parent swapped for a symlink (into ~/.ssh or anywhere
            // else inside a root) resolves elsewhere and is denied,
            // even though the spelled path never changed.
            const target = this._realOrParent(file);
            return this._sameReal(target, recorded.realPath) && this._withinRoots(target);
        }
        // Still exists: must resolve to the same target that was
        // read, and be the same inode (a replaced file at the
        // same path is a different file than the one displayed).
        if (!this._sameReal(this._real(file), recorded.realPath)) return false;
        return this.matchesRecordedIdentity(file, stat);
    }

    // Realpath for a possibly-deleted file (editor
    // save-after-delete): resolve the nearest existing ancestor so a
    // symlinked directory still betrays where the write lands, even
    // when intermediate dirs are missing too (sub/deep/x with sub
    // swapped for a ~/.ssh symlink and deep not yet created there).
    private _realOrParent(p: string): string {
        const normalized = this._normalize(p);
        if (this._isSpelledOnlyPath(normalized)) return normalized;
        // No realpath cache: swap detection is the contract
        // (canRead must see a symlink repointed since the last
        // check), a TTL/same-turn memo measurably breaks it, and
        // stat-validating an entry is the same blocking sync call
        // on a network mount that a cache would exist to avoid.
        const tail: string[] = [];
        let current = normalized;
        for (;;) {
            try {
                // Normalize the realpath result too: Windows
                // native realpath returns the \\?\ form (and expands
                // 8.3 short names the plain walk preserves), and a
                // posix-shaped spelling must land in the same
                // canonical form roots and keys use, or prefix
                // checks miss.
                const real = this._normalize((this.fs.realpathSync.native ?? this.fs.realpathSync)(current));
                return tail.length === 0 ? real : this.path.join(real, ...tail.reverse());
            } catch {
                const parent = this.path.dirname(current);
                if (parent === current) return normalized;
                tail.push(this.path.basename(current));
                current = parent;
            }
        }
    }

    // Where a write to this path actually lands (parent chain
    // resolved for a deleted file): confirm dialogs show this beside
    // the spelled path so approval covers the real target.
    resolveWriteTarget(file: string): string {
        return this._realOrParent(file);
    }

    // statfs f_type magics whose drivers synthesize POSIX mode
    // bits: MSDOS (FAT), exFAT, NTFS (ntfs3 + legacy ntfs).
    private _execBitsSynthesized(file: string): boolean {
        try {
            const type = this.fs.statfsSync?.(file).type;
            return type === 0x4d44 || type === 0x2011bab0 || type === 0x7366746e || type === 0x5346544e;
        } catch {
            return false;
        }
    }

    // Dotfiles/config paths are persistence targets (.bashrc, ~/.config, .git/config): confirm
    // before bridge writes, even after an editor read. Judged on spelled path + realpath so an
    // innocent-named symlink cannot launder one. Also LaunchAgents/Daemons, Windows Startup, VS Code
    // task/launch configs, package.json scripts, XDG launchers, and ordinary source files
    // (hasWriteConfirmExtension). Plain documents never prompt; executable ones do (below).
    requiresWriteConfirmation(file: string): boolean {
        // Protected dirs (themes/keyboards/fonts) prompt on every
        // platform: on macOS/Windows userData has no .config
        // segment, so the segment rules below never fired there.
        if (this.isInProtectedDir(file)) return true;
        // An executable file is a program the user runs: overwriting
        // it is persistence whatever its name. Windows has no exec
        // bit (mode there is synthesized 0666/0444), so the check is
        // POSIX-only; script extensions below cover that side. FAT/
        // exFAT/NTFS mounts on POSIX likewise synthesize mode bits
        // (every file 0755/0777), where the bit carries no per-file
        // signal and prompting on every write only trains blind
        // approval; statfs magic identifies those filesystems.
        // FUSE (ntfs-3g/sshfs share one magic) keeps the prompt:
        // the two cannot be told apart and sshfs bits are real.
        if (this.platform !== "win32") {
            try {
                if (((this.fs.statSync(file).mode ?? 0) & 0o111) !== 0 && !this._execBitsSynthesized(file)) {
                    return true;
                }
            } catch {
                // Missing (save-after-delete): judged by name below.
            }
        }
        for (const candidate of [this._normalize(file), this._realOrParent(file)]) {
            const segments = candidate
                .split(this.path.sep)
                .filter(Boolean)
                .map((segment) => this._fold(segment));
            const base = segments[segments.length - 1] || "";
            if (
                // Any dot segment, not just a dotfile basename:
                // .cargo/config.toml, .emacs.d/init.el, .local/bin,
                // .zed/tasks.json are persistence targets too, and
                // dotfile writes already prompt, so this adds no new
                // prompt class for ordinary project dotfiles.
                segments.some((segment) => segment.length > 1 && segment.startsWith(".")) ||
                base === "package.json" ||
                // Build/task files run commands on the next build.
                base === "makefile" ||
                base === "gnumakefile" ||
                base === "justfile" ||
                base === "taskfile.yml" ||
                base === "taskfile.yaml" ||
                base === "cmakelists.txt" ||
                WRITE_CONFIRM_FILES.has(base) ||
                WRITE_CONFIRM_SUFFIXES.some((suffix) => base.endsWith(suffix)) ||
                // Executable/installer/shortcut/config-apply types
                // (the openPath refused set, shared): overwriting
                // one is persistence even from a text buffer.
                hasWriteConfirmExtension(base) ||
                // Shell scripts and *.config.* (vite/webpack/eslint
                // configs execute at build/tool start) confirm like
                // build files; ordinary source confirms via
                // hasWriteConfirmExtension above.
                /\.(sh|bash|zsh|ksh|fish|ps1|psm1|bat|cmd|vbs|desktop)$/.test(base) ||
                // Tool configs only, anchored at the end:
                // my.config.backup.txt / vite.config.ts.bak are
                // inert copies, not configs a tool will execute.
                /\.config\.(?:js|mjs|cjs|ts|mts|cts|json)$/.test(base) ||
                /^tsconfig(?:\.[^.]+)*\.json$/.test(base) ||
                // Container build recipes run commands at build.
                base === "dockerfile" ||
                base === "containerfile" ||
                base.startsWith("dockerfile.") ||
                base.startsWith("containerfile.") ||
                base.endsWith(".dockerfile") ||
                base.endsWith(".containerfile") ||
                segments.includes("launchagents") ||
                segments.includes("launchdaemons")
            ) {
                return true;
            }
            for (let i = 0; i + 1 < segments.length; i++) {
                const pair = `${segments[i]}/${segments[i + 1]}`;
                if (
                    pair === "programs/startup" ||
                    pair === ".vscode/tasks.json" ||
                    pair === ".vscode/launch.json" ||
                    (segments[i] === "applications" && base.endsWith(".desktop")) ||
                    // PowerShell profiles run at every shell start:
                    // Documents/PowerShell/Microsoft.PowerShell_profile.ps1,
                    // Documents/WindowsPowerShell/profile.ps1 (the
                    // ~/.config/powershell spelling is a dot segment).
                    ((segments[i] === "powershell" || segments[i] === "windowspowershell") &&
                        i + 1 === segments.length - 1 &&
                        (base === "profile.ps1" || base.endsWith("_profile.ps1")))
                ) {
                    return true;
                }
            }
        }
        return false;
    }

    // A listed entry is a capability only while its root grant lives: browsed/cwd roots expire by
    // LRU/cap while listedEntries still holds the row, and a swapped symlink target is not what
    // was displayed. Re-check both, like canRead, instead of trusting the row.
    private _listedStillGranted(target: string): boolean {
        const entry = this.listedEntries.get(this._key(target));
        return !!entry && this._sameReal(this._real(target), entry.realPath) && this._withinRoots(entry.realPath);
    }

    canOpen(target: string): boolean {
        // Sealed files may not open at all, even if also protected.
        // Exact main-owned config files may open in the user's
        // external editor; that grants no bridge read/write.
        const key = this._key(target);
        const realKey = this._key(this._realOrParent(target));
        if (this.sealedFiles.has(key) || this.sealedFiles.has(realKey)) return false;
        if (this.protectedFiles.has(key) || this.protectedFiles.has(realKey)) return true;
        if (this.isSensitive(target)) return false;
        if (this._listedStillGranted(target)) return true;
        const real = this._real(target);
        return this._roots().some((root) => real === root);
    }

    canExists(target: string): boolean {
        // Ungranted UNC: exists would be a share-existence oracle
        // and an SMB connection with no confirmation behind it.
        if (this._isSpelledOnlyPath(this._normalize(target))) return false;
        if (this.isProtected(target) || this._listedStillGranted(target)) return true;
        if (this.isKnownMount(target)) return true;
        // Grant, not ok: the caller filters disk-view mounts, and an ancestor-only path (APFS
        // /System/Volumes/Data above cwd) would be offered only for grantMount to refuse it. Offer
        // only what can be granted or is already inside a grant.
        return this.canList(target).grant;
    }
}

// Display-only (ancestor) listings return names/kinds only — sizes/mtimes of unopened dirs are
// not the renderer's business. Browser renders "--", exactly as for lstat failures. No path:
// every listDir entry is a direct child, so the renderer rebuilds dirpath + name (the payload
// path duplicated the dir prefix 20000 times, ~0.9MiB of JSON on a full listing).
export interface DisplayEntryInput {
    name: string;
    isDirectory?: unknown;
    isFile?: unknown;
    isSymbolicLink?: unknown;
    lstatFailed?: unknown;
}

export interface DisplayEntry {
    name: string;
    kind: number;
}

export function displayOnlyEntries(entries: readonly DisplayEntryInput[]): DisplayEntry[] {
    return entries.map((entry) => ({
        name: entry.name,
        kind:
            (entry.isDirectory ? FS_ENTRY_KIND.directory : 0) |
            (entry.isFile ? FS_ENTRY_KIND.file : 0) |
            (entry.isSymbolicLink ? FS_ENTRY_KIND.symlink : 0) |
            (entry.lstatFailed ? FS_ENTRY_KIND.lstatFailed : 0),
    }));
}

// Canonical Windows UNC spelling (\\server\share\...) for every
// form that reaches a network share: plain UNC, extended/device
// UNC (\\?\UNC\..., \\.\UNC\..., \??\UNC\...), and the MUP /
// LanmanRedirector device namespace (\\?\GLOBALROOT\Device\Mup\
// server\share, \Device\Mup\...). Null for local paths (drive
// letters incl. \\?\C:\..., \\.\pipe\..., other devices). A
// server-only spelling canonicalizes to \\server (no share): it
// still names a network host, so callers must not touch it, but
// it is never a grant candidate. NOT verified on real Windows.
export function canonicalUncPath(p: string): string | null {
    const spelled = p.replace(/\//g, "\\");
    let rest: string | null = null;
    const plain = /^\\\\([^\\]+)(?:\\([\s\S]*))?$/.exec(spelled);
    if (plain && plain[1] !== "." && plain[1] !== "?" && plain[1] !== "??") {
        const tail = plain[2] ? `\\${plain[2]}` : "";
        return stripTrailingSeparator(`\\\\${plain[1]}${tail}`);
    }
    if (plain) {
        rest = plain[2] ?? "";
    } else if (/^\\\?\?\\/.test(spelled)) {
        rest = spelled.slice(4);
    } else if (/^\\Device(?:\\|$)/i.test(spelled)) {
        rest = spelled.slice(1);
    }
    if (rest === null) return null;
    const unc = /^UNC(?:\\([\s\S]*))?$/i.exec(rest);
    if (unc) return stripTrailingSeparator(unc[1] ? `\\\\${unc[1]}` : "\\\\");
    const device = /^(?:GLOBALROOT\\)?Device\\([^\\]+)(?:\\([\s\S]*))?$/i.exec(rest);
    if (device && /^(?:mup|.*redirector)$/i.test(device[1] as string)) {
        // MUP form may carry a provider segment: Mup\;LanmanRedirector\server\share.
        const tail = (device[2] ?? "").replace(/^;[^\\]+(?:\\|$)/, "");
        return stripTrailingSeparator(tail ? `\\\\${tail}` : "\\\\");
    }
    return null;
}

function stripTrailingSeparator(p: string): string {
    return p.length > 2 && p.endsWith("\\") ? p.slice(0, -1) : p;
}

// Windows UNC share root, any spelling (see canonicalUncPath): a
// mount root by form, like a drive root, so disk-view UNC mounts
// are grantable after confirmation. Subpaths and server-only
// spellings are not candidates. NOT verified on real Windows.
export function isUncShareRoot(dir: string): boolean {
    const canonical = canonicalUncPath(dir);
    return canonical !== null && /^\\\\[^\\]+\\[^\\]+$/.test(canonical);
}

// macOS mount candidates: root volume + every /Volumes directory (no /proc/mounts; blockDevices
// does not cover grantMount's known set). Injected lookups for tests; unreadable /Volumes
// yields just "/". Entries are often symlinks (boot -> "/"): resolve + dedupe so the set holds
// the real path the grant covers. APFS volumes /Volumes does not list stay ungrantable.
export function darwinMountRoots(
    listVolumes: () => string[],
    isDirectory: (volumePath: string) => boolean,
    realpath: (volumePath: string) => string = (volumePath) => volumePath
): string[] {
    let names: string[];
    try {
        names = listVolumes();
    } catch {
        return ["/"];
    }
    const volumes = names
        .filter((name) => typeof name === "string" && name.length > 0 && !name.includes("/"))
        .map((name) => `/Volumes/${name}`)
        .filter((volumePath) => {
            try {
                return isDirectory(volumePath);
            } catch {
                return false;
            }
        })
        .map((volumePath) => {
            try {
                return realpath(volumePath);
            } catch {
                return volumePath;
            }
        })
        .filter((volumePath) => volumePath.startsWith("/"));
    const unique = [...new Set(volumes)].filter((volumePath) => volumePath !== "/").sort();
    return ["/", ...unique];
}
