#!/usr/bin/env bun
// Electrobun postBuild: drop CEF resource duplicates. Every CEF resource ships twice — bin/
// (where CEF loads resources.pak/icudtl.dat/locales) and bin/cef/ (staging, kept for the
// .cef-complete marker + libcef.so symlink). cef/ copies (~85MB) are never read at runtime
// (verified: pruned dev build launched to Connected under Xvfb + stable install check). Only
// files byte-identical to their bin/ counterpart are removed (sha256 per file, not size
// alone: a same-size different-content copy is a layout change, not a duplicate), so a
// layout change degrades to no-op; .cef-complete and .so files always stay. Linux x64 only:
// other layouts (macOS .app, Windows, arm64) were never launch-verified, so their copies
// must not be pruned on assumption; widen only after a pruned build of that target actually
// launches. Scan enters only build-output/<env>-linux-x64, making other builds no-op.
// The build-output base resolves from this script's location, never the cwd (the postBuild
// hook's cwd is Electrobun's choice, not a contract); argv[2] overrides it for tests.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const DUPLICATES = [
    "locales",
    "resources.pak",
    "icudtl.dat",
    "chrome_100_percent.pak",
    "chrome_200_percent.pak",
    "v8_context_snapshot.bin",
    "chrome-sandbox",
    "vk_swiftshader_icd.json",
];

// rel path -> sha256 for every file under target (a plain file
// is its own single entry). Two trees are duplicates only when
// these maps are identical: same names, same bytes.
export function treeHashes(target: string, rel = ""): Map<string, string> {
    const hashes = new Map<string, string>();
    const stat = fs.statSync(target);
    if (!stat.isDirectory()) {
        hashes.set(rel, createHash("sha256").update(fs.readFileSync(target)).digest("hex"));
        return hashes;
    }
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        for (const [childPath, hash] of treeHashes(path.join(target, entry.name), childRel)) {
            hashes.set(childPath, hash);
        }
    }
    return hashes;
}

function treeBytes(target: string): number {
    const stat = fs.statSync(target);
    if (!stat.isDirectory()) return stat.size;
    return fs
        .readdirSync(target, { withFileTypes: true })
        .reduce((sum, entry) => sum + treeBytes(path.join(target, entry.name)), 0);
}

function sameTree(a: string, b: string): boolean {
    const hashesA = treeHashes(a);
    const hashesB = treeHashes(b);
    if (hashesA.size !== hashesB.size) return false;
    for (const [rel, hash] of hashesA) {
        if (hashesB.get(rel) !== hash) return false;
    }
    return true;
}

export function pruneBinDir(binDir: string): number {
    const cefDir = path.join(binDir, "cef");
    if (!fs.existsSync(path.join(cefDir, ".cef-complete"))) {
        console.log(`prune-cef: no-op for ${binDir} (no cef/.cef-complete marker)`);
        return 0;
    }
    let removed = 0;
    for (const name of DUPLICATES) {
        const staged = path.join(cefDir, name);
        const live = path.join(binDir, name);
        if (!fs.existsSync(staged) || !fs.existsSync(live)) continue;
        if (!sameTree(staged, live)) {
            console.log(`prune-cef: keeping cef/${name} (content differs from bin/${name})`);
            continue;
        }
        const bytes = treeBytes(staged);
        fs.rmSync(staged, { recursive: true, force: true });
        removed += bytes;
        console.log(`prune-cef: removed cef/${name} (${(bytes / 1048576).toFixed(1)}MiB duplicate)`);
    }
    if (removed === 0) console.log(`prune-cef: no-op for ${binDir} (no identical duplicates found)`);
    return removed;
}

export function pruneBuildOutput(buildOutput: string): number {
    if (!fs.existsSync(buildOutput)) {
        console.log(`prune-cef: no-op (${buildOutput} does not exist)`);
        return 0;
    }
    let totalRemoved = 0;
    let scanned = 0;
    // build-output/<env>-<platform>-<arch>/<App>/bin — scan rather
    // than assume the exact env/platform spelling.
    for (const envDir of fs.readdirSync(buildOutput, { withFileTypes: true })) {
        if (!envDir.isDirectory()) continue;
        if (!/(^|-)linux-x64(-|$)/.test(envDir.name)) continue;
        const envPath = path.join(buildOutput, envDir.name);
        for (const appDir of fs.readdirSync(envPath, { withFileTypes: true })) {
            if (!appDir.isDirectory()) continue;
            scanned++;
            totalRemoved += pruneBinDir(path.join(envPath, appDir.name, "bin"));
        }
    }
    if (scanned === 0) console.log(`prune-cef: no-op (no linux-x64 app bundle under ${buildOutput})`);
    console.log(`prune-cef: ${(totalRemoved / 1048576).toFixed(1)}MiB of CEF duplicates removed`);
    return totalRemoved;
}

if (import.meta.main) {
    const buildOutput = process.argv[2]
        ? path.resolve(process.argv[2])
        : path.join(import.meta.dirname, "..", "build-output");
    pruneBuildOutput(buildOutput);
}
