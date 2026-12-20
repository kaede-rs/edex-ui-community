#!/usr/bin/env bun
// Electrobun postBuild: drop CEF resource duplicates. Every CEF resource ships twice — bin/
// (where CEF loads resources.pak/icudtl.dat/locales) and bin/cef/ (staging, kept for the
// .cef-complete marker + libcef.so symlink). cef/ copies (~85MB) are never read at runtime
// (verified: pruned dev build launched to Connected under Xvfb + stable install check). Only
// files with an identical-size bin/ counterpart are removed, so a layout change degrades to
// no-op; .cef-complete and .so files always stay. Linux x64 only: other layouts (macOS .app,
// Windows, arm64) were never launch-verified, so their copies must not be pruned on assumption;
// widen only after a pruned build of that target actually launches. Scan enters only
// build-output/<env>-linux-x64, making other builds no-op.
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

function treeSize(target: string): number {
    const stat = fs.statSync(target);
    if (!stat.isDirectory()) return stat.size;
    let total = 0;
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        total += treeSize(path.join(target, entry.name));
    }
    return total;
}

function pruneBinDir(binDir: string): number {
    const cefDir = path.join(binDir, "cef");
    if (!fs.existsSync(path.join(cefDir, ".cef-complete"))) return 0;
    let removed = 0;
    for (const name of DUPLICATES) {
        const staged = path.join(cefDir, name);
        const live = path.join(binDir, name);
        if (!fs.existsSync(staged) || !fs.existsSync(live)) continue;
        const stagedSize = treeSize(staged);
        if (stagedSize !== treeSize(live)) {
            console.log(`prune-cef: keeping cef/${name} (size differs from bin/${name})`);
            continue;
        }
        fs.rmSync(staged, { recursive: true, force: true });
        removed += stagedSize;
        console.log(`prune-cef: removed cef/${name} (${(stagedSize / 1048576).toFixed(1)}MiB duplicate)`);
    }
    return removed;
}

// build-output/<env>-<platform>-<arch>/<App>/bin — scan rather
// than assume the exact env/platform spelling.
const buildOutput = path.join(process.cwd(), "build-output");
let totalRemoved = 0;
if (fs.existsSync(buildOutput)) {
    for (const envDir of fs.readdirSync(buildOutput, { withFileTypes: true })) {
        if (!envDir.isDirectory()) continue;
        // <env>-<os>-<arch>: prune linux-x64 targets only (see header).
        if (!/(^|-)linux-x64(-|$)/.test(envDir.name)) continue;
        const envPath = path.join(buildOutput, envDir.name);
        for (const appDir of fs.readdirSync(envPath, { withFileTypes: true })) {
            if (!appDir.isDirectory()) continue;
            totalRemoved += pruneBinDir(path.join(envPath, appDir.name, "bin"));
        }
    }
}
console.log(`prune-cef: ${(totalRemoved / 1048576).toFixed(1)}MiB of CEF duplicates removed`);
