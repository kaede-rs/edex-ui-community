// View bundling: Bun.build + Svelte, no Vite. Staging (build/view/) maps to views/mainview/,
// layout mirrors src/ so lazy-load paths work: generated index.html (stylesheet order below),
// main.js + chunks, assets/<subset> byte-identical (renderer path loads only; main-only assets
// ship once in the main copy), node_modules/** only browser libs loaded by path (LIB_COPIES).
// UMD libs (fit/howler/smoothie) copied unprocessed, lazily loaded as window globals —
// bundling would front-load parse cost and break the globals contract. ESM libs (xterm core/
// webgl/ligatures/pdfjs) dynamic-imported by path, upstream-minified builds unprocessed;
// pdfjs cmaps/standard_fonts ship whole (~2.5MB): per-document choice is unknowable at build
// time and pruning silently breaks CJK/legacy PDFs. augmented-ui CSS copied, link order kept.
// encom-globe: Bun.build iife+minify, NO external (1.66MB -> ~500KB); external:["*"] caused the
// v3.0.2 __require error by shimming its internal require. Everything else bundled from entry.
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
    // Upstream min build (107970 -> 36173 bytes), dest name kept
    // so the renderer's loadScriptOnce path is unchanged.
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

// LIB_COPIES sources minified via Bun.Transpiler (smoothie 47968 -> ~14.3KB, no upstream min;
// ligatures 203978 -> 195066, mostly license comments). Transform only: Bun.build iife breaks
// smoothie's UMD wrapper; transpiler keeps globals + ligatures ESM export (smoke-tested).
const MINIFY_TRANSFORM = new Set(["smoothie/smoothie.js", "@xterm/addon-ligatures/lib/addon-ligatures.mjs"]);

// CSP for views://: 'self' + explicit views: scheme (custom-scheme 'self' matching varies).
// Loopback ports cannot be pinned (terminal port is a setting + bind-retry shifts it, the
// file-bytes port is ephemeral) and CSP has no port ranges, so loopback http is narrowed by
// path prefix to the side channel's three routes instead; ws stays any-port (terminal path
// is "/"). The servers themselves bind 127.0.0.1 and require per-launch tokens, and the
// file-bytes CORS reflects only views://. No unsafe-inline/eval for scripts; style keeps
// unsafe-inline for style attrs + theme <style>.
const CSP = [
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
function indexHtml(): string {
    return `<!doctype html>
<html>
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

// grid.json (1.82MB) and file-icons.json (3.24MB) are pretty-printed but only parsed at runtime:
// ship minified (0.96MB/3.17MB). Parse+stringify preserves values exactly (deep-equal pinned).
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
// input content hash, so a hit stages byte-identical output and
// any input change misses and takes the old path. Transform keys
// also carry the Bun version (minifier output is version-shaped);
// bump CACHE_VERSION when a transform or the staged shape changes
// in a way the input hash cannot see. Staging hardlinks from the
// cache (copy fallback where links are unavailable); build/ is
// disposable, deleting it resets the cache.
const cacheDir = path.join(root, "build/view-cache");
const CACHE_VERSION = "1";

function hashTree(hasher: ReturnType<typeof createHash>, from: string, rel: string): void {
    if (fs.statSync(from).isDirectory()) {
        for (const name of fs.readdirSync(from).sort()) hashTree(hasher, path.join(from, name), `${rel}/${name}`);
    } else {
        hasher.update(rel);
        hasher.update(fs.readFileSync(from));
    }
}

function cacheKey(kind: string, input: string, extra: string): string {
    const hasher = createHash("sha256");
    hasher.update(CACHE_VERSION);
    hasher.update(kind);
    hasher.update(extra);
    hashTree(hasher, input, path.basename(input));
    return hasher.digest("hex");
}

function linkTree(from: string, to: string): void {
    const stat = fs.statSync(from);
    if (stat.isDirectory()) {
        fs.mkdirSync(to, { recursive: true });
        for (const name of fs.readdirSync(from)) linkTree(path.join(from, name), path.join(to, name));
        return;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try {
        fs.linkSync(from, to);
    } catch {
        fs.copyFileSync(from, to);
    }
    stagedBytes += stat.size;
    stagedFiles++;
}

// populate(tmp) must create the staged file/tree at tmp; it is
// renamed into the cache whole, so a cache entry is never
// half-written (a concurrent build that loses the rename race
// links the winner's identical entry).
async function stageCached(key: string, dest: string, populate: (tmp: string) => Promise<void>): Promise<void> {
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
    linkTree(entry, dest);
}

async function copyTree(from: string, to: string): Promise<void> {
    const stat = fs.statSync(from);
    if (stat.isDirectory()) {
        for (const entry of fs.readdirSync(from, { recursive: true, withFileTypes: true })) {
            if (entry.isFile()) {
                stagedBytes += fs.statSync(path.join(entry.parentPath, entry.name)).size;
                stagedFiles++;
            }
        }
    } else {
        stagedBytes += stat.size;
        stagedFiles++;
    }
    await fs.promises.cp(from, to, { recursive: true });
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
    const bundle = async (): Promise<void> => {
        const result = await Bun.build({
            entrypoints: [entry],
            outdir,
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
        for (const out of result.outputs) {
            stagedBytes += out.size;
            stagedFiles++;
            console.log(`bundle: ${path.basename(out.path)} ${(out.size / 1024).toFixed(1)} KiB`);
        }
    };

    const globe = async (): Promise<void> => {
        // encom-globe: iife + minify, nothing external (see header).
        // Transpiler alone drops the typeof require guard the
        // browserify bundle relies on.
        const source = path.join(srcDir, "assets", "vendor", "encom-globe.js");
        await stageCached(
            cacheKey("encom-globe", source, Bun.version),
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
        // Subset only: other src/assets is main-read and ships in electrobun's main copy; duplicating
        // cost ~6MB. Renderer path loads: css/*, audio/*, vendor/encom-globe.js, misc/grid.json.
        await Promise.all(
            ["css", "audio"].map((rel) => copyTree(path.join(srcDir, "assets", rel), path.join(outdir, "assets", rel)))
        );
        const gridMinified = minifyJson(fs.readFileSync(path.join(srcDir, "assets", "misc", "grid.json"), "utf8"));
        const gridDest = path.join(outdir, "assets", "misc", "grid.json");
        fs.mkdirSync(path.dirname(gridDest), { recursive: true });
        fs.writeFileSync(gridDest, gridMinified);
        stagedBytes += Buffer.byteLength(gridMinified);
        stagedFiles++;

        // file-icons.json ships in the main copy, not the view: stage minified beside view staging
        // for electrobun's mainAssetCopyMap. Outside outdir — inside duplicates 3.17MB.
        const iconsMinified = minifyJson(
            fs.readFileSync(path.join(srcDir, "assets", "icons", "file-icons.json"), "utf8")
        );
        const iconsDest = path.join(path.dirname(outdir), "main-assets", "icons", "file-icons.json");
        fs.mkdirSync(path.dirname(iconsDest), { recursive: true });
        fs.writeFileSync(iconsDest, iconsMinified);
        console.log(`main-assets: icons/file-icons.json ${(Buffer.byteLength(iconsMinified) / 1024).toFixed(1)} KiB`);

        await Promise.all(
            libCopies.map(async ([src, dest, found]) => {
                const destPath = path.join(outdir, dest);
                if (MINIFY_TRANSFORM.has(src)) {
                    await stageCached(cacheKey("minify", found, Bun.version + src), destPath, async (tmp) => {
                        fs.writeFileSync(tmp, minifyClassicScript(fs.readFileSync(found, "utf8")));
                    });
                } else {
                    await stageCached(cacheKey("copy", found, src), destPath, async (tmp) => {
                        await fs.promises.cp(found, tmp, { recursive: true });
                    });
                }
            })
        );
    };

    await Promise.all([bundle(), globe(), copies()]);
    const html = indexHtml();
    fs.writeFileSync(path.join(outdir, "index.html"), html);
    stagedBytes += Buffer.byteLength(html);
    stagedFiles++;
    console.log(
        `staged: ${stagedFiles} files, ${(stagedBytes / 1024 / 1024).toFixed(2)} MiB -> ${path.relative(root, outdir)}/`
    );
}

if (import.meta.main) await main();
