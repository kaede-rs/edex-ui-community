// Mirror bundled assets (themes/keyboards/fonts) into userData without clobbering user edits.
// Manifest records each file's last-mirrored sha256: missing -> copy; dest == mirrored -> bundle
// updated, copy; dest != mirrored -> user edit, preserve always; no entry (legacy) -> preserve
// a differing dest and record the bundle hash so the decision sticks. (Old size+mtime heuristic
// overwrote same-name themes.) Async is the boot path: sync hashing ~750KB cost ~98ms fresh /
// ~6ms warm before the window existed; bridge handlers await the mirror.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import type { Stats } from "node:fs";
import * as path from "node:path";
import { copyFileAtomic, writeFileAtomic } from "./atomicWrite.js";
import { readFileCapped } from "./jsonFile.js";

// Bundled assets are <1MiB; a dest grown past this is a user file to
// preserve, not something to buffer/hash whole at boot.
const MAX_MIRROR_FILE_BYTES = 16 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;

const MANIFEST_NAME = ".edex-mirror-manifest";

// Hash through one fd, streamed and capped, so the fingerprint
// describes the exact bytes hashed even if the path is swapped
// between stat and read. Oversized/non-regular throws; callers
// treat that file as preserve/skip, never buffer it whole.
async function hashFile(file: string): Promise<{ hash: string; stat: Stats }> {
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_MIRROR_FILE_BYTES) {
            throw new Error(`mirror file not hashable: ${file}`);
        }
        const hash = crypto.createHash("sha256");
        const buffer = Buffer.alloc(64 * 1024);
        let total = 0;
        for (;;) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
            if (bytesRead === 0) break;
            total += bytesRead;
            if (total > MAX_MIRROR_FILE_BYTES) throw new Error(`mirror file too large: ${file}`);
            hash.update(buffer.subarray(0, bytesRead));
        }
        return { hash: hash.digest("hex"), stat };
    } finally {
        await handle.close();
    }
}

interface MirrorDecision {
    action: "copy" | "preserve" | "skip";
    recordHash: string | null;
}

// destHash is null when dest is missing; lastMirrored is the
// manifest entry (undefined when there is none).
export function mirrorDecision(
    srcHash: string,
    destHash: string | null,
    lastMirrored: string | undefined
): MirrorDecision {
    if (destHash === srcHash) {
        return { action: "skip", recordHash: lastMirrored !== srcHash ? srcHash : null };
    }
    if (destHash !== null && lastMirrored !== destHash) {
        // User-edited (or legacy unknown): preserve. Record the
        // bundle hash once so later bundle updates still preserve
        // instead of flip-flopping.
        return { action: "preserve", recordHash: lastMirrored === undefined ? srcHash : null };
    }
    return { action: "copy", recordHash: srcHash };
}

interface StatFingerprint {
    size: number;
    mtimeMs: number;
}

interface ManifestEntry {
    hash?: string;
    src?: StatFingerprint | null;
    dest?: StatFingerprint | null;
}

// On disk: v2 entries are objects, legacy entries are hash strings.
type Manifest = Record<string, ManifestEntry | string>;

function parseManifest(raw: string): Manifest {
    try {
        const parsed: unknown = JSON.parse(raw);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Manifest) : {};
    } catch {
        return {};
    }
}

// Manifest v2 carries stat fingerprints: src+dest size+mtime matching recorded values means
// unchanged since last mirror, so hashing (~750KB both sides) is skipped. Legacy hash-only
// entries hash once and upgrade in place.
function manifestEntry(raw: ManifestEntry | string | undefined): ManifestEntry {
    if (typeof raw === "string") return { hash: raw };
    if (raw && typeof raw === "object" && typeof raw.hash === "string") return raw;
    return {};
}
// Keep sub-ms mtime precision: rounding to whole ms made a
// same-size rewrite inside one millisecond look unchanged and
// the fast path skipped a real bundle update (test flake).
function statFingerprint(stat: Stats | null): StatFingerprint | null {
    return stat ? { size: stat.size, mtimeMs: stat.mtimeMs } : null;
}
function fingerprintMatches(recorded: StatFingerprint | null | undefined, stat: Stats | null): boolean {
    return !!recorded && !!stat && recorded.size === stat.size && recorded.mtimeMs === stat.mtimeMs;
}

export async function mirrorAssetsAsync(srcDir: string, destDir: string): Promise<void> {
    await fs.promises.mkdir(destDir, { recursive: true });
    let manifest: Manifest = {};
    try {
        manifest = parseManifest(
            (await readFileCapped(path.join(destDir, MANIFEST_NAME), MAX_MANIFEST_BYTES)).toString("utf-8")
        );
    } catch {
        // No manifest yet.
    }
    let manifestChanged = false;
    const names = await fs.promises.readdir(srcDir);
    // allSettled: one failing file (blocked dest, unreadable src) must
    // not reject the whole mirror or lose the manifest for the rest.
    await Promise.allSettled(
        names.map(async (name) => {
            const src = path.join(srcDir, name);
            const dest = path.join(destDir, name);
            let srcStat;
            try {
                srcStat = await fs.promises.stat(src);
            } catch {
                return;
            }
            if (!srcStat.isFile()) return;
            const entry = manifestEntry(manifest[name]);
            let destStat = null;
            try {
                destStat = await fs.promises.stat(dest);
            } catch {
                // Missing destination: copy below.
            }
            if (fingerprintMatches(entry.src, srcStat) && fingerprintMatches(entry.dest, destStat)) {
                return; // Unchanged since last mirror: no hashing.
            }
            const srcHashed = await hashFile(src);
            const srcHash = srcHashed.hash;
            srcStat = srcHashed.stat;
            let destHash = null;
            if (destStat) {
                try {
                    const destHashed = await hashFile(dest);
                    destHash = destHashed.hash;
                    destStat = destHashed.stat;
                } catch {
                    destHash = "";
                }
            }
            const decision = mirrorDecision(srcHash, destHash, entry.hash);
            if (decision.action === "copy") {
                await copyFileAtomic(src, dest);
                try {
                    destStat = await fs.promises.stat(dest);
                } catch {
                    destStat = null;
                }
            }
            const recordHash = decision.recordHash !== null ? decision.recordHash : entry.hash;
            if (recordHash) {
                manifest[name] = {
                    hash: recordHash,
                    src: statFingerprint(srcStat),
                    dest: statFingerprint(destStat),
                };
                manifestChanged = true;
            }
        })
    );
    if (manifestChanged) {
        await writeFileAtomic(path.join(destDir, MANIFEST_NAME), JSON.stringify(manifest, null, 2));
    }
}
