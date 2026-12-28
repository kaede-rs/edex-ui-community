// Shared bridge-test helpers: settings validation verdict, the
// rpcRegistry invoke envelope, and a fake BootContext, previously
// copy-pasted per test file.
import { safeParseSettings } from "../../src/lib/settingsSchema.ts";
import { safeParseSysinfoCall } from "../../src/lib/sysinfoSchema.ts";
import { dispatchInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";

// First settings-schema issue message, or null when valid.
export function settingsError(input) {
    const result = safeParseSettings(input);
    return result.success ? null : result.issues[0].message;
}

export const invoke = (ns, method, args = []) => dispatchInvoke({ ns, method, args });

// Fake BootContext (src/main/bootContext.ts) with inert defaults:
// confirmations allow, nothing is pushed to a renderer, paths
// point at /nonexistent (settings/shortcuts files keep the
// relative names several bridge tests assert on), and every log
// level is a no-op. Tests override only the fields they exercise
// — a field a handler needs but the test did not think about
// still behaves plausibly instead of throwing on undefined.
// Deliberately does NOT reset the RPC registry: callers register
// several bridges in sequence, and resetting here would wipe a
// bridge registered from an earlier ctx. Reset explicitly.
// paths/log/flags merge shallowly so one path can be overridden
// without restating the rest; every other override replaces.
export function makeBridgeCtx(overrides = {}) {
    const { paths, log, flags, ...rest } = overrides;
    return {
        log: {
            fatal() {},
            error() {},
            warn() {},
            info() {},
            debug() {},
            note() {},
            success() {},
            pending() {},
            watch() {},
            complete() {},
            start() {},
            time() {},
            timeEnd() {},
            ...log,
        },
        version: "0.0.0-test",
        platform: "linux",
        resolvedShell: null,
        setResolvedShell() {},
        isPackaged: false,
        flags: { nointro: false, nocursor: false, ...flags },
        paths: {
            userDataDir: "/nonexistent",
            settingsFile: "settings.json",
            shortcutsFile: "shortcuts.json",
            lastWindowStateFile: "lastWindowState.json",
            versionsLogFile: "versions_log.json",
            themesDir: "/nonexistent/themes",
            kblayoutsDir: "/nonexistent/keyboards",
            fontsDir: "/nonexistent/fonts",
            assetsDir: "/nonexistent/assets",
            innerThemesDir: "/nonexistent/assets/themes",
            innerKblayoutsDir: "/nonexistent/assets/keyboards",
            innerFontsDir: "/nonexistent/assets/fonts",
            ...paths,
        },
        mirrorReady: Promise.resolve(),
        loadFileIcons: () => ({}),
        matchIcon: null,
        win: null,
        getWin: () => {
            throw new Error("makeBridgeCtx: no window (override getWin)");
        },
        actualTerminalPort: null,
        setActualTerminalPort() {},
        bootTiming() {},
        readJsonFile: () => null,
        readSettingsSync: () => ({}),
        reject: (message) => {
            throw new Error(message);
        },
        confirmInMain: async () => ({ allowed: true }),
        requireAbsolutePath: (value) => value,
        requireName: (value) => value,
        validateSettingsSemantics: async () => {},
        writeFileAtomicSync: () => {},
        fsCaps: undefined,
        pushToRenderer: () => false,
        getAllDisplays: () => [],
        getPrimaryDisplay: () => {
            throw new Error("makeBridgeCtx: no display (override getPrimaryDisplay)");
        },
        registerGlobalShortcut: () => true,
        unregisterAllGlobalShortcuts() {},
        openExternal: () => true,
        openPath: () => true,
        quit() {},
        relaunch() {},
        ...rest,
    };
}

// reset + makeBridgeCtx in one call, for tests registering a
// single bridge against a clean registry. (makeBridgeCtx alone
// deliberately does not reset: see its comment.)
export function fakeCtx(overrides = {}) {
    resetRPCRegistry();
    return makeBridgeCtx(overrides);
}

// Sysinfo schema verdict as a value: the validated args, or the
// first issue message for assert.match. Platform defaults to
// the host's, as safeParseSysinfoCall's does.
export function sysinfoArgs(type, args, platform) {
    const result = safeParseSysinfoCall(type, args, platform);
    return result.success ? result.output.args : result.issues[0].message;
}
