// View bundling: Bun.build + Svelte, no Vite. Staging (build/view/) maps to views/mainview/,
// layout mirrors src/ so lazy-load paths work: generated index.html (stylesheet order below),
// main.js + chunks, assets/<subset> byte-identical (renderer path loads only; main-only assets
// ship once in the main copy), node_modules/** only browser libs loaded by path (LIB_COPIES).
// UMD libs (fit/howler/smoothie) copied unprocessed, lazily loaded as window globals —
// bundling would front-load parse cost and break the globals contract. ESM libs (xterm core/
// webgl/ligatures/pdfjs) dynamic-imported by path, upstream-minified builds unprocessed;
// pdfjs cmaps/standard_fonts ship whole: per-document choice is unknowable at build time and
// pruning silently breaks CJK/legacy PDFs. augmented-ui CSS copied, link order kept.
// encom-globe: Bun.build iife+minify, NO external; external:["*"] shims its internal require
// to an undefined __require. Everything else bundled from entry.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sveltePlugin } from "./svelte-plugin.ts";

const root = path.join(import.meta.dirname, "..");
const dev = process.argv.includes("--dev");
const entry = path.join(root, "src/renderer/main.ts");
const outdir = path.join(root, "build/view");
const srcDir = path.join(root, "src");

// [package-relative source, staging-relative dest]: dest keeps the exact node_modules/... paths
// renderer loads by string. Exported for the vendor smoke test pinning xterm/webgl .mjs paths.
export const LIB_COPIES: Array<[string, string]> = [
    ["@xterm/xterm/lib/xterm.mjs", "node_modules/@xterm/xterm/lib/xterm.mjs"],
    ["@xterm/addon-fit/lib/addon-fit.js", "node_modules/@xterm/addon-fit/lib/addon-fit.js"],
    ["@xterm/addon-webgl/lib/addon-webgl.mjs", "node_modules/@xterm/addon-webgl/lib/addon-webgl.mjs"],
    ["@xterm/addon-ligatures/lib/addon-ligatures.mjs", "node_modules/@xterm/addon-ligatures/lib/addon-ligatures.mjs"],
    // Upstream min build; dest name kept so the renderer's
    // loadScriptOnce path is unchanged.
    ["howler/dist/howler.min.js", "node_modules/howler/dist/howler.js"],
    ["smoothie/smoothie.js", "node_modules/smoothie/smoothie.js"],
    ["augmented-ui/augmented-ui.min.css", "node_modules/augmented-ui/augmented-ui.min.css"],
    ["pdfjs-dist/legacy/build/pdf.min.mjs", "node_modules/pdfjs-dist/legacy/build/pdf.min.mjs"],
    ["pdfjs-dist/legacy/build/pdf.worker.min.mjs", "node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs"],
    ["pdfjs-dist/cmaps", "node_modules/pdfjs-dist/cmaps"],
    ["pdfjs-dist/standard_fonts", "node_modules/pdfjs-dist/standard_fonts"],
    // DocReader passes wasmUrl/iccUrl (JBIG2/OpenJPEG/QCMS decoders).
    ["pdfjs-dist/wasm", "node_modules/pdfjs-dist/wasm"],
    ["pdfjs-dist/iccs", "node_modules/pdfjs-dist/iccs"],
];

// LIB_COPIES sources minified via Bun.Transpiler (smoothie has no upstream min build;
// ligatures is mostly license comments). Transform only: Bun.build iife breaks
// smoothie's UMD wrapper; transpiler keeps globals + ligatures ESM export (smoke-tested).
const MINIFY_TRANSFORM = new Set(["smoothie/smoothie.js", "@xterm/addon-ligatures/lib/addon-ligatures.mjs"]);

// CSP for views://: 'self' + explicit views: scheme (custom-scheme 'self' matching varies).
// Loopback ports cannot be pinned (terminal port is a setting + bind-retry shifts it, the
// file-bytes port is ephemeral) and CSP has no port ranges, so loopback http is narrowed by
// path prefix to the side channel's three routes instead; ws stays any-port (terminal path
// is "/"). The servers themselves bind 127.0.0.1 and require per-launch tokens, and the
// file-bytes CORS reflects only views://. No unsafe-inline/eval for scripts; style keeps
// unsafe-inline for style attrs + theme <style>.
export const CSP = [
    "default-src 'none'",
    "script-src 'self' views:",
    "style-src 'self' views: 'unsafe-inline'",
    "img-src 'self' views: data: http://127.0.0.1:*/media/",
    "media-src 'self' views: http://127.0.0.1:*/media/",
    "font-src 'self' views: data: http://127.0.0.1:*/fonts/",
    "connect-src 'self' views: ws://127.0.0.1:* http://127.0.0.1:*/bytes/",
    "worker-src 'self' views: blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
].join("; ");

// Stylesheet order is visual contract (cascade).
// Panel CSS stays lazy: renderer appends those links at boot.
export function indexHtml(): string {
    return `<!doctype html>
<html lang="en">
    <head>
        <meta charset="utf-8" />
        <meta http-equiv="Content-Security-Policy" content="${CSP}" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>eDEX-UI</title>
        <link rel="stylesheet" href="node_modules/augmented-ui/augmented-ui.min.css" />
        <link rel="stylesheet" href="assets/css/main.css" />
        <link rel="stylesheet" href="assets/css/modal.css" />
        <link rel="stylesheet" href="assets/css/boot_screen.css" />
        <link rel="stylesheet" href="assets/css/main_shell.css" />
        <link rel="stylesheet" href="assets/css/extra_ratios.css" />
    </head>
    <body class="solidBackground">
        <script type="module" src="main.js"></script>
    </body>
</html>
`;
}

// Vendor transforms exported for the smoke test so it exercises the exact build config, not a
// copy. Importing this module must not run the build: main() is import.meta.main guarded.
export async function buildEncomGlobe(outdir: string): Promise<Bun.BuildOutput> {
    assertSupportedBunVersion();
    return Bun.build({
        entrypoints: [path.join(srcDir, "assets", "vendor", "encom-globe.js")],
        outdir,
        target: "browser",
        format: "iife",
        minify: true,
        naming: "encom-globe.js",
    });
}

// grid.json and file-icons.json are pretty-printed but only parsed at runtime: ship
// minified. Parse+stringify preserves values exactly (deep-equal pinned).
export function minifyJson(source: string): string {
    return JSON.stringify(JSON.parse(source) as unknown);
}

export function minifyClassicScript(source: string): string {
    assertSupportedBunVersion();
    // `minify` is runtime-supported but not yet in the
    // TranspilerOptions types; the cast is the whole gap.
    const transpiler = new Bun.Transpiler({
        minify: { whitespace: true, identifiers: true, syntax: true },
    } as Bun.TranspilerOptions);
    return transpiler.transformSync(source, "js");
}

// Vendor minify above is only correct on Bun >= 1.5 (package.json engines): 1.4.x rewrites
// encom-globe's `typeof require` guard to a bare, undefined `__require` and smoothie's UMD
// tail `this` to `exports`, shipping scripts that throw ReferenceError in the renderer while
// the build exits 0. Fail loudly instead of staging a broken globe/charts.
export function assertSupportedBunVersion(version: string = Bun.version): void {
    const [major = 0, minor = 0] = version.split(".").map((part) => Number.parseInt(part, 10) || 0);
    if (major < 1 || (major === 1 && minor < 5)) {
        throw new Error(
            `build-view requires Bun >= 1.5.0 (running ${version}): older minifiers break the ` +
                "encom-globe/smoothie vendor scripts (__require/exports ReferenceErrors at runtime)."
        );
    }
}

// Every LIB_COPIES entry is loaded by path at runtime; a missing
// one ships a view whose terminal/charts/PDF die on first use, so
// fail before staging is touched. Exported for the regression test.
export function resolveLibCopies(roots: string[] = [path.join(root, "node_modules")]): Array<[string, string, string]> {
    const resolved: Array<[string, string, string]> = [];
    const missing: string[] = [];
    for (const [src, dest] of LIB_COPIES) {
        const found = roots.map((nm) => path.join(nm, src)).find((candidate) => fs.existsSync(candidate));
        if (found) resolved.push([src, dest, found]);
        else missing.push(src);
    }
    if (missing.length > 0) {
        throw new Error(
            `${missing.length} renderer lib path(s) not found (run bun install):\n  ` + missing.join("\n  ")
        );
    }
    return resolved;
}

let stagedBytes = 0;
let stagedFiles = 0;

// Incremental cache for the vendor minify + LIB_COPIES staging
// (build/view-cache/, beside the wiped staging dir): keyed by
// input content hash (stat-short-circuited, see cacheKey), so a
// hit stages byte-identical output and any input change misses
// and takes the old path. Transform keys
// also carry the Bun version (minifier output is version-shaped);
// bump CACHE_VERSION when a transform or the staged shape changes
// in a way the input hash cannot see. Staging copies from the
// cache, never hardlinks: an in-place edit of a staged file
// must not corrupt the cache entry the next build stages.
// build/ is disposable, deleting it resets the cache.
const cacheDir = path.join(root, "build/view-cache");
const CACHE_VERSION = "2";

// Transform cache keys carry this file's own hash: the globe /
// minify / minify-json outputs are shaped by code here (flags,
// JSON handling), which the input hash alone cannot see.
let selfHash: string | null = null;
function buildViewSelfHash(): string {
    selfHash ??= createHash("sha256")
        .update(fs.readFileSync(import.meta.path))
        .digest("hex");
    return selfHash;
}

function hashTree(hasher: ReturnType<typeof createHash>, from: string, rel: string): void {
    if (fs.statSync(from).isDirectory()) {
        // Directory markers: an empty dir added/removed must miss,
        // not stage the old tree shape.
        hasher.update(`${rel}/\0dir\0`);
        for (const name of fs.readdirSync(from).sort()) hashTree(hasher, path.join(from, name), `${rel}/${name}`);
    } else {
        hasher.update(rel);
        hasher.update(fs.readFileSync(from));
    }
}

// Stat fingerprint of an input tree: rel path + size + mtime +
// ctime + inode per file, no content reads. ctime cannot be
// reset by utimes and the inode changes on replace, so the
// only stale-hit window left is an in-place rewrite that also
// preserves size and mtime within the same ctime tick — the
// make-style tradeoff that keeps warm builds from re-reading
// ~9MB of LIB_COPIES payloads (pdfjs cmaps/wasm) every run.
// Directory markers keep empty dirs visible to the fingerprint.
// win32 is excluded from the shortcut entirely (see cacheKey):
// there ctime is creation time (an in-place rewrite does not
// move it) and ino is not a stable file identity, so a stat
// match proves nothing and inputs are content-hashed instead.
function statFingerprint(from: string, rel: string, parts: string[]): void {
    const stat = fs.statSync(from);
    if (stat.isDirectory()) {
        parts.push(`${rel}/:dir`);
        for (const name of fs.readdirSync(from).sort()) {
            statFingerprint(path.join(from, name), `${rel}/${name}`, parts);
        }
    } else {
        parts.push(`${rel}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`);
    }
}

function fileStatFingerprint(file: string): string {
    const stat = fs.statSync(file);
    return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
}

// cacheKey short-circuit index (cacheDir/cache-key-index.json):
// kind+extra+input -> { stat fingerprint, content key }. A stat
// match reuses the recorded content key without hashing the
// tree; any stat change falls back to the full content hash
// below, so keys stay content-addressed and a changed input
// still misses. The index is advisory: a missing/corrupt index
// or a vanished cache entry only costs a re-hash/repopulate.
interface CacheKeyIndexEntry {
    stat: string;
    key: string;
}

let cacheKeyIndex: Record<string, CacheKeyIndexEntry> | null = null;
let cacheKeyIndexDirty = false;

function readCacheKeyIndex(): Record<string, CacheKeyIndexEntry> {
    if (cacheKeyIndex) return cacheKeyIndex;
    try {
        const parsed = JSON.parse(fs.readFileSync(path.join(cacheDir, "cache-key-index.json"), "utf8")) as unknown;
        cacheKeyIndex = parsed && typeof parsed === "object" ? (parsed as Record<string, CacheKeyIndexEntry>) : {};
        // Drop previous CACHE_VERSION entries: they can never
        // hit again and would keep their cache entries
        // "referenced" against the prune forever.
        for (const indexKey of Object.keys(cacheKeyIndex)) {
            if (!indexKey.startsWith(`${CACHE_VERSION}\0`)) {
                delete cacheKeyIndex[indexKey];
                cacheKeyIndexDirty = true;
            }
        }
    } catch {
        cacheKeyIndex = {};
    }
    return cacheKeyIndex;
}

function writeCacheKeyIndex(): void {
    if (!cacheKeyIndexDirty || !cacheKeyIndex) return;
    fs.mkdirSync(cacheDir, { recursive: true });
    const tmp = path.join(cacheDir, `.cache-key-index-${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(cacheKeyIndex));
    fs.renameSync(tmp, path.join(cacheDir, "cache-key-index.json"));
    cacheKeyIndexDirty = false;
}

function cacheKey(kind: string, input: string, extra: string): string {
    // win32: no stat shortcut (see statFingerprint) — always
    // content-hash, and do not record a stat the next run
    // would wrongly trust.
    const trustStat = process.platform !== "win32";
    const parts: string[] = [];
    if (trustStat) statFingerprint(input, path.basename(input), parts);
    const stat = parts.join("\n");
    const index = readCacheKeyIndex();
    const indexKey = `${CACHE_VERSION}\0${kind}\0${extra}\0${input}`;
    const recorded = index[indexKey];
    if (trustStat && recorded && recorded.stat === stat && typeof recorded.key === "string") return recorded.key;
    const hasher = createHash("sha256");
    hasher.update(CACHE_VERSION);
    hasher.update(kind);
    hasher.update(extra);
    hashTree(hasher, input, path.basename(input));
    const key = hasher.digest("hex");
    if (trustStat) {
        index[indexKey] = { stat, key };
        cacheKeyIndexDirty = true;
    }
    return key;
}

// Exported for the cache-aliasing regression test. Reflink
// (COPYFILE_FICLONE) where the filesystem supports it: staged
// bytes are copy-on-write, so an in-place edit of a staged file
// still cannot corrupt the cache entry (unlike a hardlink), and
// warm staging stops re-copying ~10MiB. libuv falls back to a
// plain copy when reflinks are unsupported; the catch covers
// runtimes that surface the error instead.
export function copyTree(from: string, to: string): void {
    copyTreeInto(from, to, true);
}

// Only the top-level file needs its parent created: a nested
// file's parent is the directory branch above it, already made.
// Re-running recursive mkdir per file was pure syscall overhead
// on every warm staging (pdfjs cmaps/fonts, worst on win32).
function copyTreeInto(from: string, to: string, topLevel: boolean): void {
    const stat = fs.statSync(from);
    if (stat.isDirectory()) {
        fs.mkdirSync(to, { recursive: true });
        for (const name of fs.readdirSync(from)) copyTreeInto(path.join(from, name), path.join(to, name), false);
        return;
    }
    if (topLevel) fs.mkdirSync(path.dirname(to), { recursive: true });
    try {
        fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
    } catch {
        fs.rmSync(to, { force: true });
        fs.copyFileSync(from, to);
    }
    stagedBytes += stat.size;
    stagedFiles++;
}

// populate(tmp) must create the staged file/tree at tmp; it is
// renamed into the cache whole, so a cache entry is never
// half-written (a concurrent build that loses the rename race
// stages the winner's identical entry).
const referencedCacheKeys = new Set<string>();

async function ensureCacheEntry(key: string, populate: (tmp: string) => Promise<void>): Promise<string> {
    referencedCacheKeys.add(key);
    const entry = path.join(cacheDir, key);
    if (!fs.existsSync(entry)) {
        fs.mkdirSync(cacheDir, { recursive: true });
        const tmp = path.join(
            cacheDir,
            `.tmp-${process.pid}-${key.slice(0, 12)}-${Math.random().toString(36).slice(2)}`
        );
        try {
            await populate(tmp);
            fs.renameSync(tmp, entry);
        } catch (err) {
            fs.rmSync(tmp, { recursive: true, force: true });
            if (!fs.existsSync(entry)) throw err;
        }
    }
    return entry;
}

async function stageCached(key: string, dest: string, populate: (tmp: string) => Promise<void>): Promise<void> {
    copyTree(await ensureCacheEntry(key, populate), dest);
}

// Cache prune: entries are content-keyed, so every input change
// orphans the old entry and build/view-cache grew without bound.
// Referenced = this run's keys + both bundle manifests' keys +
// every key in the stat index (copy/minify entries for the mode
// not built this run). Unreferenced entries older than maxAgeMs
// are evicted; past maxBytes the oldest unreferenced go first,
// but never anything younger than an hour — a concurrent build
// may have just created an entry its manifest/index does not
// reference yet. Exported for the prune test.
export function pruneViewCache(
    dir: string,
    referenced: ReadonlySet<string>,
    options: { now?: number; maxAgeMs?: number; maxBytes?: number } = {}
): string[] {
    const now = options.now ?? Date.now();
    const maxAgeMs = options.maxAgeMs ?? 7 * 24 * 60 * 60 * 1000;
    const maxBytes = options.maxBytes ?? 256 * 1024 * 1024;
    if (!fs.existsSync(dir)) return [];
    const sizeOf = (target: string): number => {
        const stat = fs.statSync(target);
        if (!stat.isDirectory()) return stat.size;
        return fs.readdirSync(target).reduce((sum, name) => sum + sizeOf(path.join(target, name)), 0);
    };
    const entries = fs
        .readdirSync(dir, { withFileTypes: true })
        // Only content-key entries (64-hex names); manifests, the
        // stat index and in-flight .tmp-* dirs are not prunable.
        .filter((entry) => /^[0-9a-f]{64}$/.test(entry.name))
        .map((entry) => {
            const target = path.join(dir, entry.name);
            return { name: entry.name, target, mtimeMs: fs.statSync(target).mtimeMs };
        });
    const evicted: string[] = [];
    const evict = (entry: (typeof entries)[number]): void => {
        fs.rmSync(entry.target, { recursive: true, force: true });
        evicted.push(entry.name);
    };
    const unreferenced = entries.filter((entry) => !referenced.has(entry.name)).sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of unreferenced) {
        if (now - entry.mtimeMs > maxAgeMs) evict(entry);
    }
    // Entry sizes are walked only when the byte cap can still
    // evict something: the common warm build (nothing
    // unreferenced left) skips stat-ing every cached file.
    const remaining = unreferenced.filter(
        (entry) => !evicted.includes(entry.name) && now - entry.mtimeMs > 60 * 60 * 1000
    );
    if (remaining.length === 0) return evicted;
    const bytesOf = new Map(
        entries.map((entry) => [entry.name, evicted.includes(entry.name) ? 0 : sizeOf(entry.target)])
    );
    let totalBytes = [...bytesOf.values()].reduce((sum, bytes) => sum + bytes, 0);
    for (const entry of unreferenced) {
        if (totalBytes <= maxBytes) break;
        if (evicted.includes(entry.name)) continue;
        if (now - entry.mtimeMs <= 60 * 60 * 1000) continue;
        totalBytes -= bytesOf.get(entry.name) ?? 0;
        evict(entry);
    }
    return evicted;
}

// Bundle cache: Bun.build is the warm-build cost, so skip it when
// nothing it reads has changed. The manifest (in cacheDir) records
// the previous build's exact input set from Bun's metafile with a
// content hash per input; a hit requires every input byte-identical
// plus a fingerprint over everything the metafile cannot see: this
// file (build config), the svelte plugin, package.json/bun.lock
// (dependency + compiler versions), bunfig/tsconfig, the dev flag,
// the Bun version, cwd (metafile paths and embedded paths are
// cwd-shaped), and the file-name listing of src/ + the devkit API
// (an added file can change resolution without touching an input).
// Outputs stage through the same content-keyed cache as copies, so
// a hit is byte-identical to the build that populated it.
interface BundleManifestInput {
    hash: string;
    // Stat fingerprint at hash time; a match skips re-hashing
    // the input on warm builds (same tradeoff and win32
    // exclusion as cacheKey). Absent in pre-stat manifests,
    // which hash-check once and then record it.
    stat?: string;
}

interface BundleManifest {
    fingerprint: string;
    key: string;
    inputs: Record<string, BundleManifestInput>;
    outputs: string[];
}

function hashFile(file: string): string {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function hashNames(hasher: ReturnType<typeof createHash>, dir: string, rel: string): void {
    if (!fs.existsSync(dir)) {
        hasher.update(`${rel}/<missing>`);
        return;
    }
    for (const name of fs.readdirSync(dir).sort()) {
        // src/node_modules is gitignored install residue (absent
        // in a fresh checkout/CI) and walking it cost ~1000
        // entries per fingerprint. Excluding it is sound the
        // same way the root node_modules listing is not hashed:
        // bun.lock in the fingerprint pins dependency versions,
        // and any file there that actually enters the bundle is
        // a metafile input whose content hash is checked. Only
        // a resolution change caused purely by adding a file
        // there is unseen — identical to root node_modules.
        if (rel === "src" && name === "node_modules") continue;
        const child = path.join(dir, name);
        // lstat: a broken symlink must not throw.
        if (fs.lstatSync(child).isDirectory()) hashNames(hasher, child, `${rel}/${name}`);
        else hasher.update(`${rel}/${name}\n`);
    }
}

function bundleFingerprint(): string {
    const hasher = createHash("sha256");
    hasher.update(CACHE_VERSION);
    hasher.update(dev ? "dev" : "prod");
    hasher.update(Bun.version);
    hasher.update(process.cwd());
    for (const rel of [
        "tools/build-view.ts",
        "tools/svelte-plugin.ts",
        "package.json",
        "bun.lock",
        "bunfig.toml",
        "tsconfig.json",
    ]) {
        const file = path.join(root, rel);
        hasher.update(rel);
        if (fs.existsSync(file)) hasher.update(fs.readFileSync(file));
    }
    hashNames(hasher, srcDir, "src");
    hashNames(hasher, path.join(root, ".hutch", "devkit", "api"), "devkit-api");
    return hasher.digest("hex");
}

// Per-mode manifest: dev and prod builds alternate (start vs
// build:stable) and must not evict each other's cache.
function bundleManifestPath(): string {
    return path.join(cacheDir, dev ? "bundle-manifest-dev.json" : "bundle-manifest.json");
}

function readBundleManifest(): BundleManifest | null {
    try {
        const parsed = JSON.parse(fs.readFileSync(bundleManifestPath(), "utf8")) as unknown;
        if (!parsed || typeof parsed !== "object") return null;
        const manifest = parsed as Partial<BundleManifest>;
        if (
            typeof manifest.fingerprint !== "string" ||
            typeof manifest.key !== "string" ||
            !manifest.inputs ||
            typeof manifest.inputs !== "object" ||
            !Array.isArray(manifest.outputs)
        ) {
            return null;
        }
        // Normalize the pre-stat format (rel -> hash string).
        const inputs: Record<string, BundleManifestInput> = {};
        for (const [rel, value] of Object.entries(manifest.inputs as Record<string, unknown>)) {
            if (typeof value === "string") inputs[rel] = { hash: value };
            else if (value && typeof value === "object" && typeof (value as BundleManifestInput).hash === "string") {
                inputs[rel] = value as BundleManifestInput;
            } else return null;
        }
        return { fingerprint: manifest.fingerprint, key: manifest.key, inputs, outputs: manifest.outputs };
    } catch {
        return null;
    }
}

// True when every recorded input is byte-identical. Stat match
// short-circuits the content hash (except win32, see cacheKey);
// a stat mismatch falls back to hashing, and a hash match then
// refreshes the recorded stat in place (manifestDirty) so the
// next warm build short-circuits. A missing input is a rebuild,
// not an error: the fingerprint's name listing already changed.
let bundleManifestDirty = false;

function bundleInputsUnchanged(manifest: BundleManifest): boolean {
    const trustStat = process.platform !== "win32";
    for (const [rel, input] of Object.entries(manifest.inputs)) {
        const file = path.join(root, rel);
        if (!fs.existsSync(file)) return false;
        if (trustStat && input.stat !== undefined && input.stat === fileStatFingerprint(file)) continue;
        if (hashFile(file) !== input.hash) return false;
        if (trustStat) {
            input.stat = fileStatFingerprint(file);
            bundleManifestDirty = true;
        }
    }
    return true;
}

function writeBundleManifest(manifest: BundleManifest): void {
    fs.mkdirSync(cacheDir, { recursive: true });
    const tmp = path.join(cacheDir, `.bundle-manifest-${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(manifest));
    fs.renameSync(tmp, bundleManifestPath());
}

async function main(): Promise<void> {
    assertSupportedBunVersion();
    if (!fs.existsSync(entry)) throw new Error(`view entry not found: ${path.relative(root, entry)}`);
    const libCopies = resolveLibCopies();
    // outdir is a fixed staging path, never caller input: refuse
    // to rm anything else if that ever changes.
    if (outdir !== path.join(root, "build/view")) throw new Error(`refusing to clear unexpected outdir: ${outdir}`);
    fs.rmSync(outdir, { recursive: true, force: true });
    fs.mkdirSync(outdir, { recursive: true });

    // Bundle, globe and copies write disjoint paths under outdir,
    // so run them concurrently.
    const buildBundleTo = async (dir: string): Promise<Bun.BuildOutput> => {
        const result = await Bun.build({
            entrypoints: [entry],
            outdir: dir,
            target: "browser",
            format: "esm",
            splitting: true,
            minify: !dev,
            sourcemap: "none",
            naming: { entry: "main.js", chunk: "[name]-[hash].js" },
            // Runtime-copied libs (LIB_COPIES) dynamic-imported by
            // path from the bundle root: pdfjs, xterm core,
            // addon-webgl, addon-ligatures.
            external: ["./node_modules/*"],
            metafile: true,
            plugins: [
                sveltePlugin({ dev }),
                {
                    // electrobun/view resolves from the Hutch-projected
                    // SDK (.hutch/devkit, `hutch electrobun sync`), not
                    // node_modules.
                    name: "electrobun-sdk",
                    setup(build) {
                        build.onResolve({ filter: /^electrobun\/view$/ }, () => ({
                            path: path.join(root, ".hutch", "devkit", "api", "browser", "index.ts"),
                        }));
                    },
                },
            ],
        });
        if (!result.success) {
            for (const log of result.logs) console.error(log);
            throw new Error("Bun.build failed: view");
        }
        return result;
    };

    const logBundleOutputs = (names: string[]): void => {
        for (const name of names) {
            console.log(`bundle: ${name} ${(fs.statSync(path.join(outdir, name)).size / 1024).toFixed(1)} KiB`);
        }
    };

    const bundle = async (): Promise<void> => {
        const fingerprint = bundleFingerprint();
        const manifest = readBundleManifest();
        if (
            manifest &&
            manifest.fingerprint === fingerprint &&
            fs.existsSync(path.join(cacheDir, manifest.key)) &&
            bundleInputsUnchanged(manifest)
        ) {
            await stageCached(manifest.key, outdir, async (tmp) => {
                // Entry vanished between the check and staging:
                // rebuild into the cache slot instead of failing.
                fs.mkdirSync(tmp, { recursive: true });
                await buildBundleTo(tmp);
            });
            logBundleOutputs(manifest.outputs);
            console.log("bundle: cached (inputs unchanged)");
            if (bundleManifestDirty) writeBundleManifest(manifest);
            return;
        }
        const result = await buildBundleTo(outdir);
        for (const out of result.outputs) {
            stagedBytes += out.size;
            stagedFiles++;
        }
        const outputNames = result.outputs.map((out) => path.basename(out.path)).sort();
        logBundleOutputs(outputNames);
        // Populate the cache for the next run. Input hashes are
        // taken after the build; a file changed mid-build then
        // mismatches on the next run and rebuilds (never serves
        // the stale output under the new hash).
        if (result.metafile) {
            const inputs: Record<string, BundleManifestInput> = {};
            const missingInputs: string[] = [];
            for (const input of Object.keys(result.metafile.inputs)) {
                const abs = path.resolve(process.cwd(), input);
                // A metafile input that is not on disk must fail
                // loud: silently dropping it would let the next
                // run serve this bundle after that input changes.
                if (!fs.existsSync(abs)) missingInputs.push(input);
                else {
                    inputs[path.relative(root, abs)] =
                        process.platform === "win32"
                            ? { hash: hashFile(abs) }
                            : { hash: hashFile(abs), stat: fileStatFingerprint(abs) };
                }
            }
            if (missingInputs.length > 0) {
                throw new Error(
                    `${missingInputs.length} bundle input(s) from the metafile not found on disk:\n  ` +
                        missingInputs.join("\n  ")
                );
            }
            const keyHasher = createHash("sha256");
            keyHasher.update(fingerprint);
            for (const rel of Object.keys(inputs).sort()) keyHasher.update(`${rel}:${inputs[rel]?.hash}\n`);
            const key = keyHasher.digest("hex");
            await ensureCacheEntry(key, async (tmp) => {
                fs.mkdirSync(tmp, { recursive: true });
                for (const name of outputNames) fs.copyFileSync(path.join(outdir, name), path.join(tmp, name));
            });
            writeBundleManifest({ fingerprint, key, inputs, outputs: outputNames });
        }
    };

    const globe = async (): Promise<void> => {
        // encom-globe: iife + minify, nothing external (see header).
        // Transpiler alone drops the typeof require guard the
        // browserify bundle relies on.
        const source = path.join(srcDir, "assets", "vendor", "encom-globe.js");
        await stageCached(
            cacheKey("encom-globe", source, `${Bun.version}:${buildViewSelfHash()}`),
            path.join(outdir, "assets", "vendor", "encom-globe.js"),
            async (tmp) => {
                const tmpDir = `${tmp}.out`;
                fs.mkdirSync(tmpDir, { recursive: true });
                try {
                    const result = await buildEncomGlobe(tmpDir);
                    if (!result.success) {
                        for (const log of result.logs) console.error(log);
                        throw new Error("Bun.build failed: encom-globe");
                    }
                    fs.renameSync(path.join(tmpDir, "encom-globe.js"), tmp);
                } finally {
                    fs.rmSync(tmpDir, { recursive: true, force: true });
                }
            }
        );
    };

    const copies = async (): Promise<void> => {
        // Assets byte-identical: CSS must not go through Bun's pipeline (lightningcss re-serializes).
        // Subset only: other src/assets is main-read and ships in electrobun's main copy.
        // Renderer path loads: css/*, audio/*, vendor/encom-globe.js, misc/grid.json.
        await Promise.all(
            ["css", "audio"].map((rel) => {
                const from = path.join(srcDir, "assets", rel);
                return stageCached(cacheKey("copy", from, rel), path.join(outdir, "assets", rel), async (tmp) => {
                    await fs.promises.cp(from, tmp, { recursive: true });
                });
            })
        );
        // Minified JSON through the cache too: re-parsing the
        // ~5MB of grid/file-icons JSON was warm-build floor.
        const stageMinifiedJson = async (source: string, dest: string): Promise<void> => {
            await stageCached(cacheKey("minify-json", source, buildViewSelfHash()), dest, async (tmp) => {
                fs.writeFileSync(tmp, minifyJson(fs.readFileSync(source, "utf8")));
            });
        };
        await stageMinifiedJson(
            path.join(srcDir, "assets", "misc", "grid.json"),
            path.join(outdir, "assets", "misc", "grid.json")
        );

        // file-icons.json ships in the main copy, not the view: stage minified beside view staging
        // for electrobun's mainAssetCopyMap. Outside outdir — inside would duplicate it.
        const iconsDest = path.join(path.dirname(outdir), "main-assets", "icons", "file-icons.json");
        const stagedBeforeIcons = stagedBytes;
        const filesBeforeIcons = stagedFiles;
        await stageMinifiedJson(path.join(srcDir, "assets", "icons", "file-icons.json"), iconsDest);
        // Not part of the view staging totals logged below.
        stagedBytes = stagedBeforeIcons;
        stagedFiles = filesBeforeIcons;
        console.log(`main-assets: icons/file-icons.json ${(fs.statSync(iconsDest).size / 1024).toFixed(1)} KiB`);

        await Promise.all(
            libCopies.map(async ([src, dest, found]) => {
                const destPath = path.join(outdir, dest);
                if (MINIFY_TRANSFORM.has(src)) {
                    await stageCached(
                        cacheKey("minify", found, `${Bun.version}:${buildViewSelfHash()}:${src}`),
                        destPath,
                        async (tmp) => {
                            fs.writeFileSync(tmp, minifyClassicScript(fs.readFileSync(found, "utf8")));
                        }
                    );
                } else {
                    await stageCached(cacheKey("copy", found, src), destPath, async (tmp) => {
                        await fs.promises.cp(found, tmp, { recursive: true });
                    });
                }
            })
        );
    };

    await Promise.all([bundle(), globe(), copies()]);
    writeCacheKeyIndex();
    // Prune orphaned cache entries (see pruneViewCache). The
    // other mode's bundle manifest and the stat index keep the
    // entries alternating dev/prod builds still reference.
    const referenced = new Set(referencedCacheKeys);
    for (const name of ["bundle-manifest.json", "bundle-manifest-dev.json"]) {
        try {
            const parsed = JSON.parse(fs.readFileSync(path.join(cacheDir, name), "utf8")) as { key?: unknown };
            if (typeof parsed.key === "string") referenced.add(parsed.key);
        } catch {
            // No manifest for that mode yet: nothing to keep.
        }
    }
    for (const entry of Object.values(readCacheKeyIndex())) {
        if (entry && typeof entry.key === "string") referenced.add(entry.key);
    }
    const evicted = pruneViewCache(cacheDir, referenced);
    if (evicted.length > 0) console.log(`view-cache: pruned ${evicted.length} unreferenced entr(ies)`);
    const html = indexHtml();
    fs.writeFileSync(path.join(outdir, "index.html"), html);
    stagedBytes += Buffer.byteLength(html);
    stagedFiles++;
    console.log(
        `staged: ${stagedFiles} files, ${(stagedBytes / 1024 / 1024).toFixed(2)} MiB -> ${path.relative(root, outdir)}/`
    );
}

if (import.meta.main) await main();
