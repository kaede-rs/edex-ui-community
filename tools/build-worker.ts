// Bundle the sysinfo worker: Hutch bundles only the main entry, so the Worker ships as its own
// self-contained bundle (si included), copied to Resources/app/bun/siWorker.js by config.
// Content-hash cache (build/worker-cache/, beside the output): the manifest records the
// previous build's exact input set from Bun's metafile with a hash per input, so a warm
// build stages the cached bundle instead of re-running Bun.build. The fingerprint covers
// what the metafile cannot see: this file (build flags), package.json/bun.lock (dependency
// versions), the dev flag and the Bun version. Inputs are content-hashed on every platform
// (27 files, ~1MiB — cheaper than the stat-shortcut bookkeeping build-view needs for its
// ~10MiB staging, and win32 stat fields prove nothing; see build-view's cacheKey).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const dev = process.argv.includes("--dev");
const entry = path.join(root, "src/main/siWorker.ts");
const outdir = path.join(root, "build/worker");
const cacheDir = path.join(root, "build/worker-cache");
const mode = dev ? "dev" : "prod";

function hashFile(file: string): string {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function fingerprint(): string {
    const hasher = createHash("sha256");
    hasher.update(mode);
    hasher.update(Bun.version);
    for (const rel of ["tools/build-worker.ts", "package.json", "bun.lock"]) {
        hasher.update(rel);
        const file = path.join(root, rel);
        if (fs.existsSync(file)) hasher.update(fs.readFileSync(file));
    }
    return hasher.digest("hex");
}

interface WorkerManifest {
    fingerprint: string;
    key: string;
    inputs: Record<string, string>;
}

// Key over the fingerprint + sorted input hashes: any input or
// config change is a different cache file, never a stale hit.
// Exported for the cache-key test.
export function workerCacheKey(fingerprintHex: string, inputs: Record<string, string>): string {
    const hasher = createHash("sha256");
    hasher.update(fingerprintHex);
    for (const rel of Object.keys(inputs).sort()) hasher.update(`${rel}:${inputs[rel]}\n`);
    return hasher.digest("hex");
}

function manifestPath(): string {
    return path.join(cacheDir, `manifest-${mode}.json`);
}

function readManifest(): WorkerManifest | null {
    try {
        const parsed = JSON.parse(fs.readFileSync(manifestPath(), "utf8")) as Partial<WorkerManifest>;
        if (
            typeof parsed.fingerprint !== "string" ||
            typeof parsed.key !== "string" ||
            !parsed.inputs ||
            typeof parsed.inputs !== "object"
        ) {
            return null;
        }
        return parsed as WorkerManifest;
    } catch {
        return null;
    }
}

function inputsUnchanged(inputs: Record<string, string>): boolean {
    for (const [rel, hash] of Object.entries(inputs)) {
        const file = path.join(root, rel);
        if (!fs.existsSync(file) || hashFile(file) !== hash) return false;
    }
    return true;
}

async function main(): Promise<void> {
    const currentFingerprint = fingerprint();
    const manifest = readManifest();
    if (manifest && manifest.fingerprint === currentFingerprint && inputsUnchanged(manifest.inputs)) {
        const cached = path.join(cacheDir, `siWorker-${mode}-${manifest.key}.js`);
        if (fs.existsSync(cached)) {
            fs.mkdirSync(outdir, { recursive: true });
            fs.copyFileSync(cached, path.join(outdir, "siWorker.js"));
            console.log(`bundle: siWorker.js ${(fs.statSync(cached).size / 1024).toFixed(1)} KiB (cached)`);
            return;
        }
    }
    const result = await Bun.build({
        entrypoints: [entry],
        outdir,
        target: "bun",
        format: "esm",
        minify: !dev,
        naming: { entry: "siWorker.js" },
        metafile: true,
    });
    if (!result.success) {
        for (const log of result.logs) console.error(log);
        throw new Error("Bun.build failed: siWorker");
    }
    for (const out of result.outputs) {
        console.log(`bundle: ${path.basename(out.path)} ${(out.size / 1024).toFixed(1)} KiB`);
    }
    if (!result.metafile) return;
    // Input hashes are taken after the build; a file changed
    // mid-build then mismatches on the next run and rebuilds
    // (never serves the stale output under the new hash). A
    // metafile input missing on disk fails loud: dropping it
    // would let the next run serve this bundle after it changes.
    const inputs: Record<string, string> = {};
    const missing: string[] = [];
    for (const input of Object.keys(result.metafile.inputs)) {
        const abs = path.resolve(process.cwd(), input);
        if (!fs.existsSync(abs)) missing.push(input);
        else inputs[path.relative(root, abs)] = hashFile(abs);
    }
    if (missing.length > 0) {
        throw new Error(
            `${missing.length} worker bundle input(s) from the metafile not found on disk:\n  ` + missing.join("\n  ")
        );
    }
    const key = workerCacheKey(currentFingerprint, inputs);
    fs.mkdirSync(cacheDir, { recursive: true });
    const cached = path.join(cacheDir, `siWorker-${mode}-${key}.js`);
    const tmp = `${cached}.tmp-${process.pid}`;
    fs.copyFileSync(path.join(outdir, "siWorker.js"), tmp);
    fs.renameSync(tmp, cached);
    const manifestTmp = `${manifestPath()}.tmp-${process.pid}`;
    fs.writeFileSync(manifestTmp, JSON.stringify({ fingerprint: currentFingerprint, key, inputs }));
    fs.renameSync(manifestTmp, manifestPath());
    // Only the current entry per mode is referenced; drop the
    // superseded ones so the cache cannot grow per edit.
    for (const name of fs.readdirSync(cacheDir)) {
        if (name.startsWith(`siWorker-${mode}-`) && name !== path.basename(cached)) {
            fs.rmSync(path.join(cacheDir, name), { force: true });
        }
    }
}

if (import.meta.main) await main();
