// Main-process boot: window/RPC/terminal/sysinfo wiring here or behind BootHooks;
// bridge handlers consume BootContext and register against the RPC registry.
import { BrowserView, BrowserWindow, BuildConfig, GlobalShortcut, Screen, Utils } from "electrobun/main";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { normalizeEnv, normalizeShellArgs } from "../lib/settingsNormalize.js";
import { safeParseSetting, settingSchemas } from "../lib/settingsSchema.js";
import type { SettingKey } from "../lib/settingsSchema.js";
import { canonicalRealpathSync, FsCapabilities } from "../lib/fsCapabilities.js";
import { ConfirmQueue } from "../lib/confirmQueue.js";
import { sanitizeConfirmDetail, sanitizeConfirmText } from "../lib/confirmText.js";
import { mirrorAssetsAsync } from "../lib/assetMirror.js";
import { needsGeometryFallback, planWindowGeometry } from "../lib/windowGeometry.js";
import { migrateSettingsCwd } from "../lib/migrateCwd.js";
import { migrateUserData, migrationSourceCandidates } from "../lib/migrateUserData.js";
import { defaultSettings, defaultShell, shellArgsAfterFallback } from "../lib/bootDefaults.js";
import { resolveExecutable } from "../lib/resolveExecutable.js";
import { mergeTerminalEnv, stripProxyEnv } from "../lib/terminalEnv.js";
import { readShellEnv } from "../lib/shellEnv.js";
import { DEFAULT_SHORTCUTS } from "../lib/shortcutsPolicy.js";
import { writeFileAtomic, writeFileAtomicSync } from "../lib/atomicWrite.js";
import { findFreePort } from "../lib/portProbe.js";
import {
    MAX_JSON_FILE_BYTES,
    readFileCapped,
    readFileCappedSync,
    readJsonFile,
    sanitizeForLog,
} from "../lib/jsonFile.js";
import { effectiveShellForQuoting } from "../lib/shellQuote.js";
import { acquireInstanceLock } from "../lib/instanceLock.js";
import { classifyRelaunchShape, describeProcessShape } from "../lib/relaunchShape.js";
import { createFileIconsLoader } from "../lib/fileIconsLoader.js";
import type { FileIconsLoader } from "../lib/fileIconsLoader.js";
import { createMainRPC, pushToRenderer } from "./rpcRegistry.js";
import type {
    BootContext,
    BootHooks,
    BootLogger,
    BootPaths,
    BootSettings,
    DisplayInfo,
    WindowAdapter,
} from "./bootContext.js";

// A prefixed console logger is the whole surface boot/bridge
// use; no logging dependency in the bundled main process.
function makeLogger(): BootLogger {
    const write =
        (level: string) =>
        (...args: unknown[]): void => {
            // Sink-side sanitize, once for every caller: reject
            // messages, unknown settings keys, shell/cwd values and
            // unknown terminal commands all carry untrusted text, and
            // a raw newline/ESC in any of them forges log lines or
            // drives the terminal reading the log. Newlines become
            // ␊ alone, so no continuation can impersonate a [level]
            // line; length is capped so one
            // value cannot flood the log.
            const raw = args.map((a) => (a instanceof Error ? a.stack || a.message : String(a))).join(" ");
            const line = sanitizeConfirmText(raw.length > 8192 ? `${raw.slice(0, 8192)}…` : raw);
            if (level === "fatal" || level === "error") console.error(`[${level}] ${line}`);
            else if (level === "warn") console.warn(`[${level}] ${line}`);
            else console.log(`[${level}] ${line}`);
        };
    return {
        fatal: write("fatal"),
        error: write("error"),
        warn: write("warn"),
        info: write("info"),
        debug: write("debug"),
        note: write("note"),
        success: write("success"),
        pending: write("pending"),
        watch: write("watch"),
        complete: write("complete"),
        start: write("start"),
        time: write("time"),
        timeEnd: write("timeEnd"),
    };
}

const log = makeLogger();

// Packaged: Resources/version.json (written by Hutch from
// electrobun.config.ts, which reads package.json). Source
// checkout: the repo package.json two levels up from src/main.
// The cwd-relative candidate is a dev-layout fallback only: in a
// packaged build cwd is wherever the user launched from, and a
// planted ../Resources/version.json there must not spoof the
// version. Reads are capped/non-regular-refusing like every
// other boot file read (a planted FIFO must not hang startup).
function readVersion(): string {
    const candidates = [path.join(import.meta.dir, "..", "..", "version.json")];
    if (!BuildConfig.getSync().isPackaged) {
        candidates.push(path.join(process.cwd(), "..", "Resources", "version.json"));
    }
    candidates.push(path.join(import.meta.dir, "..", "..", "package.json"));
    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(readFileCappedSync(candidate, 64 * 1024).toString("utf-8")) as {
                version?: unknown;
            };
            if (typeof parsed.version === "string" && parsed.version) return parsed.version;
        } catch {
            // Try the next location.
        }
    }
    return "0.0.0";
}

const APP_VERSION = readVersion();

function bootTiming(label: string, atMs?: number): void {
    // Origin is process start, not this script's first lines:
    // runtime init is part of the blank interval the user sees.
    const ms = typeof atMs === "number" && Number.isFinite(atMs) ? atMs : process.uptime() * 1000;
    log.info(`Boot timing: ${label} at +${Math.round(ms)}ms`);
}

function resolvePaths(): BootPaths {
    const userDataDir = Utils.paths.userData;
    // Packaged main bundle: Resources/app/bun/index.js, assets at
    // Resources/app/assets. Source: src/main/boot.ts, assets at
    // src/assets. One relative rule covers both.
    const assetsDir = path.join(import.meta.dir, "..", "assets");
    return {
        userDataDir,
        settingsFile: path.join(userDataDir, "settings.json"),
        shortcutsFile: path.join(userDataDir, "shortcuts.json"),
        lastWindowStateFile: path.join(userDataDir, "lastWindowState.json"),
        versionsLogFile: path.join(userDataDir, "versions_log.json"),
        themesDir: path.join(userDataDir, "themes"),
        kblayoutsDir: path.join(userDataDir, "keyboards"),
        fontsDir: path.join(userDataDir, "fonts"),
        assetsDir,
        innerThemesDir: path.join(assetsDir, "themes"),
        innerKblayoutsDir: path.join(assetsDir, "kb_layouts"),
        innerFontsDir: path.join(assetsDir, "fonts"),
    };
}

// Electrobun refuses duplicate accelerators; re-registration
// (on window focus) replaces the callback instead of failing.
export function registerGlobalShortcut(accelerator: string, callback: () => void): boolean {
    if (GlobalShortcut.isRegistered(accelerator)) GlobalShortcut.unregister(accelerator);
    return GlobalShortcut.register(accelerator, callback);
}

export function unregisterAllGlobalShortcuts(): void {
    GlobalShortcut.unregisterAll();
}

function toDisplayInfo(display: {
    id: number;
    bounds: { x: number; y: number; width: number; height: number };
    workArea: { x: number; y: number; width: number; height: number };
    scaleFactor: number;
    isPrimary: boolean;
}): DisplayInfo {
    return {
        id: display.id,
        bounds: display.bounds,
        workArea: display.workArea,
        size: { width: display.bounds.width, height: display.bounds.height },
        workAreaSize: { width: display.workArea.width, height: display.workArea.height },
        scaleFactor: display.scaleFactor,
        isPrimary: display.isPrimary,
    };
}

export function getAllDisplays(): DisplayInfo[] {
    return Screen.getAllDisplays().map(toDisplayInfo);
}

export function getPrimaryDisplay(): DisplayInfo {
    return toDisplayInfo(Screen.getPrimaryDisplay());
}

// Load settings.json without hanging startup: missing/broken/non-object falls back to defaults
// with a warning (broken file untouched), invalid values fall back per-field, env/shellArgs
// normalized (denylist in settingsNormalize).
function loadSettings(settingsFile: string): BootSettings {
    const defaults = defaultSettings();
    let parsed: unknown = null;
    let readOk = true;
    try {
        parsed = readJsonFile(settingsFile);
    } catch (err) {
        readOk = false;
        log.warn(
            `Could not read settings file (${err instanceof Error ? err.message : String(err)}); using default settings.`
        );
    }
    if (readOk && (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))) {
        log.warn("Settings file is not a JSON object; using default settings.");
        parsed = null;
    }
    // Broken/missing file falls through with defaults only: raw
    // defaults carry shellArgs as a string and no env record, and
    // returning them unnormalized crashed shell resolution later.
    // Start from the normalized shape (shellArgs re-split from
    // raw below, env normalized after the per-key merge).
    const settings: BootSettings = { ...defaults, shellArgs: [], env: {} };
    // Raw shellArgs as written: the per-key schema splits by
    // platform alone, but the split depends on the configured
    // shell kind (Git-Bash vs cmd on Windows), known only after
    // the whole file is read. Re-split from raw below.
    let rawShellArgs: unknown = defaults.shellArgs;
    for (const [key, value] of Object.entries((parsed as Record<string, unknown> | null) ?? {})) {
        if (!Object.hasOwn(settingSchemas, key)) {
            log.warn(`Ignoring invalid setting ${sanitizeForLog(key)}: unknown settings key`);
            continue;
        }
        const result = safeParseSetting(key as SettingKey, value);
        if (key === "shellArgs" && result.success) rawShellArgs = value;
        if (result.success) {
            settings[key] = result.output;
        } else {
            log.warn(`Ignoring invalid setting ${key}: ${result.issues[0].message}`);
        }
    }
    try {
        settings.env = normalizeEnv(settings.env);
    } catch (err) {
        log.warn(`Ignoring invalid settings.env: ${err instanceof Error ? err.message : String(err)}`);
        settings.env = {};
    }
    try {
        settings.shellArgs = normalizeShellArgs(rawShellArgs, process.platform, settings.shell);
    } catch (err) {
        log.warn(`Ignoring invalid settings.shellArgs: ${err instanceof Error ? err.message : String(err)}`);
        settings.shellArgs = [];
    }
    return settings;
}

// Bounded stat for settings paths: a cwd on a dead UNC share /
// hung mount otherwise stalls boot (and the settings save that
// validates it) for the OS network timeout. Timeout reads as
// "not there", same as a stat error at every call site.
async function statBounded(target: string): Promise<fs.Stats | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            fs.promises.stat(target).catch(() => null),
            new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), 2500);
                timer.unref?.();
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

// Semantic settings checks that need the filesystem: shell must
// resolve to an existing executable, cwd must be an existing
// directory. Pure shape/range checks live in the valibot schema.
async function validateSettingsSemantics(settings: unknown): Promise<void> {
    const record = settings as Record<string, unknown>;
    if (record.shell !== undefined) {
        const shellValue = record.shell;
        if (typeof shellValue !== "string" || shellValue.length === 0) {
            throw new Error("settings.shell must be a non-empty string");
        }
        const resolved = resolveExecutable(shellValue);
        if (!resolved) throw new Error(`settings.shell is not an existing executable: ${shellValue}`);
        const stat = await statBounded(resolved);
        if (!stat || !stat.isFile()) throw new Error(`settings.shell is not a file: ${shellValue}`);
        if (process.platform !== "win32" && (stat.mode & 0o111) === 0) {
            throw new Error(`settings.shell is not executable: ${shellValue}`);
        }
    }
    if (record.cwd !== undefined) {
        const cwdValue = record.cwd;
        if (typeof cwdValue !== "string" || !path.isAbsolute(cwdValue)) {
            throw new Error("settings.cwd must be an absolute path");
        }
        const stat = await statBounded(cwdValue);
        if (!stat || !stat.isDirectory()) {
            throw new Error(`settings.cwd is not an existing directory: ${cwdValue}`);
        }
    }
}

export interface BootOptions {
    hooks: BootHooks;
    // Register bridge/RPC handlers against the context. Called
    // after paths/settings/files exist, before the window is
    // created, so the renderer can call during boot.
    registerHandlers?: (ctx: BootContext) => void;
}

function migrateAndSeedUserData(paths: BootPaths): void {
    // Carry settings/themes/keyboards/fonts from Electron-era userData, newest first, before default
    // files are created (their existence is the migrated/fresh signal). Electron appData
    // (~/.config, %APPDATA%) is not Electrobun's (~/.local/share, %LOCALAPPDATA%): candidates cover
    // both; later calls no-op once a settings.json landed. Never overwrites/follows symlinks.
    for (const sourceDir of migrationSourceCandidates({
        platform: process.platform,
        homeDir: os.homedir(),
        appDataDir: Utils.paths.appData,
        userDataDir: paths.userDataDir,
        env: process.env,
    })) {
        migrateUserData(paths.userDataDir, sourceDir, (message) => log.info(message));
    }

    if (!fs.existsSync(paths.settingsFile)) {
        writeFileAtomicSync(paths.settingsFile, JSON.stringify(defaultSettings(), null, 4), undefined, { mode: 0o600 });
        log.info(`Default settings written to ${paths.settingsFile}`);
    }
    if (!fs.existsSync(paths.shortcutsFile)) {
        writeFileAtomicSync(paths.shortcutsFile, JSON.stringify(DEFAULT_SHORTCUTS, null, 4));
        log.info(`Default keymap written to ${paths.shortcutsFile}`);
    }
    if (!fs.existsSync(paths.lastWindowStateFile)) {
        writeFileAtomicSync(paths.lastWindowStateFile, JSON.stringify({ useFullscreen: true }, null, 4));
        log.info(`Default last window state written to ${paths.lastWindowStateFile}`);
    }
}

function createFsCaps(paths: BootPaths): FsCapabilities {
    // FS capabilities: seed roots are only userData themes/keyboards/fonts; cwd grants come later.
    return new FsCapabilities({
        seedRoots: [paths.themesDir, paths.kblayoutsDir, paths.fontsDir],
        protectedFiles: [paths.settingsFile, paths.shortcutsFile],
        sealedFiles: [paths.lastWindowStateFile, paths.versionsLogFile],
        protectedDirs: [paths.themesDir, paths.kblayoutsDir, paths.fontsDir],
    });
}

function createAssetMirror(paths: BootPaths): { mirrorReady: Promise<void>; startAssetMirror: () => void } {
    // Asset mirror runs async after window creation; theme/
    // keyboard handlers await mirrorReady.
    let resolveMirrorReady: () => void = () => {};
    const mirrorReady = new Promise<void>((resolve) => {
        resolveMirrorReady = resolve;
    });
    const startAssetMirror = (): void => {
        log.pending("Mirroring internal assets...");
        Promise.all([
            mirrorAssetsAsync(paths.innerThemesDir, paths.themesDir),
            mirrorAssetsAsync(paths.innerKblayoutsDir, paths.kblayoutsDir),
            mirrorAssetsAsync(paths.innerFontsDir, paths.fontsDir),
        ])
            .then(() => bootTiming("asset mirror done"))
            .catch((err) => log.warn(`Asset mirror failed: ${err instanceof Error ? err.message : String(err)}`))
            .finally(() => resolveMirrorReady());
    };
    return { mirrorReady, startAssetMirror };
}

type InstanceLock = NonNullable<Awaited<ReturnType<typeof acquireInstanceLock>>>;

interface Lifecycle {
    shutdown: () => Promise<void>;
    quit: (code?: number) => void;
    relaunch: () => void;
}

// Shutdown grace is awaited before exit (worker release messages
// need their beat to land), but never unbounded: a wedged hook
// must not turn quit into a hang.
const SHUTDOWN_GRACE_MS = 3000;

async function awaitShutdown(shutdown: () => Promise<void>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SHUTDOWN_GRACE_MS);
    });
    await Promise.race([shutdown(), timedOut]);
    clearTimeout(timer);
}

// Entry-file probe for relaunch shape classification.
function entryIsFile(entry: string): boolean {
    try {
        return fs.statSync(entry).isFile();
    } catch {
        return false;
    }
}

function createLifecycle(hooks: BootHooks, lock: InstanceLock): Lifecycle {
    let shutdownPromise: Promise<void> | null = null;

    const shutdown = (): Promise<void> => {
        shutdownPromise ??= (async () => {
            try {
                await hooks.shutdown();
            } catch (err) {
                log.warn(`Shutdown hook failed: ${err instanceof Error ? err.message : String(err)}`);
            }
            unregisterAllGlobalShortcuts();
            lock.release();
        })();
        return shutdownPromise;
    };

    let quitting = false;
    const quit = (code = 0): void => {
        if (quitting) return;
        quitting = true;
        void (async () => {
            await awaitShutdown(shutdown);
            log.complete("Shutting down...");
            // Utils.quit fires before-quit and cleans up native state;
            // process.exit is overridden by Electrobun to the same path.
            if (!Utils.quit(code)) process.exit(code);
        })();
    };

    const relaunch = (): void => {
        // No Electrobun relaunch API: spawn the new process first (it waits on the lock via
        // EDEX_RELAUNCH_WAIT), release the lock only once spawn succeeded, then quit — a failed
        // spawn must leave this instance locked and running. Shape rules live in
        // lib/relaunchShape; anything unrecognized aborts below.
        const shape = classifyRelaunchShape(process.execPath, process.argv.slice(1), entryIsFile);
        log.info(`Relaunch: ${describeProcessShape(process.execPath, process.argv.slice(1), entryIsFile)}`);
        if (shape !== "bun-entry" && shape !== "launcher") {
            log.warn(`Relaunch aborted: unrecognized process shape (${shape}); staying running.`);
            return;
        }
        try {
            Bun.spawn([process.execPath, ...process.argv.slice(1)], {
                detached: true,
                stdin: "ignore",
                stdout: "ignore",
                stderr: "ignore",
                env: { ...process.env, EDEX_RELAUNCH_WAIT: "1" },
            }).unref();
        } catch (err) {
            log.warn(`Relaunch failed: ${err instanceof Error ? err.message : String(err)}`);
            return;
        }
        // Release global shortcuts now that the replacement is
        // spawned: it registers its own on focus, and the parent
        // still holding them through the shutdown grace made
        // that first registration fail with no retry until the
        // next focus change. After spawn success only — a failed
        // spawn above keeps this instance's shortcuts.
        unregisterAllGlobalShortcuts();
        lock.release();
        quit(0);
    };
    return { shutdown, quit, relaunch };
}

function createConfirmInMain(getWin: () => WindowAdapter | null): BootContext["confirmInMain"] {
    // Main-side confirmation: renderer script is shell-equivalent, so persistence writes prompt here
    // where renderer content cannot fake the answer. Default Cancel, serialized/coalesced/
    // rate-limited via ConfirmQueue. No window = fail closed.
    const confirmQueue = new ConfirmQueue(async (title, detail) => {
        const win = getWin();
        if (!win || win.isDestroyed) return false;
        const { response } = await Utils.showMessageBox({
            type: "warning",
            buttons: ["Cancel", "Allow"],
            defaultId: 0,
            cancelId: 0,
            title,
            message: title,
            detail,
        });
        return response === 1;
    });
    // Detail keeps its structural newlines; values embedded in it are
    // value-sanitized by the caller (see lib/confirmText.ts).
    const confirmInMain: BootContext["confirmInMain"] = (title, detail, contentKey) =>
        confirmQueue.confirmDetailed(sanitizeConfirmText(title), sanitizeConfirmDetail(detail), contentKey);
    return confirmInMain;
}

// Mutable boot state the context getters expose (window/shell/port land after register).
interface BootState {
    win: WindowAdapter | null;
    resolvedShell: string | null;
    actualTerminalPort: number | null;
}

interface BootContextDeps {
    flags: BootContext["flags"];
    paths: BootPaths;
    mirrorReady: Promise<void>;
    icons: FileIconsLoader;
    state: BootState;
    fsCaps: FsCapabilities;
    confirmInMain: BootContext["confirmInMain"];
    quit: Lifecycle["quit"];
    relaunch: Lifecycle["relaunch"];
}

function buildBootContext(deps: BootContextDeps): BootContext {
    const { flags, paths, mirrorReady, icons, state, fsCaps, confirmInMain, quit, relaunch } = deps;
    // Cooldown for OS browser opens: the trusted update URL skips
    // the bridge confirmation, so renderer script could otherwise
    // flood browser tabs at invoke rate. One open per second is
    // far above any human click cadence.
    let lastOpenExternalAt = 0;
    // Settings cache keyed by file identity: geo/ping invokes read
    // settings per call, and a full read+parse+validate each time
    // is sync main-process work (plus repeated warnings for a
    // broken file). statSync per call keeps freshness exact: any
    // rewrite (atomic rename changes ino/mtime) reloads, and
    // ctimeMs catches a same-size in-place rewrite whose mtime was
    // restored with utimes (ctime itself cannot be set back).
    // Callers get a copy so mutation of the returned object
    // cannot poison the cached settings: top level plus the two
    // nested containers loadSettings produces (env record,
    // shellArgs array). Any other nested value a settings file
    // carries rides shared; consumers must not mutate those.
    const copySettings = (settings: BootSettings): BootSettings => ({
        ...settings,
        env: { ...settings.env },
        shellArgs: [...settings.shellArgs],
    });
    let settingsCache: { key: string; settings: BootSettings } | null = null;
    const readSettingsSync = (): BootSettings => {
        let key = "missing";
        try {
            const stat = fs.statSync(paths.settingsFile);
            key = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        } catch {
            // Missing/unreadable: loadSettings falls back to defaults.
        }
        if (settingsCache?.key === key) return copySettings(settingsCache.settings);
        const settings = loadSettings(paths.settingsFile);
        settingsCache = { key, settings };
        return copySettings(settings);
    };
    const reject = (message: string): never => {
        log.warn(`Bridge validation: ${message}`);
        throw new Error(message);
    };
    return {
        log,
        version: APP_VERSION,
        platform: process.platform,
        get resolvedShell() {
            return state.resolvedShell;
        },
        setResolvedShell: (shell) => {
            state.resolvedShell = shell;
        },
        isPackaged: BuildConfig.getSync().isPackaged,
        flags,
        paths,
        mirrorReady,
        loadFileIcons: icons.loadFileIcons,
        get matchIcon() {
            return icons.matchIcon;
        },
        get win() {
            return state.win;
        },
        getWin: () => {
            if (!state.win || state.win.isDestroyed) throw new Error("window not created yet");
            return state.win;
        },
        get actualTerminalPort() {
            return state.actualTerminalPort;
        },
        setActualTerminalPort: (port) => {
            state.actualTerminalPort = port;
        },
        bootTiming,
        readJsonFile,
        readSettingsSync,
        reject,
        confirmInMain,
        requireAbsolutePath: (value, label) => {
            // Bridge boundary: NUL truncates at C APIs below the
            // JS layer, and an unbounded path is a memory/CPU
            // sink for every downstream check. 32768 covers
            // Windows long paths; real listings stay far under.
            if (typeof value !== "string" || value.length > 32768 || value.includes("\0") || !path.isAbsolute(value)) {
                reject(`${label} must be an absolute path of at most 32768 characters without NUL`);
            }
            return value as string;
        },
        requireName: (value, label) => {
            if (typeof value !== "string" || value.length > 255 || !/^[A-Za-z0-9._-]+$/.test(value)) {
                reject(`${label} must match /^[A-Za-z0-9._-]+$/ and be at most 255 characters`);
            }
            return value as string;
        },
        validateSettingsSemantics,
        writeFileAtomicSync: (file, data, options) => writeFileAtomicSync(file, data, undefined, options),
        fsCaps,
        pushToRenderer,
        getAllDisplays,
        getPrimaryDisplay,
        registerGlobalShortcut,
        unregisterAllGlobalShortcuts,
        openExternal: (url) => {
            const now = Date.now();
            if (now - lastOpenExternalAt < 1000) return "cooldown";
            // Only a successful open starts the cooldown: an OS
            // refusal must not also block the user's retry.
            if (!Utils.openExternal(url)) return false;
            lastOpenExternalAt = now;
            return true;
        },
        openPath: (target) => Utils.openPath(target),
        quit,
        relaunch,
    };
}

// Error dialog bounded at 5s: a wedged native layer (plausible
// post-crash, or the reason init failed) must not block teardown
// and lock release forever.
async function showMessageBoxWithTimeout(title: string, message: string): Promise<void> {
    const dialog = Utils.showMessageBox({
        type: "error",
        title,
        message,
        buttons: ["OK"],
        defaultId: 0,
        cancelId: 0,
    }).catch(() => {});
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, 5000).unref());
    await Promise.race([dialog, timeout]);
}

function installFatalHandlers(shutdown: () => Promise<void>, lock: InstanceLock): void {
    // Crash path: log, tell user, tear down, exit — exactly once, never a black window with dead main.
    let uncaughtHandled = false;
    const fatalExit = (err: unknown): void => {
        if (uncaughtHandled) {
            log.fatal(err);
            process.exit(1);
        }
        uncaughtHandled = true;
        log.fatal(err);
        void showMessageBoxWithTimeout(
            "eDEX-UI Community crashed",
            err instanceof Error ? err.message : "Cannot retrieve error message."
        ).finally(async () => {
            await awaitShutdown(shutdown);
            process.exit(1);
        });
    };
    process.on("uncaughtException", fatalExit);
    // A stray rejected promise must take the same teardown path
    // instead of Bun's bare exit without lock/shutdown cleanup.
    process.on("unhandledRejection", fatalExit);
    process.on("exit", () => lock.release());
}

export async function boot(options: BootOptions): Promise<BootContext> {
    const argv = process.argv.slice(1);
    // --version/-v must not boot the app (window, terminal, lock).
    if (argv.includes("--version") || argv.includes("-v")) {
        console.log(`eDEX-UI Community v${APP_VERSION} (Electrobun, Bun ${Bun.version})`);
        process.exit(0);
    }
    const flags = { nointro: argv.includes("--nointro"), nocursor: argv.includes("--nocursor") };

    log.start(`Starting eDEX-UI Community v${APP_VERSION}`);
    log.info(`With Bun ${Bun.version} on ${process.platform}`);
    // Process shape at startup (secret-free): relaunch failures
    // are diagnosed from this line, not a raw argv dump.
    log.info(`Process: ${describeProcessShape(process.execPath, argv, entryIsFile)}`);
    bootTiming("main script loaded");

    const paths = resolvePaths();
    fs.mkdirSync(paths.userDataDir, { recursive: true });
    // userData holds settings.json (possible MaxMind secret):
    // owner-only directory. Best-effort on Windows, where chmod
    // only toggles read-only.
    try {
        fs.chmodSync(paths.userDataDir, 0o700);
    } catch {
        // Non-POSIX filesystem; file mode below still applies.
    }

    // Relaunch handoff: parent spawns us holding the lock, then releases; wait for that instead of
    // focusing the parent and exiting. Flag consumed here so it never leaks into terminal env.
    const relaunchWait = process.env.EDEX_RELAUNCH_WAIT === "1";
    delete process.env.EDEX_RELAUNCH_WAIT;
    const lock = await acquireInstanceLock(paths.userDataDir, { waitMs: relaunchWait ? 10_000 : 0 });
    if (!lock) {
        log.fatal("Error: Another instance of eDEX is already running. Cannot proceed.");
        process.exit(1);
    }

    // Unset proxy env variables (both cases) to avoid connection
    // problems on the internal websockets (upstream #222).
    stripProxyEnv(process.env);

    migrateAndSeedUserData(paths);
    // An existing settings.json (migrated, hand-copied, written
    // by an older build) may carry a loose mode; it can hold a
    // MaxMind secret, so tighten to owner-only like every write
    // path does. Best-effort, POSIX only (Windows chmod toggles
    // read-only), and never through a symlink: the target is
    // not ours to re-mode.
    if (process.platform !== "win32") {
        try {
            if (fs.lstatSync(paths.settingsFile).isFile()) fs.chmodSync(paths.settingsFile, 0o600);
        } catch {
            // Missing/unreadable: loadSettings falls back to defaults.
        }
    }
    const fsCaps = createFsCaps(paths);
    const { mirrorReady, startAssetMirror } = createAssetMirror(paths);
    const icons = createFileIconsLoader(paths.assetsDir);
    const state: BootState = { win: null, resolvedShell: null, actualTerminalPort: null };
    const { shutdown, quit, relaunch } = createLifecycle(options.hooks, lock);
    const confirmInMain = createConfirmInMain(() => state.win);
    const ctx = buildBootContext({
        flags,
        paths,
        mirrorReady,
        icons,
        state,
        fsCaps,
        confirmInMain,
        quit,
        relaunch,
    });
    installFatalHandlers(shutdown, lock);

    options.registerHandlers?.(ctx);

    try {
        await initApp(ctx, options.hooks, {
            paths,
            fsCaps,
            startAssetMirror,
            warmUpFileIcons: () =>
                icons.warmUp((err) =>
                    log.warn(`File icon warm-up failed: ${err instanceof Error ? err.message : String(err)}`)
                ),
            setWindow: (adapter) => {
                state.win = adapter;
            },
            getWindow: () => state.win,
            quit,
        });
    } catch (err) {
        log.fatal(err);
        await showMessageBoxWithTimeout(
            "eDEX-UI Community failed to start",
            err instanceof Error ? err.message : String(err)
        );
        await awaitShutdown(shutdown);
        process.exit(1);
    }

    // Second launch focuses this window instead of dying silently.
    lock.onFocusRequest(() => {
        const win = state.win;
        if (!win || win.isDestroyed) return;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
    });

    return ctx;
}

interface InitDeps {
    paths: BootPaths;
    fsCaps: FsCapabilities;
    startAssetMirror: () => void;
    warmUpFileIcons: () => void;
    setWindow: (adapter: WindowAdapter) => void;
    getWindow: () => WindowAdapter | null;
    quit: (code?: number) => void;
}

async function loadAndResolveSettings(ctx: BootContext, deps: InitDeps): Promise<BootSettings> {
    const { paths } = deps;
    log.pending("Loading settings file...");
    const settings = loadSettings(paths.settingsFile);
    // CLI flags override settings for this run only.
    if (ctx.flags.nointro) settings.nointro = true;
    if (ctx.flags.nocursor) settings.nocursor = true;

    // Migrate old config-dir cwd default to home, touching only cwd on the raw on-disk JSON:
    // persisting merged settings would freeze today's defaults and CLI-only overrides
    // (--nointro/--nocursor) into the file permanently.
    if (migrateSettingsCwd(settings, paths.userDataDir, os.homedir())) {
        try {
            const raw = readJsonFile(paths.settingsFile);
            if (raw && typeof raw === "object" && !Array.isArray(raw)) {
                (raw as Record<string, unknown>).cwd = settings.cwd;
                writeFileAtomicSync(paths.settingsFile, JSON.stringify(raw, null, 4), undefined, { mode: 0o600 });
            }
        } catch (err) {
            log.warn(`Could not persist migrated cwd: ${err instanceof Error ? err.message : String(err)}`);
        }
        log.info(`Migrated settings cwd from config dir to home directory: ${settings.cwd}`);
    }

    log.pending("Resolving shell path...");
    const resolvedShell = resolveExecutable(settings.shell);
    if (resolvedShell) {
        settings.shell = resolvedShell;
    } else {
        // Configured shell did not resolve: $SHELL (if it is an
        // existing executable), else the platform stock shell
        // (zsh on macOS, bash on Linux, PowerShell on Windows).
        const configuredShell = settings.shell;
        const fallback = defaultShell(process.platform);
        log.warn(`Configured shell not found; falling back to ${fallback}.`);
        settings.shell = resolveExecutable(fallback) ?? fallback;
        // shellArgs belong to the configured shell: a different
        // fallback shell must not inherit them (bash --login
        // handed to powershell.exe exits at once).
        const keptArgs = shellArgsAfterFallback(configuredShell, settings.shell, settings.shellArgs);
        if (keptArgs.length !== settings.shellArgs.length) {
            log.warn(
                `Dropping shellArgs for ${configuredShell}; they do not apply to fallback shell ${settings.shell}.`
            );
            settings.shellArgs = keptArgs;
        }
    }
    log.info(`Shell found at ${settings.shell}`);
    // Publish the shell the terminal will actually speak for renderer quoting (fallback, symlink
    // target, shellArgs wrappers accounted). Absolute paths only for realpath — a bare fallback
    // name must not resolve against the GUI's launch directory.
    let realShell: string | undefined;
    if (path.isAbsolute(settings.shell)) {
        try {
            realShell = canonicalRealpathSync(settings.shell);
        } catch {
            realShell = undefined;
        }
    }
    ctx.setResolvedShell(effectiveShellForQuoting(settings.shell, settings.shellArgs, realShell));
    log.success("Settings loaded!");

    const cwdStat = await statBounded(settings.cwd);
    if (!cwdStat || !cwdStat.isDirectory()) {
        log.warn(`Configured cwd ${settings.cwd} is not an existing directory; starting in home directory.`);
        settings.cwd = os.homedir();
    }
    deps.fsCaps.grantRoot(settings.cwd);
    return settings;
}

async function probeTerminalPort(ctx: BootContext, settings: BootSettings): Promise<number> {
    // Probe the terminal port before the window exists so
    // getAppInfo carries the actual port.
    const configuredPort = Number(settings.port) || 3000;
    const probedPort = await findFreePort(configuredPort);
    if (probedPort === null) {
        throw new Error(
            `No free terminal port in ${configuredPort}-${configuredPort + 99}; ` +
                'free one or change "port" in settings.json.'
        );
    }
    if (probedPort !== configuredPort) {
        log.warn(
            `Terminal port ${configuredPort} is in use; using ${probedPort} for this session (settings.json unchanged).`
        );
    }
    ctx.setActualTerminalPort(probedPort);
    return probedPort;
}

async function startTerminal(
    ctx: BootContext,
    hooks: BootHooks,
    deps: InitDeps,
    settings: BootSettings,
    probedPort: number,
    cleanEnvPromise: Promise<Record<string, string | undefined>>
): Promise<void> {
    const cleanEnv = await cleanEnvPromise;
    const baseEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(cleanEnv)) {
        if (typeof value === "string") baseEnv[key] = value;
    }
    // mergeTerminalEnv folds win32 case twins (login-shell Path
    // vs settings PATH) so the spawn env carries one spelling.
    const terminalEnv = mergeTerminalEnv(
        baseEnv,
        {
            TERM: "xterm-256color",
            COLORTERM: "truecolor",
            TERM_PROGRAM: "eDEX-UI",
            TERM_PROGRAM_VERSION: ctx.version,
        },
        settings.env,
        process.platform
    );

    await hooks.startTerminal(ctx, {
        shell: settings.shell,
        shellArgs: settings.shellArgs,
        cwd: settings.cwd,
        env: terminalEnv,
        configuredPort: probedPort,
        onCwdChange: (cwd) => deps.fsCaps.grantRoot(cwd),
        onMainTerminalExit: (code, signal) => {
            log.complete("Terminal exited", code, signal);
            deps.quit(0);
        },
        onFrontendConnected: () => {
            log.success("Connected to frontend!");
            bootTiming("terminal connected");
        },
        onFrontendDisconnected: () => {
            log.error("Lost connection to frontend");
            log.watch("Waiting for frontend connection...");
        },
    });
    log.success("Terminal back-end initialized!");
}

async function initApp(ctx: BootContext, hooks: BootHooks, deps: InitDeps): Promise<void> {
    const settings = await loadAndResolveSettings(ctx, deps);

    // Login-shell env: start now, await only when the terminal needs it. Bounded 10s in
    // readShellEnv, which kills the login shell on timeout (rc hanging on stdin/dead mount must
    // not leave a stray shell); on timeout/failure fall back to process.env.
    const cleanEnvPromise: Promise<Record<string, string | undefined>> = readShellEnv(settings.shell, 10000).catch(
        (err) => {
            log.warn(
                `Could not read shell environment (${err instanceof Error ? err.message : String(err)}); using process environment.`
            );
            return { ...process.env };
        }
    );
    const probedPort = await probeTerminalPort(ctx, settings);

    createWindow(ctx, settings, deps);
    // Matcher/icons warm-up while the intro leaves main idle, so the first
    // listing does not pay the require+index block (fallback: listing loads).
    deps.warmUpFileIcons();

    // Sysinfo handlers must exist before the page can subscribe;
    // workers fork lazily inside the controller.
    log.pending("Starting multithreaded calls controller...");
    hooks.startSysinfo(ctx);

    deps.startAssetMirror();
    recordVersionHistory(ctx);
    await startTerminal(ctx, hooks, deps, settings, probedPort, cleanEnvPromise);
}

function recordVersionHistory(ctx: BootContext): void {
    const versionHistoryPath = ctx.paths.versionsLogFile;
    // Capped like the other JSON config reads: an oversized or
    // non-regular (FIFO) versions log must not wedge or balloon
    // main; the rejection lands in the catch below, file untouched.
    readFileCapped(versionHistoryPath, MAX_JSON_FILE_BYTES)
        .then(
            (raw) => {
                const parsed: unknown = JSON.parse(raw.toString("utf-8"));
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                    throw new Error("versions log is not a JSON object");
                }
                return parsed as Record<string, { firstSeen: number; lastSeen: number }>;
            },
            (err: NodeJS.ErrnoException) => {
                // Missing file is a fresh install; any other read
                // failure must not fall through to overwriting it.
                if (err.code === "ENOENT") return {} as Record<string, { firstSeen: number; lastSeen: number }>;
                throw err;
            }
        )
        .then((versionHistory) => {
            const entry = versionHistory[ctx.version];
            if (
                !entry ||
                typeof entry !== "object" ||
                typeof entry.firstSeen !== "number" ||
                typeof entry.lastSeen !== "number"
            ) {
                versionHistory[ctx.version] = { firstSeen: Date.now(), lastSeen: Date.now() };
            } else {
                entry.lastSeen = Date.now();
            }
            return writeFileAtomic(versionHistoryPath, JSON.stringify(versionHistory, null, 2));
        })
        .catch((err) => {
            // Corrupt/unreadable history is left untouched for the
            // user to inspect; a failed write is logged, not hidden.
            log.warn(`Could not record version history: ${err instanceof Error ? err.message : String(err)}`);
        });
}

export const NAVIGATION_RULES = JSON.stringify(["^*", "views://mainview/*"]);

function createWindow(ctx: BootContext, settings: BootSettings, deps: InitDeps): void {
    log.info("Creating window...");
    const displays = getAllDisplays();
    const display =
        settings.monitor !== undefined && !Number.isNaN(settings.monitor)
            ? displays[settings.monitor] || getPrimaryDisplay()
            : getPrimaryDisplay();
    log.info(
        `Display bounds ${JSON.stringify(display.bounds)} workArea ${JSON.stringify(display.workArea)} ` +
            `size ${JSON.stringify(display.size)} workAreaSize ${JSON.stringify(display.workAreaSize)} ` +
            `scaleFactor ${display.scaleFactor}`
    );
    // Forced fullscreen: the compositor decides size, so only the
    // output origin is passed. Electrobun requires a frame size:
    // seed with the work area, setFullScreen takes over at once.
    const geometry = planWindowGeometry(settings, display);
    const frame = geometry.fullscreen
        ? {
              x: geometry.bounds?.x ?? display.workArea.x,
              y: geometry.bounds?.y ?? display.workArea.y,
              width: display.workArea.width,
              height: display.workArea.height,
          }
        : geometry.bounds;

    const window = new BrowserWindow({
        title: "eDEX-UI Community",
        url: "views://mainview/index.html",
        frame,
        titleBarStyle: settings.allowWindowed ? "default" : "hidden",
        hidden: true,
        activate: true,
        allowedProtocols: { views: true, appData: false },
        // Pin the RPC-bearing view to the app page: unset rules mean unrestricted navigation, handing
        // the bridge (terminal token, FS, clipboard) to any remote origin. Last match wins: deny all,
        // then allow the app view. SDK 2.0.8 has no window-open/permission deny hook; navigationRules
        // + page CSP are the boundary.
        navigationRules: NAVIGATION_RULES,
        // Electrobun's sandbox is not Chromium's process sandbox:
        // true disables RPC entirely (devkit BrowserWindow: "when
        // true, disables RPC and only allows event emission", for
        // untrusted remote content), which would sever this
        // window's bridge. The boundary here is navigationRules +
        // page CSP + main-side capability checks; no --no-sandbox
        // Chromium flag is passed (electrobun.config.ts), so CEF's
        // own sandbox stays at its default. See SECURITY.md.
        sandbox: false,
        rpc: createMainRPC(BrowserView.defineRPC),
        styleMask: { Resizable: settings.allowWindowed || false },
    });

    let destroyed = false;
    const adapter: WindowAdapter = {
        get isDestroyed() {
            return destroyed;
        },
        show: () => window.show(),
        focus: () => window.activate(),
        restore: () => window.unminimize(),
        minimize: () => window.minimize(),
        isMinimized: () => window.isMinimized(),
        maximize: () => window.maximize(),
        unmaximize: () => window.unmaximize(),
        isMaximized: () => window.isMaximized(),
        setFullScreen: (fullScreen) => window.setFullScreen(fullScreen),
        isFullScreen: () => window.isFullScreen(),
        getSize: () => {
            const size = window.getSize();
            return [size.width, size.height];
        },
        setSize: (width, height) => window.setSize(width, height),
        getBounds: () => window.getFrame(),
        setBounds: (bounds) => window.setFrame(bounds.x, bounds.y, bounds.width, bounds.height),
        toggleDevTools: () => window.webview.toggleDevTools(),
        close: () => window.close(),
    };
    deps.setWindow(adapter);

    log.complete("Frontend window created!");
    bootTiming("window created");
    window.show();

    let lastUseFullscreen = true;
    try {
        lastUseFullscreen =
            (readJsonFile(deps.paths.lastWindowStateFile) as { useFullscreen?: unknown }).useFullscreen !== false;
    } catch {
        // Broken window-state file: default to fullscreen.
    }
    const wantFullscreen = geometry.fullscreen && !(settings.allowWindowed && !lastUseFullscreen);
    if (wantFullscreen) window.setFullScreen(true);

    // No-WM fallback: fullscreen stays at the seeded frame; if settled size mismatches display
    // aspect, size from work area. Delay lets the compositor configure the window first.
    const settleWindowGeometry = (): void => {
        if (destroyed) return;
        if (needsGeometryFallback(settings, display, window.getFrame())) {
            log.warn(
                `Fullscreen window stuck at ${JSON.stringify(window.getFrame())} (no WM?); ` +
                    `sizing from workArea ${JSON.stringify(display.workArea)}`
            );
            window.setFrame(display.workArea.x, display.workArea.y, display.workArea.width, display.workArea.height);
        }
        log.info(`Window bounds ${JSON.stringify(window.getFrame())} fullscreen ${window.isFullScreen()}`);
    };
    setTimeout(settleWindowGeometry, settings.forceFullscreen && !settings.allowWindowed ? 1200 : 300).unref();

    // Electrobun has no leave-full-screen event; detect the
    // transition on resize (fullscreen exit resizes the window).
    let wasFullscreen = wantFullscreen;
    // Drag-resize fires per pixel; coalesce pushes to one per
    // 16ms reading the latest size, and skip unchanged sizes.
    // The fullscreen-exit transition still reports immediately.
    let lastPushedSize: { width: number; height: number } | null = null;
    let resizePushTimer: ReturnType<typeof setTimeout> | null = null;
    const pushResize = (): void => {
        resizePushTimer = null;
        if (destroyed) return;
        const size = window.getSize();
        if (lastPushedSize && lastPushedSize.width === size.width && lastPushedSize.height === size.height) return;
        lastPushedSize = { width: size.width, height: size.height };
        pushToRenderer("edex:window:resize", [size.width, size.height]);
    };
    window.on("resize", () => {
        if (destroyed) return;
        const isFullscreen = window.isFullScreen();
        if (wasFullscreen && !isFullscreen) pushToRenderer("edex:window:leave-full-screen");
        wasFullscreen = isFullscreen;
        if (!resizePushTimer) {
            resizePushTimer = setTimeout(pushResize, 16);
            resizePushTimer.unref();
        }
    });
    window.on("close", () => {
        destroyed = true;
        log.info("Window closed");
        // runtime.exitOnLastWindowClosed quits the app; make sure
        // terminals/workers/lock are torn down either way.
        deps.quit(0);
    });

    log.watch("Waiting for frontend connection...");
}
