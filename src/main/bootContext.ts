// Contract between boot and bridge/RPC handlers: everything stateful they close over. Handlers
// use these adapters (Electron-typed fields have no Electrobun equivalents); stateless deps
// (node builtins, lib/) are imported directly by each handler module.
import type { ConfirmResult } from "../lib/confirmQueue.js";
import type { FsCapabilities } from "../lib/fsCapabilities.js";
import type { DisplayGeometry, WindowBounds } from "../lib/windowGeometry.js";

export type LogType =
    | "fatal"
    | "error"
    | "warn"
    | "info"
    | "debug"
    | "note"
    | "success"
    | "pending"
    | "watch"
    | "complete"
    | "start"
    | "time"
    | "timeEnd";
export type BootLogger = Record<LogType, (...args: unknown[]) => void>;

// Settings as loadSettings returns them: defaults merged, env/shellArgs normalized. Only fields
// main reads are named; the rest rides along for getSettings.
export interface BootSettings {
    [key: string]: unknown;
    shell: string;
    shellArgs: string[];
    cwd: string;
    env: Record<string, string>;
    pingAddr: string;
    externalIpLookup: boolean;
    geoIpLookup: boolean;
    maxmindAccountId: string;
    maxmindLicenseKey: string;
    monitor?: number;
    allowWindowed?: boolean;
    forceFullscreen?: boolean;
    experimentalFeatures?: boolean;
    port?: number;
    nointro?: boolean;
    nocursor?: boolean;
}

// Electron Display shape the renderer/boot consume, adapted from
// Electrobun Screen (which has bounds/workArea/scaleFactor but no
// size/workAreaSize/isPrimary naming match).
export interface DisplayInfo extends DisplayGeometry {
    id: number;
    size: { width: number; height: number };
    workAreaSize: { width: number; height: number };
    scaleFactor: number;
    isPrimary: boolean;
}

// The window surface bridge handlers use, over Electrobun
// BrowserWindow. getSize returns [width, height] because that is
// what the renderer already receives on edex:window:resize.
export interface WindowAdapter {
    readonly isDestroyed: boolean;
    show(): void;
    focus(): void;
    restore(): void;
    minimize(): void;
    isMinimized(): boolean;
    maximize(): void;
    unmaximize(): void;
    isMaximized(): boolean;
    setFullScreen(fullScreen: boolean): void;
    isFullScreen(): boolean;
    getSize(): [number, number];
    setSize(width: number, height: number): void;
    getBounds(): WindowBounds;
    setBounds(bounds: WindowBounds): void;
    toggleDevTools(): void;
    close(): void;
}

export interface BootPaths {
    userDataDir: string;
    settingsFile: string;
    shortcutsFile: string;
    lastWindowStateFile: string;
    versionsLogFile: string;
    themesDir: string;
    kblayoutsDir: string;
    fontsDir: string;
    // Bundled assets root (Resources/app/assets when packaged,
    // src/assets in a source checkout).
    assetsDir: string;
    innerThemesDir: string;
    innerKblayoutsDir: string;
    innerFontsDir: string;
}

// What terminal startup needs once boot has resolved it. The
// terminal/sysinfo modules consume this; boot does not implement
// them.
export interface TerminalBootInfo {
    shell: string;
    shellArgs: string[];
    cwd: string;
    env: Record<string, string>;
    // Port after the availability probe; the terminal bind may
    // still retry upward on a TOCTOU conflict and must report the
    // bound port back through setActualTerminalPort.
    configuredPort: number;
    onCwdChange: (cwd: string) => void;
    onMainTerminalExit: (code: number, signal?: number) => void;
    onFrontendConnected: () => void;
    onFrontendDisconnected: () => void;
}

export interface BootHooks {
    // Start the Bun.Terminal-backed terminal server(s) and
    // register terminal spawn handlers. Must call
    // ctx.setActualTerminalPort with the bound port.
    startTerminal: (ctx: BootContext, info: TerminalBootInfo) => Promise<void>;
    // Start the sysinfo controller (Bun Worker)
    // and register sysinfo handlers. Called synchronously after
    // window creation, before the page can subscribe.
    startSysinfo: (ctx: BootContext) => void;
    // Teardown on quit/crash: close terminals, stop workers,
    // unregister shortcuts. Must be idempotent.
    shutdown: () => void;
}

export interface BootContext {
    log: BootLogger;
    version: string;
    // process.platform, injected so bridge handlers that branch
    // on it (darwin Cmd shortcut twins) stay unit-testable.
    platform: string;
    // Shell whose quoting rules the spawned terminal speaks (resolved, fallback, symlink/wrappers
    // accounted), set by initApp before the window exists; null until then. Renderer quotes clicks
    // with this, never raw settings.shell, which may name a shell that did not spawn.
    readonly resolvedShell: string | null;
    setResolvedShell: (shell: string) => void;
    isPackaged: boolean;
    // CLI flags that override settings for this run.
    flags: { nointro: boolean; nocursor: boolean };
    paths: BootPaths;
    // Asset mirror completion; theme/keyboard handlers await it.
    mirrorReady: Promise<void>;
    // Lazy file-icons.json loader (3.1MB, not loaded at boot).
    loadFileIcons: () => Record<string, unknown>;
    // Icon matcher; set by loadFileIcons() before any caller reads
    // it (matchIcons loads first).
    readonly matchIcon: (name: string) => unknown;
    // Null until the window exists; handlers register before that.
    readonly win: WindowAdapter | null;
    getWin: () => WindowAdapter;
    // Null until the terminal port probe/bind resolves.
    readonly actualTerminalPort: number | null;
    setActualTerminalPort: (port: number) => void;
    bootTiming: (label: string, atMs?: number) => void;
    readJsonFile: (file: string) => unknown;
    readSettingsSync: () => BootSettings;
    // Validation failures reject with a plain error and log —
    // never silently coerced.
    reject: (message: string) => never;
    // Main-side confirmation for persistence-affecting writes.
    // Default Cancel, serialized/coalesced/rate-limited; renderer
    // content cannot fake the answer. contentKey (hash of the exact
    // operation, never shown) is what lets identical pending
    // requests coalesce into one dialog; omit it and nothing
    // coalesces. Title+detail alone must not be the key: a save
    // dialog shows path+size, so same-size different content would
    // share one Allow.
    confirmInMain: (title: string, detail: string, contentKey?: string) => Promise<ConfirmResult>;
    requireAbsolutePath: (value: unknown, name: string) => string;
    requireName: (value: unknown, name: string) => string;
    validateSettingsSemantics: (settings: unknown) => Promise<void>;
    writeFileAtomicSync: (file: string, data: string, options?: { mode?: number }) => void;
    fsCaps: FsCapabilities;
    // Main -> renderer push over the RPC registry; false when no
    // window/RPC exists yet (callers treat it as a no-op).
    pushToRenderer: (channel: string, ...args: unknown[]) => boolean;
    getAllDisplays: () => DisplayInfo[];
    getPrimaryDisplay: () => DisplayInfo;
    // OS-global shortcut registration for the shortcuts bridge;
    // returns false when the accelerator is taken/unavailable
    // (Wayland compositors may refuse all of them).
    registerGlobalShortcut: (accelerator: string, callback: () => void) => boolean;
    unregisterAllGlobalShortcuts: () => void;
    // OS association openers (Electrobun Utils) for the shell
    // bridge; injected so the bridge stays loadable/testable
    // without the native host. False = OS refused.
    openExternal: (url: string) => boolean;
    openPath: (path: string) => boolean;
    quit: (code?: number) => void;
    relaunch: () => void;
}
