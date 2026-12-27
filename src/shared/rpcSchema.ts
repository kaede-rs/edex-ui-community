// RPC contract main <-> webview: window.edex rides three envelopes
// (edexInvoke/edexSend/edexPush) keeping handlers' (namespace, method, ...args) shape; caps and
// unknown-method rejection in main/rpcRegistry.ts. EdexBridgeContract types every method;
// edexAdapter and boot's window.edex check against it, so a rename/wrong arg is a renderer
// compile error. Main handlers validate payloads at runtime. Type-only imports are erased, so
// this compiles in both bundles without pulling either runtime into the other.
import type { RPCSchema } from "electrobun/main";
import type { Settings, WindowState } from "../lib/settingsSchema.js";
import type { ShortcutEntry } from "../lib/shortcutsPolicy.js";

// Settings as the renderer sees them: valibot Settings shape with keys main's defaults + argv
// overrides guarantee present; everything else optional exactly as in the schema. keepGeometry
// has no default (absent means keep), so it stays optional.
export type RendererSettings = Settings &
    Required<
        Pick<
            Settings,
            | "shell"
            | "termFontSize"
            | "theme"
            | "keyboard"
            | "port"
            | "nointro"
            | "nocursor"
            | "hideDotfiles"
            | "fsListView"
            | "allowWindowed"
            | "nointroOverride"
            | "nocursorOverride"
        >
    >;

// Shortcut entries as forwarded to the renderer: ShortcutEntry
// plus the two pass-through flags registerAll and the help modal
// read (kept unvalidated).
export type RendererShortcut = ShortcutEntry & { enabled?: boolean; linebreak?: boolean };

// Theme shape: user-installed JSON, so _loadTheme treats interpolated values as untrusted and
// validates; index signatures keep extra keys legal. r/g/b stamped from validated components.
export interface Theme {
    colors: { [key: string]: unknown };
    cssvars: { [key: string]: unknown };
    terminal: { fontSize?: number; [key: string]: unknown };
    globe: { [key: string]: unknown };
    injectCSS?: unknown;
    r: number;
    g: number;
    b: number;
    [key: string]: unknown;
}

// What getTheme hands _loadTheme: sections may be missing entirely
// (defaulted in _loadTheme) and r/g/b are not stamped yet.
export interface ThemeInput {
    colors?: Record<string, unknown>;
    cssvars?: Record<string, unknown>;
    terminal?: Record<string, unknown>;
    globe?: Record<string, unknown>;
    injectCSS?: unknown;
    [key: string]: unknown;
}

export interface EdexPaths {
    userData: string;
    themesDir: string;
    keyboardsDir: string;
    fontsDir: string;
    [key: string]: string;
}

export interface EdexAppInfo {
    version: string;
    runtimeVersion: string;
    platform: string;
    isArch: boolean;
    // Null until the terminal server has bound (boot reads it
    // before spawn; the client re-reads on retry).
    terminalPort: number | null;
    resolvedShell: string | null;
    argv: { nointro: boolean; nocursor: boolean };
    [key: string]: unknown;
}

export interface TerminalSpawnResult {
    ok: boolean;
    port?: number;
    error?: string;
}

// listDir entry kind bits (wire form): four booleans per entry
// cost ~1.5MB of JSON on a 20000-entry listing; one small integer
// carries the same facts. targetIsDirectory is not on the wire
// (renderer never read it; capability recording keeps it main-side).
export const FS_ENTRY_KIND = {
    directory: 1,
    file: 2,
    symlink: 4,
    lstatFailed: 8,
} as const;

export interface FsDirEntry {
    name: string;
    // Absent on the wire: listDir entries are direct children and
    // the renderer rebuilds dirpath + name. Kept optional for
    // locally-built entries (disk view) that carry a mount path.
    path?: string;
    kind?: number;
    mtimeMs?: number;
    size?: number;
    [key: string]: unknown;
}

// Full window.edex surface: invoke = promise, send = fire-and-forget, on* = subscribe returning
// unsubscribe. Genuinely open-ended payloads (sysinfo, geo, asset JSON) stay unknown, narrowed
// by consumers.
export interface EdexBridgeContract {
    app: {
        getAppInfo: () => Promise<EdexAppInfo>;
        getPaths: () => Promise<EdexPaths>;
        getAllDisplays: () => Promise<unknown[]>;
        getUptime: () => Promise<number>;
        focus: () => void;
        quit: () => void;
        relaunch: () => void;
        bootTiming: (label: string, rendererMs: number, timeOrigin: number) => void;
    };
    settings: {
        getSettings: () => Promise<RendererSettings>;
        saveSettings: (settings: unknown) => Promise<unknown>;
        getShortcuts: () => Promise<RendererShortcut[]>;
        getWindowState: () => Promise<WindowState>;
        getThemeOverride: () => Promise<string | null>;
        getKbOverride: () => Promise<string | null>;
        setThemeOverride: (name: string | null | undefined) => Promise<unknown>;
        setKbOverride: (name: string | null | undefined) => Promise<unknown>;
    };
    assets: {
        listThemes: () => Promise<string[]>;
        listKeyboards: () => Promise<string[]>;
        getTheme: (name: string) => Promise<ThemeInput>;
        getKeyboardLayout: (name: string) => Promise<Record<string, Array<Record<string, string>>>>;
        getBootLog: () => Promise<string[]>;
        getDisplayName: () => Promise<string | null>;
        getIcons: (names: string[]) => Promise<Record<string, { width: number; height: number; svg: string }>>;
        // Undefined element = no icon matched that name.
        matchIcons: (names: string[]) => Promise<Array<string | undefined>>;
    };
    log: {
        log: (level: string, message: string) => void;
    };
    sysinfo: {
        call: (type: string, ...args: unknown[]) => Promise<unknown>;
        subscribe: () => void;
        setActive: (active: boolean) => void;
        setIface: (iface: unknown) => void;
        onUpdate: (handler: (updates: Record<string, { value: unknown; intervalMs: number }>) => void) => () => void;
    };
    terminal: {
        spawn: () => Promise<TerminalSpawnResult>;
        getConnection: (port: number) => Promise<{ port: number; token: string }>;
        send: (port: number, ...args: unknown[]) => void;
        onMessage: (port: number, handler: (...args: string[]) => void) => () => void;
        computeColors: (colorFilter: unknown, themeColor: string) => Promise<Record<string, string>>;
    };
    window: {
        toggleFullscreen: () => Promise<boolean>;
        setFullscreen: (on: boolean, persist?: boolean) => Promise<unknown>;
        isFullscreen: () => Promise<boolean>;
        isMaximized: () => Promise<boolean>;
        unmaximize: () => Promise<unknown>;
        minimize: () => Promise<unknown>;
        setSize: (width: number, height: number) => Promise<unknown>;
        getSize: () => Promise<[number, number]>;
        toggleDevTools: () => Promise<unknown>;
        onResize: (handler: () => void) => () => void;
        onLeaveFullscreen: (handler: () => void) => () => void;
    };
    shortcuts: {
        registerAll: (shortcuts: RendererShortcut[]) => Promise<{ registered: string[]; failed: string[] }>;
        unregisterAll: () => Promise<unknown>;
        onTrigger: (handler: (shortcut: RendererShortcut) => void) => () => void;
    };
    clipboard: {
        readText: () => Promise<string>;
        writeText: (text: string) => Promise<unknown>;
    };
    shell: {
        openExternal: (url: string) => Promise<unknown>;
        openPath: (path: string) => Promise<unknown>;
    };
    update: {
        checkForUpdate: () => Promise<{ status: string; error?: string; tag?: string; url?: string }>;
    };
    geo: {
        lookup: (ip: string) => Promise<unknown>;
        ready: () => Promise<boolean>;
    };
    net: {
        getExternalIp: (localAddress: unknown) => Promise<string>;
        ping: (target: string, port: number, localAddress: unknown) => Promise<number>;
    };
    fs: {
        listDir: (dirPath: string) => Promise<FsDirEntry[]>;
        grantMount: (dirPath: string) => Promise<unknown>;
        watchDir: (dirPath: string) => Promise<unknown>;
        onFsChanged: (handler: (eventType: string) => void) => () => void;
        unwatch: () => Promise<unknown>;
        exists: (path: string) => Promise<boolean>;
        readFile: (path: string, encoding: string) => Promise<string>;
        readFileBytes: (path: string) => Promise<Uint8Array>;
        mediaUrl: (path: string) => Promise<string>;
        writeFile: (path: string, content: string) => Promise<unknown>;
        getParentDir: (path: string) => Promise<string>;
        resolvePath: (base: string, ...parts: string[]) => Promise<string>;
        lookupMime: (ext: string) => Promise<string | false>;
        getMimeCharset: (type: string) => Promise<string | false>;
    };
}

export interface EdexEnvelope {
    ns: string;
    method: string;
    args: unknown[];
}

export interface EdexPush {
    channel: string;
    args: unknown[];
}

export type AppRPC = {
    bun: RPCSchema<{
        requests: {
            edexInvoke: { params: EdexEnvelope; response: unknown };
        };
        messages: {
            edexSend: EdexEnvelope;
        };
    }>;
    webview: RPCSchema<{
        requests: Record<never, { params: unknown; response: unknown }>;
        messages: {
            edexPush: EdexPush;
        };
    }>;
};
