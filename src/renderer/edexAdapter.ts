// Checked against EdexBridgeContract so params/responses are
// typed at call sites; only the envelope is untyped (main
// validates payloads).
import { Electroview } from "electrobun/view";
import type { AppRPC, EdexBridgeContract } from "../shared/rpcSchema.js";
import { publish } from "./windowGlobals.js";

type Handler = (...args: never[]) => void;

const subscribers = new Map<string, Set<Handler>>();

const rpc = Electroview.defineRPC<AppRPC>({
    // Bridge calls can wait on confirmation dialogs and disk I/O;
    // Electrobun's 1s default would kill them.
    maxRequestTime: Infinity,
    handlers: {
        requests: {},
        messages: {
            edexPush: ({ channel, args }) => {
                const handlers = subscribers.get(channel);
                if (!handlers) return;
                // One throwing subscriber must not starve the
                // rest of the channel (or surface as an
                // unhandled rejection in the push handler).
                for (const handler of [...handlers]) {
                    try {
                        (handler as (...args: unknown[]) => void)(...args);
                    } catch (err) {
                        console.warn(`edexPush handler for ${channel} failed`, err);
                    }
                }
            },
        },
    },
});

new Electroview({ rpc });

function invoke<T>(namespace: string, method: string, ...args: unknown[]): Promise<T> {
    return rpc.request.edexInvoke({ ns: namespace, method, args }) as Promise<T>;
}

// Fire-and-forget sends must not become unhandled rejections
// when the bridge is down; log once per method so a dead
// bridge does not spam per terminal keystroke.
const sendFailuresLogged = new Set<string>();
function send(namespace: string, method: string, ...args: unknown[]): void {
    const onFailure = (err: unknown): void => {
        const key = `${namespace}.${method}`;
        if (sendFailuresLogged.has(key)) return;
        sendFailuresLogged.add(key);
        console.warn(`edex send ${key} failed`, err);
    };
    try {
        void Promise.resolve(rpc.send.edexSend({ ns: namespace, method, args })).catch(onFailure);
    } catch (err) {
        onFailure(err);
    }
}

function subscribe(channel: string, handler: Handler): () => void {
    let handlers = subscribers.get(channel);
    if (!handlers) {
        handlers = new Set();
        subscribers.set(channel, handlers);
    }
    handlers.add(handler);
    return () => {
        handlers.delete(handler);
        // Identity check: a second unsubscribe call after a new
        // subscriber recreated the channel's Set must not delete
        // that new Set (the old one is already empty).
        if (handlers.size === 0 && subscribers.get(channel) === handlers) subscribers.delete(channel);
    };
}

export const edex: EdexBridgeContract = {
    app: {
        getAppInfo: () => invoke("app", "getAppInfo"),
        getPaths: () => invoke("app", "getPaths"),
        focus: () => send("app", "focus"),
        quit: () => send("app", "quit"),
        relaunch: () => send("app", "relaunch"),
        getUptime: () => invoke("app", "getUptime"),
        getAllDisplays: () => invoke("app", "getAllDisplays"),
        bootTiming: (label: string, rendererMs: number, timeOrigin: number) =>
            send("app", "bootTiming", label, rendererMs, timeOrigin),
    },
    settings: {
        getSettings: () => invoke("settings", "getSettings"),
        saveSettings: (settings: unknown) => invoke("settings", "saveSettings", settings),
        getShortcuts: () => invoke("settings", "getShortcuts"),
        getWindowState: () => invoke("settings", "getWindowState"),
        getThemeOverride: () => invoke("settings", "getThemeOverride"),
        setThemeOverride: (name: string | null | undefined) => invoke("settings", "setThemeOverride", name),
        getKbOverride: () => invoke("settings", "getKbOverride"),
        setKbOverride: (name: string | null | undefined) => invoke("settings", "setKbOverride", name),
    },
    assets: {
        listThemes: () => invoke("assets", "listThemes"),
        listKeyboards: () => invoke("assets", "listKeyboards"),
        getTheme: (name: string) => invoke("assets", "getTheme", name),
        getKeyboardLayout: (name: string) => invoke("assets", "getKeyboardLayout", name),
        getBootLog: () => invoke("assets", "getBootLog"),
        getDisplayName: () => invoke("assets", "getDisplayName"),
        getIcons: (names: string[]) => invoke("assets", "getIcons", names),
        matchIcons: (names: string[]) => invoke("assets", "matchIcons", names),
    },
    log: {
        log: (type: string, content: string) => send("log", "log", type, content),
    },
    sysinfo: {
        call: (type: string, ...args: unknown[]) => invoke("sysinfo", "call", type, ...args),
        subscribe: () => send("sysinfo", "subscribe"),
        setActive: (active: boolean) => send("sysinfo", "setActive", active),
        setIface: (iface: unknown) => send("sysinfo", "setIface", iface),
        onUpdate: (handler: Handler) => subscribe("edex:sysinfo:update", handler),
    },
    terminal: {
        spawn: () => invoke("terminal", "spawn"),
        getConnection: (port: number) => invoke("terminal", "getConnection", port),
        send: (port: number, ...args: unknown[]) => send("terminal", "send", port, ...args),
        onMessage: (port: number, handler: Handler) => subscribe(`terminal_channel-${port}`, handler),
        computeColors: (colorFilter: unknown, themeColor: string) =>
            invoke("terminal", "computeColors", colorFilter, themeColor),
    },
    window: {
        toggleFullscreen: () => invoke("window", "toggleFullscreen"),
        setFullscreen: (on: boolean, persist?: boolean) => invoke("window", "setFullscreen", on, persist),
        isFullscreen: () => invoke("window", "isFullscreen"),
        minimize: () => invoke("window", "minimize"),
        setSize: (w: number, h: number) => invoke("window", "setSize", w, h),
        getSize: () => invoke("window", "getSize"),
        isMaximized: () => invoke("window", "isMaximized"),
        unmaximize: () => invoke("window", "unmaximize"),
        toggleDevTools: () => invoke("window", "toggleDevTools"),
        onResize: (handler: Handler) => subscribe("edex:window:resize", handler),
        onLeaveFullscreen: (handler: Handler) => subscribe("edex:window:leave-full-screen", handler),
    },
    shortcuts: {
        registerAll: (shortcuts: unknown) => invoke("shortcuts", "registerAll", shortcuts),
        unregisterAll: () => invoke("shortcuts", "unregisterAll"),
        onTrigger: (handler: Handler) => subscribe("edex:shortcuts:trigger", handler),
    },
    clipboard: {
        readText: () => invoke("clipboard", "readText"),
        writeText: (text: string) => invoke("clipboard", "writeText", text),
    },
    shell: {
        openExternal: (url: string) => invoke("shell", "openExternal", url),
        openPath: (path: string) => invoke("shell", "openPath", path),
    },
    update: {
        checkForUpdate: () => invoke("update", "checkForUpdate"),
    },
    geo: {
        lookup: (ip: string) => invoke("geo", "lookup", ip),
        ready: () => invoke("geo", "ready"),
    },
    net: {
        getExternalIp: (localAddress: unknown) => invoke("net", "getExternalIp", localAddress),
        ping: (target: string, port: number, localAddress: unknown) =>
            invoke("net", "ping", target, port, localAddress),
    },
    fs: {
        listDir: (dirPath: string) => invoke("fs", "listDir", dirPath),
        grantMount: (dirPath: string) => invoke("fs", "grantMount", dirPath),
        watchDir: (dirPath: string) => invoke("fs", "watchDir", dirPath),
        onFsChanged: (handler: Handler) => subscribe("edex:fs:changed", handler),
        unwatch: () => invoke("fs", "unwatch"),
        exists: (path: string) => invoke("fs", "exists", path),
        readFile: (path: string, encoding: string) => invoke("fs", "readFile", path, encoding),
        // RPC is JSON-only: main returns a single-use loopback URL marker; fetch it into the
        // Uint8Array docReader hands to pdf.js as `data`.
        readFileBytes: async (path: string): Promise<Uint8Array> => {
            const marker = (await invoke("fs", "readFileBytes", path)) as {
                __edexBytesUrl?: unknown;
                byteLength?: unknown;
            } | null;
            if (!marker || typeof marker.__edexBytesUrl !== "string") {
                throw new Error("readFileBytes: main did not return a bytes URL");
            }
            const response = await fetch(marker.__edexBytesUrl);
            if (!response.ok) throw new Error(`readFileBytes: fetch failed (${response.status})`);
            const bytes = new Uint8Array(await response.arrayBuffer());
            if (typeof marker.byteLength === "number" && bytes.byteLength !== marker.byteLength) {
                throw new Error(`readFileBytes: expected ${marker.byteLength} bytes, got ${bytes.byteLength}`);
            }
            return bytes;
        },
        // Loopback media URL for img/audio/video preview src
        // (absolute fs paths do not resolve on views://).
        mediaUrl: (path: string) => invoke<string>("fs", "mediaUrl", path),
        writeFile: (path: string, content: string) => invoke("fs", "writeFile", path, content),
        getParentDir: (path: string) => invoke("fs", "getParentDir", path),
        resolvePath: (base: string, ...parts: string[]) => invoke("fs", "resolvePath", base, ...parts),
        lookupMime: (ext: string) => invoke("fs", "lookupMime", ext),
        getMimeCharset: (type: string) => invoke("fs", "getMimeCharset", type),
    },
};

export type EdexAdapter = typeof edex;

function installEdexAdapter(): EdexAdapter {
    publish("edex", edex);
    return edex;
}

installEdexAdapter();
