// Split from boot.ts so panels/keyboard/initUI import it without a cycle into boot.
import type { WindowState } from "../lib/settingsSchema.js";
import type {
    EdexAppInfo,
    EdexBridgeContract,
    EdexPaths,
    RendererSettings,
    RendererShortcut,
    Theme,
    ThemeInput,
} from "../shared/rpcSchema.js";
import type { AudioManager } from "./audiofx.js";
import type { Modal } from "./components/modalApi.js";
import type { filesystem } from "./components/filesystemState.js";
import type { KeyboardApi } from "./components/keyboardState.js";
import type { TerminalClientHandle } from "./components/TerminalClient.svelte";
import type { FuzzyFinderHandle } from "./components/FuzzyFinder.svelte";
import { purifyCSS, safeCssColor, safeFontName, safeRgbComponent, type SafeCssColor } from "./cssPurify.js";
import { publish } from "./windowGlobals.js";

export { currentTerm, publish } from "./windowGlobals.js";

export type { EdexAppInfo, EdexPaths, RendererSettings, RendererShortcut, Theme, ThemeInput };

// Shared renderer state: only the intro-skip flag lives here.
// settings/theme/mods are read off their own window
// publications; mirroring them here was dead state nobody read.
interface EdexState {
    skipAnimation: boolean;
    _skipIntro?: () => void;
}

// Panel handles created by initPanels(): each panel's exported
// functions (mount's return). netstat/globe replace their entry
// with a live-getter object on mount.
export interface Mods {
    // Only panels other code reaches through mods; the rest
    // poll themselves and keep no stored handle.
    netstat: {
        offline: boolean;
        iface: string | null;
        ipinfo: unknown;
        geoLookup: (ip: string) => Promise<unknown>;
        updateInfo: () => Promise<void>;
    };
    globe: { addTemporaryConnectedMarker: (ip: string) => Promise<void> };
    conninfo: { updateInfo: () => void };
}

// The window.edex contract lives in src/shared/rpcSchema.ts
// (EdexBridgeContract); edexAdapter is checked against it.
type EdexBridge = EdexBridgeContract;

// Named sounds on AudioManager (its index signature alone cannot
// express that these always exist as playable stubs).
export type AudioManagerSounds = Record<
    | "stdout"
    | "stdin"
    | "folder"
    | "granted"
    | "keyboard"
    | "theme"
    | "expand"
    | "panels"
    | "scan"
    | "denied"
    | "info"
    | "alarm"
    | "error",
    { play: () => void }
>;

// Window publications owned by shell modules (producer side); globals.d.ts declares only what
// no single module owns (si proxy, modal registry, UMD constructors, passwordMode).
declare global {
    interface Window {
        edex: EdexBridge;
        edexState: EdexState;
        eval: (code?: string) => never;
        _escapeHtml: (text: unknown) => string;
        _purifyCSS: (str: unknown) => string;
        _safeCssColor: SafeCssColor;
        _safeFontName: (value: unknown, fallback: string) => string;
        _safeRgbComponent: (value: unknown, fallback: number) => number;
        _delay: (ms: number) => Promise<void>;
        edexAppInfo: EdexAppInfo;
        edexPaths: EdexPaths;
        settings: RendererSettings;
        shortcuts: RendererShortcut[];
        lastWindowState: WindowState;
        audioManager: InstanceType<typeof AudioManager> & AudioManagerSounds;
        _loadTheme: (theme: ThemeInput) => Promise<void>;
        theme: Theme;
        termColors: Record<string, string> | undefined;
        edexErrorsModals: Modal[];
        openSettings: () => Promise<void>;
        writeFile: (path: string, editor: HTMLTextAreaElement, status: HTMLElement) => Promise<void>;
        writeSettingsFile: () => Promise<void>;
        term: Record<number, TerminalClientHandle | null | undefined>;
        currentTerm: number;
        keyboard: KeyboardApi;
        mods: Mods;
        fsDisp: typeof filesystem;
        themeChanger: (name: string) => Promise<void>;
        remakeKeyboard: (name: string) => Promise<void>;
        focusShellTab: (tabIndex: number) => Promise<void>;
        toggleFullScreen: () => Promise<void>;
        openShortcutsHelp: () => void;
        useAppShortcut: (action: string) => Promise<boolean>;
        activeFuzzyFinder: FuzzyFinderHandle;
        registerKeyboardShortcuts: () => Promise<string[]>;
        resizeTimeout: ReturnType<typeof setTimeout> | null;
        // BootLog's timed sequence resolves these off window.
        reportBootFailure: (err: unknown) => void;
        initGraphicalErrorHandling: () => void;
        waitForFonts: () => Promise<FontFaceSet>;
        initUI: () => Promise<void>;
    }
}

// Single home for the intro-skip flag.
publish("edexState", window.edexState || { skipAnimation: false });

// Disable eval(). No Node `global` in the sandboxed renderer:
// assigning it threw at load and killed this file before boot().
publish("eval", function () {
    throw new Error("eval() is disabled for security reasons.");
});
publish("_escapeHtml", (text: unknown): string => {
    const map: Record<string, string> = {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;",
    };
    return String(text).replace(/[&<>"']/g, (m) => {
        return map[m] as string;
    });
});
publish("_purifyCSS", purifyCSS);
publish("_safeCssColor", safeCssColor);
publish("_safeFontName", safeFontName);
publish("_safeRgbComponent", safeRgbComponent);
export const _delay = (ms: number): Promise<void> => {
    // Animation skip: any key/click during intro/initUI sets
    // edexState.skipAnimation; remaining animation delays then
    // resolve immediately and the same final UI is reached.
    // Reduced motion is the standing form of the same skip:
    // the CSS already collapses transitions, so waiting out
    // the choreography delays would only hold a static UI.
    if (window.edexState && window.edexState.skipAnimation) return Promise.resolve();
    if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
};
publish("_delay", _delay);

// Report the real first contentful paint; main's did-finish-load is "frontend loaded", neither
// first paint nor terminal-visible. Main stamps arrival on process.uptime; performance.now rides.
try {
    new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
            if (entry.name === "first-contentful-paint") {
                window.edex.app.bootTiming("first-contentful-paint", entry.startTime, performance.timeOrigin);
            }
        }
    }).observe({ type: "paint", buffered: true });
} catch {
    // Paint timing is diagnostics only; never block boot on it.
}

publish("onerror", (msg: string | Event, path?: string, line?: number, col?: number, error?: Error) => {
    const bootScreen = document.getElementById("boot_screen");
    if (!bootScreen) return;
    bootScreen.append(document.createTextNode(`${error} :  ${msg}`), document.createElement("br"));
    bootScreen.append(document.createTextNode(`==> at ${path}  ${line}:${col}`));
});

// Null until boot() fills them from main; readers that can run
// pre-boot (keyup handler) must narrow, the rest run after.
export const runtime: { paths: EdexPaths | null; appInfo: EdexAppInfo | null } = {
    paths: null,
    appInfo: null,
};

// Any key/click during intro/initUI skips remaining animation (delays resolve, boot log jumps
// to title) landing on identical final UI. Removed once terminal is revealed+focused.
export function installIntroSkip(): void {
    const skip = () => {
        window.edexState.skipAnimation = true;
        // CSS transitions (shell expand etc.) would otherwise
        // keep animating for seconds after the delays are
        // skipped, leaving fit() measuring a near-zero box.
        document.body.classList.add("skip-animation");
    };
    window.edexState._skipIntro = skip;
    window.addEventListener("keydown", skip, true);
    window.addEventListener("mousedown", skip, true);
}
export function removeIntroSkip(): void {
    // Terminal reveal: the skip class must not outlive the
    // intro, or every later animation (blinks included) runs
    // at 0.01s for the whole session. Final UI is unchanged:
    // skipped transitions already landed on their end state.
    document.body.classList.remove("skip-animation");
    if (!window.edexState._skipIntro) return;
    window.removeEventListener("keydown", window.edexState._skipIntro, true);
    window.removeEventListener("mousedown", window.edexState._skipIntro, true);
    delete window.edexState._skipIntro;
}
