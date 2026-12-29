import * as fs from "node:fs";
import * as path from "node:path";
import type { ElectrobunConfig } from "electrobun";

// Layout (verified against a built Electrobun 2.0.8 app):
//   <App>/bin/launcher, bin/bun
//   <App>/Resources/app/bun/index.js   <- bundled main process
//   <App>/Resources/app/views/...      <- copy dest "views/..."
//   <App>/Resources/app/assets/...     <- copy dest "assets/..."
// So at runtime the main bundle reads bundled assets from
// path.join(import.meta.dir, "..", "assets") and the view loads as
// views://mainview/index.html. Copy destinations are relative to
// Resources/app, never to Resources itself.
const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "package.json"), "utf-8")) as {
    version: string;
};

// Explicit file entries, not globs: build/ is an output directory
// and glob matches exclude output dirs, a glob matching nothing
// fails the build, and a glob cannot express the asset subset.
// Optional roots (view staging may not exist yet when this config
// is merely loaded, e.g. `hutch electrobun config`) map absence
// to no entries; the real build fails later on the missing view.
// Only a genuinely absent optional root is silent: a broken
// symlink (lstat sees it, stat does not), an unreadable directory,
// or a nested entry that vanishes still ships without that entry
// (existing behavior), but warns instead of dropping it silently.
// Symlinks are followed (statSync): a linked asset ships under
// its link name. Directory cycles through links are cut by the
// ancestor realpath set.
function copyMap(entries: Array<[string, string]>, optional = false): Record<string, string> {
    const map: Record<string, string> = {};
    const warnSkip = (src: string, err: unknown): void => {
        console.warn(
            `electrobun.config: skipping optional copy source ${src}: ${err instanceof Error ? err.message : err}`
        );
    };
    const add = (src: string, dest: string, ancestors: ReadonlySet<string> = new Set(), isRoot = true): void => {
        let stat: fs.Stats;
        try {
            stat = fs.statSync(path.join(import.meta.dir, src));
        } catch (err) {
            if (!optional) throw err;
            const code = (err as NodeJS.ErrnoException).code;
            let present = !isRoot;
            if (isRoot && code === "ENOENT") {
                try {
                    fs.lstatSync(path.join(import.meta.dir, src));
                    present = true;
                } catch {
                    present = false;
                }
            }
            if (present || code !== "ENOENT") warnSkip(src, err);
            return;
        }
        if (stat.isDirectory()) {
            const real = fs.realpathSync(path.join(import.meta.dir, src));
            if (ancestors.has(real)) return;
            const nextAncestors = new Set(ancestors).add(real);
            let entries: fs.Dirent[];
            try {
                entries = fs.readdirSync(path.join(import.meta.dir, src), { withFileTypes: true });
            } catch (err) {
                if (!optional) throw err;
                warnSkip(src, err);
                return;
            }
            for (const entry of entries) {
                add(`${src}/${entry.name}`, `${dest}/${entry.name}`, nextAncestors, false);
            }
        } else if (stat.isFile()) {
            map[src] = dest;
        } else if (!optional) {
            // Required map, non-file/non-dir entry (fifo, socket,
            // device): shipping without it is a silent hole in
            // the app, so fail the config load naming it.
            throw new Error(`electrobun.config: required copy source ${src} is not a file or directory`);
        } else {
            warnSkip(src, new Error("not a file or directory"));
        }
    };
    for (const [src, dest] of entries) add(src, dest);
    return map;
}

// The view is pre-built by our own Bun.build (Svelte plugin) into
// build/view; Electrobun only copies it. Absent staging is the
// genuinely-optional case (config merely loaded, e.g. devkit
// sync before any build) and stays silent; staging that exists
// but is empty or missing its entry files is a broken build
// (interrupted build:view, wiped staging) and must fail here
// loud instead of packaging an app whose window never loads.
function assertStagingComplete(relDir: string, requiredFiles: string[], remedy: string): void {
    const dir = path.join(import.meta.dir, relDir);
    let stat: fs.Stats;
    try {
        stat = fs.statSync(dir);
    } catch {
        return; // Absent: optional, see above.
    }
    if (!stat.isDirectory()) {
        throw new Error(`electrobun.config: ${relDir} exists but is not a directory; ${remedy}`);
    }
    for (const file of requiredFiles) {
        let fileStat: fs.Stats | null;
        try {
            fileStat = fs.statSync(path.join(dir, file));
        } catch {
            fileStat = null;
        }
        if (!fileStat?.isFile() || fileStat.size === 0) {
            throw new Error(`electrobun.config: ${relDir} is present but ${file} is missing or empty; ${remedy}`);
        }
    }
}

function viewCopyMap(): Record<string, string> {
    assertStagingComplete("build/view", ["index.html", "main.js"], "run `bun run build:view` first");
    return copyMap([["build/view", "views/mainview"]], true);
}

// Main-process assets, subset of src/assets: only what main reads
// at runtime (themes/kb_layouts/fonts mirror sources, file-icons
// data + matcher, boot log). Renderer-only assets (css, audio,
// vendor globe, grid.json) ship once in the view staging
// (tools/build-view.ts); copying the whole tree both ways
// duplicated ~10MB.
function mainAssetCopyMap(): Record<string, string> {
    const map = copyMap(
        ["themes", "kb_layouts", "fonts", "misc/boot_log.txt", "misc/file-icons-match.js"].map(
            (rel): [string, string] => [`src/assets/${rel}`, `assets/${rel}`]
        )
    );
    // file-icons.json: prefer build-view's minified staging
    // (build/main-assets, written by every build:view run, which
    // the build scripts run first); fall back to the pretty
    // source so a bare `hutch electrobun build` still ships
    // working icons (main JSON.parses either shape).
    // The staging only wins while it is at least as new as the
    // source: icons edited without a build:view run must not
    // ship the stale staging. Official scripts run build:view
    // first, so their staging is always the newer file.
    const stagedIcons = path.join(import.meta.dir, "build", "main-assets", "icons", "file-icons.json");
    const sourceIcons = path.join(import.meta.dir, "src", "assets", "icons", "file-icons.json");
    const mtimeMs = (file: string): number => {
        try {
            return fs.statSync(file).mtimeMs;
        } catch {
            return -1;
        }
    };
    if (mtimeMs(stagedIcons) < 0 && mtimeMs(sourceIcons) < 0) {
        throw new Error(
            "electrobun.config: neither build/main-assets/icons/file-icons.json nor " +
                "src/assets/icons/file-icons.json exists; file icons cannot ship"
        );
    }
    map[
        mtimeMs(stagedIcons) >= mtimeMs(sourceIcons) && mtimeMs(stagedIcons) >= 0
            ? "build/main-assets/icons/file-icons.json"
            : "src/assets/icons/file-icons.json"
    ] = "assets/icons/file-icons.json";
    return map;
}

// Pre-bundled sysinfo worker (tools/build-worker.ts) beside the
// main bundle. Same staging rule as the view: absent build/worker
// is config-load-before-build; present without siWorker.js is a
// broken build and fails loud.
function workerCopyMap(): Record<string, string> {
    assertStagingComplete("build/worker", ["siWorker.js"], "run `bun run build:worker` first");
    return { "build/worker/siWorker.js": "bun/siWorker.js" };
}

// The Electron build forced these Chromium switches for GPU
// performance (mostly Linux); CEF keeps the same rendering path,
// so keep the flags rather than silently changing perf behavior.
// The three hardening-weakening switches (ignore-gpu-blocklist,
// enable-unsafe-swiftshader, change-stack-guard-on-fork=disable)
// are documented as residual risks in SECURITY.md; keep the two
// in sync when touching this list.
const chromiumFlags = {
    // Electrobun defaults CEF to --disable-gpu, which kills
    // WebGL entirely (WORLD VIEW globe blank, canvas context
    // null) on every machine. The Electron build ran with GPU
    // on; remove the default to restore that.
    "disable-gpu": false,
    "ignore-gpu-blocklist": true,
    "enable-gpu-rasterization": true,
    "enable-video-decode": true,
    // WebGL must not hard-fail when the GPU process is blocked
    // (XWayland/driver blocklists): without this, getContext
    // returns null and the WORLD VIEW globe never renders.
    // SwiftShader is only a fallback; real GPU still wins.
    "enable-unsafe-swiftshader": true,
    // Electron's default autoplayPolicy is
    // no-user-gesture-required; CEF/Chromium defaults to
    // requiring a gesture, which leaves Howler's AudioContext
    // suspended and silences every boot/panel sound (the app
    // plays audio before any click/keypress by design).
    "autoplay-policy": "no-user-gesture-required",
    // CEF defaults helpers to --change-stack-guard-on-fork=enable,
    // which requires every return-path frame in the host binary to
    // be NO_STACK_PROTECTOR. The Electrobun/Bun host is not, so
    // short-lived utility subprocesses abort with
    // "*** stack smashing detected ***" a few seconds after start
    // (app keeps running). Disable until Electrobun ships a host
    // built for it. Removal condition: a devkit whose host binary
    // is built NO_STACK_PROTECTOR (or CEF stops requiring it),
    // re-verified on a real Linux launch with helpers surviving;
    // that re-check has not been run against the current devkit,
    // so the disable stays on the original observation.
    "change-stack-guard-on-fork": "disable",
};

// systeminformation ships external, not bundled: the main bundle
// only reaches it through the lazy fallback import in
// src/main/sysinfo.ts (worker-death resilience), so bundling it
// taxed every startup with ~333KB of parse for a path that
// normally never runs. The package is copied beside the bundle
// (Resources/app/node_modules) where Bun resolution from
// Resources/app/bun/index.js finds it; the worker bundle keeps
// its own bundled copy. Explicit entries like viewCopyMap.
function systeminformationCopyMap(): Record<string, string> {
    return copyMap([
        ["node_modules/systeminformation/lib", "node_modules/systeminformation/lib"],
        ["node_modules/systeminformation/package.json", "node_modules/systeminformation/package.json"],
    ]);
}

export default {
    app: {
        name: "eDEX-UI Community",
        identifier: "io.github.kaede-rs.edex-ui-community",
        version: pkg.version,
        description: "eDEX-UI Community: unofficial fork of eDEX-UI, a science fiction terminal and system monitor.",
    },
    build: {
        mainProcess: "bun",
        // minify is a BundlerOptions field (devkit
        // ElectrobunConfig.ts); whether stable builds already
        // default to it is unverified, so state it explicitly
        // instead of depending on the default.
        bun: { entrypoint: "src/bun/index.ts", external: ["systeminformation"], minify: true },
        // Not the default "build": the view staging dir lives in
        // build/view and must not be treated as build output.
        buildFolder: "build-output",
        copy: {
            ...viewCopyMap(),
            ...mainAssetCopyMap(),
            ...workerCopyMap(),
            ...systeminformationCopyMap(),
        },
        // CEF everywhere: the UI was built and pixel-tuned on
        // Chromium; WebKitGTK/WKWebView would change font, canvas
        // and WebGL rendering. Size is the accepted cost.
        linux: { bundleCEF: true, defaultRenderer: "cef", chromiumFlags, icon: "media/linuxIcons/512x512.png" },
        // Electrobun only accepts a .iconset folder or Icon
        // Composer .icon file for mac.icons, not an .icns;
        // media/icon.iconset is generated from media/logo.svg.
        mac: { bundleCEF: true, defaultRenderer: "cef", chromiumFlags, icons: "media/icon.iconset" },
        win: { bundleCEF: true, defaultRenderer: "cef", chromiumFlags, icon: "media/icon.ico" },
    },
    scripts: {
        // Drop bin/cef resource duplicates (~85MB) that CEF
        // never reads; see tools/prune-cef-duplicates.ts. The
        // prune only ever acts on linux-x64 output, and how a
        // bare .ts hook path is executed on Windows/macOS is
        // unverified (shebang/exec-bit semantics do not carry
        // over), so only register the hook on a Linux host:
        // other hosts build without it instead of failing the
        // leg on hook execution. Hutch builds for the host OS,
        // so no linux-x64 output is produced where it is omitted.
        ...(process.platform === "linux" ? { postBuild: "tools/prune-cef-duplicates.ts" } : {}),
    },
    runtime: {
        exitOnLastWindowClosed: true,
    },
} satisfies ElectrobunConfig;
