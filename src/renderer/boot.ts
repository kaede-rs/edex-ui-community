import { flushSync, mount, unmount } from "svelte";
import { currentTerm, installIntroSkip, publish, runtime } from "./context.js";
import { claimExclusiveModal, loadPanelClasses, releaseExclusiveModal } from "./panels.js";
import { initUI, prepareEarlyTerminal } from "./initUI.js";
import { AudioManager } from "./audiofx.js";
import { initSystemInformationProxy } from "./siProxy.js";
import { displayLine } from "./components/BootLog.svelte";
import { Modal } from "./components/modalApi.js";
import { createOpenFuzzyFinder, createUseAppShortcut, handleShortcutTrigger } from "./appShortcut.js";
import { createFrameThrottler, sameWindowSize, windowSizeSnapshot, type WindowSize } from "../lib/resizeThrottle.js";
import type { AudioManagerSounds } from "./context.js";
import type { Theme, ThemeInput } from "../shared/rpcSchema.js";
import { colorSchemeForBackground } from "./cssPurify.js";

export async function boot(): Promise<void> {
    const [appInfo, paths, settings, shortcuts, lastWindowState, themeOverride, kbOverride] = await Promise.all([
        window.edex.app.getAppInfo(),
        window.edex.app.getPaths(),
        window.edex.settings.getSettings(),
        window.edex.settings.getShortcuts(),
        window.edex.settings.getWindowState(),
        window.edex.settings.getThemeOverride(),
        window.edex.settings.getKbOverride(),
    ]);
    runtime.appInfo = appInfo;
    runtime.paths = paths;
    // Components read these as window properties; module-level lets do not create them (top-level
    // `let` never does), so publish here.
    publish("edexAppInfo", appInfo);
    publish("edexPaths", paths);
    publish("settings", settings);
    publish("shortcuts", shortcuts);
    publish("lastWindowState", lastWindowState);

    window.settings.nointroOverride = appInfo.argv.nointro;
    window.settings.nocursorOverride = appInfo.argv.nocursor;

    if (themeOverride !== null) {
        window.settings.theme = themeOverride;
        window.settings.nointroOverride = true;
    }
    try {
        await window._loadTheme(await window.edex.assets.getTheme(window.settings.theme));
    } catch (err) {
        // Missing/corrupt theme file must not hang on the boot
        // screen: fall back to the bundled default.
        console.warn(`Theme "${window.settings.theme}" failed to load (${(err as Error).message}); using "tron".`);
        window.settings.theme = "tron";
        await window._loadTheme(await window.edex.assets.getTheme("tron"));
    }

    if (kbOverride !== null) {
        window.settings.keyboard = kbOverride;
        window.settings.nointroOverride = true;
    }

    window.registerKeyboardShortcuts();

    publish("audioManager", new AudioManager() as InstanceType<typeof AudioManager> & AudioManagerSounds);

    window.edex.app.focus();

    // Pre-create the (invisible) main shell + terminal now so the
    // socket connects during the boot log / title animation
    // instead of after it. initUI reuses this shell.
    prepareEarlyTerminal();
    installIntroSkip();

    // Panel classes parse in parallel with the intro/fonts;
    // initUI awaits them before first use.
    loadPanelClasses();

    if (window.settings.nointro || window.settings.nointroOverride) {
        initGraphicalErrorHandling();
        initSystemInformationProxy();
        (document.getElementById("boot_screen") as HTMLElement).remove();
        document.body.setAttribute("class", "");
        waitForFonts()
            .then(() => initUI())
            .catch(reportBootFailure);
    } else {
        displayLine().catch(reportBootFailure);
    }
}

// Renderer startup failures must be visible, not a silent hang on
// the boot screen. window.onerror does not catch
// promise rejections, so boot()/initUI() get explicit catches.
export function reportBootFailure(err: unknown): void {
    console.error(err);
    let bootScreen = document.getElementById("boot_screen");
    if (!bootScreen) {
        bootScreen = document.createElement("section");
        bootScreen.id = "boot_screen";
        document.body.appendChild(bootScreen);
    }
    // The boot screen is aria-hidden decoration while it logs;
    // a startup failure is the one message that must reach AT,
    // and it replaces the log/title instead of appending under
    // it (bottom-aligned, past the visible area).
    bootScreen.removeAttribute("aria-hidden");
    bootScreen.setAttribute("role", "alert");
    bootScreen.setAttribute("class", "center");
    const message = document.createElement("div");
    message.append(
        document.createTextNode(
            `eDEX-UI failed to start: ${err && (err as Error).message ? (err as Error).message : err}`
        ),
        document.createElement("br"),
        document.createTextNode("Check settings.json / theme / keyboard layout files, then reload.")
    );
    bootScreen.replaceChildren(message);
}
publish("_loadTheme", async (theme: ThemeInput): Promise<void> => {
    const existingTheming = document.querySelector("style.theming");
    if (existingTheming) {
        existingTheming.remove();
    }

    // Theme files are user-installed, but every value interpolated into CSS/DOM is schema-validated:
    // rgb integers 0-255, font/color strict patterns, injectCSS cannot break out of <style> or
    // load remote resources (_purifyCSS).
    // Containers must be plain objects: an array/string colors
    // would keep attacker-shaped entries alive past validation.
    const asRecord = (value: unknown): Record<string, unknown> =>
        value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    const colors = asRecord(theme.colors);
    const cssvars = asRecord(theme.cssvars);
    const terminal = asRecord(theme.terminal);
    const globe = asRecord(theme.globe);
    theme.colors = colors;
    theme.cssvars = cssvars;
    theme.terminal = terminal;
    theme.globe = globe;
    const r = window._safeRgbComponent(colors.r, 170);
    const g = window._safeRgbComponent(colors.g, 207);
    const b = window._safeRgbComponent(colors.b, 209);
    const fontMain = window._safeFontName(cssvars.font_main, "IBM Plex Sans Condensed");
    const fontMainLight = window._safeFontName(cssvars.font_main_light, "IBM Plex Sans Condensed Light");
    const fontMono = window._safeFontName(terminal.fontFamily, "Fira Mono");
    // Overwrite every theme color with its validated form: classes interpolate light_black into SVG
    // fill via innerHTML, so the raw value must never survive load. Themes are user-installed
    // customization — only install themes you trust (README).
    const colorFallbacks: Record<string, string | undefined> = {
        black: "#000000",
        light_black: "#05080d",
        grey: "#262828",
        red: "red",
        yellow: "yellow",
    };
    // Validate regardless of type: a non-string (e.g. an array
    // whose toString is markup) survived the old typeof guard
    // and was coerced into innerHTML by the icon builders.
    // _safeCssColor maps non-strings to the fallback; keys with
    // no fallback are deleted, never left raw.
    for (const key of Object.keys(colors)) {
        const safe = window._safeCssColor(colors[key], colorFallbacks[key]);
        if (safe === undefined) delete colors[key];
        else colors[key] = safe;
    }
    for (const key of Object.keys(globe)) {
        const safe = window._safeCssColor(globe[key], undefined);
        if (safe === undefined) delete globe[key];
        else globe[key] = safe;
    }
    cssvars.font_main = fontMain;
    cssvars.font_main_light = fontMainLight;
    terminal.fontFamily = fontMono;

    // Font file:// URLs: backslashes become forward slashes.
    const fontUrl = (name: string): string =>
        `${window.edexPaths.fontsDir}/${name.toLowerCase().replace(/ /g, "_")}.woff2`.replace(/\\/g, "/");
    const mainFont = new FontFace(fontMain, `url("${fontUrl(fontMain)}")`);
    const lightFont = new FontFace(fontMainLight, `url("${fontUrl(fontMainLight)}")`);
    const termFont = new FontFace(fontMono, `url("${fontUrl(fontMono)}")`);

    document.fonts.add(mainFont);
    document.fonts.load("12px " + fontMain);
    document.fonts.add(lightFont);
    document.fonts.load("12px " + fontMainLight);
    document.fonts.add(termFont);
    document.fonts.load("12px " + fontMono);

    const style = document.createElement("style");
    style.className = "theming";
    style.textContent = `
    :root {
        color-scheme: ${colorSchemeForBackground(window._safeCssColor(colors.light_black, "#05080d"))};
        --font_main: "${fontMain}";
        --font_main_light: "${fontMainLight}";
        --font_mono: "${fontMono}";
        --color_r: ${r};
        --color_g: ${g};
        --color_b: ${b};
        --color_black: ${window._safeCssColor(colors.black, "#000000")};
        --color_light_black: ${window._safeCssColor(colors.light_black, "#05080d")};
        --color_grey: ${window._safeCssColor(colors.grey, "#262828")};

        /* Used for error and warning modals */
        --color_red: ${window._safeCssColor(colors.red, "red")};
        --color_yellow: ${window._safeCssColor(colors.yellow, "yellow")};
    }

    body {
        font-family: var(--font_main), sans-serif;
        cursor: ${window.settings.nocursorOverride || window.settings.nocursor ? "none" : "default"} !important;
    }

    * {
           ${window.settings.nocursorOverride || window.settings.nocursor ? "cursor: none !important;" : ""}
    }

    ${window._purifyCSS(theme.injectCSS || "")}
    `;
    document.head.appendChild(style);
    // A11y rules outrank the theme: the a11y sheet is (re)appended
    // after the theming style on every theme load, so injectCSS
    // cannot undo forced-colors/reduced-motion/disabled styling.
    let a11ySheet = document.head.querySelector<HTMLLinkElement>("link[href$='assets/css/a11y.css']");
    if (!a11ySheet) {
        a11ySheet = document.createElement("link");
        a11ySheet.rel = "stylesheet";
        a11ySheet.href = "assets/css/a11y.css";
    }
    document.head.appendChild(a11ySheet);

    publish("theme", theme as Theme);
    window.theme.r = r;
    window.theme.g = g;
    window.theme.b = b;

    // xterm palette computed in main (`color` ESM-only), cached for synchronous terminal construction.
    // On failure (non-numeric r/g/b) leave undefined; terminal falls back to unfiltered base colors.
    try {
        publish("termColors", await window.edex.terminal.computeColors(terminal.colorFilter, `rgb(${r}, ${g}, ${b})`));
    } catch {
        publish("termColors", undefined);
    }
});

// Simultaneous error modals are capped and identical errors
// aggregate into the open modal (count suffix) instead of
// stacking a modal per occurrence; closing removes the entry
// from edexErrorsModals and the dedupe map.
const MAX_ERROR_MODALS = 3;

export function initGraphicalErrorHandling(): void {
    const errorModals: Modal[] = [];
    publish("edexErrorsModals", errorModals);
    const openByKey = new Map<string, { modal: Modal; count: number; message: string }>();
    publish("onerror", (msg: string | Event, path?: string, line?: number, col?: number, error?: Error) => {
        const message = `${msg}\n        at ${path}  ${line}:${col}`;
        const key = `${String(error)}\0${message}`;
        const existing = openByKey.get(key);
        if (existing && !existing.modal.closed) {
            existing.count++;
            const body = document.getElementById(`modal_${existing.modal.id}`)?.querySelector("h5");
            if (body) body.textContent = `${existing.message}\n(x${existing.count})`;
        } else if (errorModals.length < MAX_ERROR_MODALS) {
            try {
                const errorModal = new Modal({
                    type: "error",
                    title: String(error),
                    message,
                });
                const entry = { modal: errorModal, count: 1, message };
                openByKey.set(key, entry);
                errorModals.push(errorModal);
                errorModal.onclose = () => {
                    const index = errorModals.indexOf(errorModal);
                    if (index !== -1) errorModals.splice(index, 1);
                    if (openByKey.get(key) === entry) openByKey.delete(key);
                };
            } catch (err) {
                // Modal construction failing inside onerror must
                // not re-enter onerror and loop; the log below
                // still records the original error.
                console.error(err);
            }
        }
        // Over the cap: log only, no modal. The open modals'
        // PANIC/RELOAD path stays reachable instead of being
        // buried under a stack of error popups.
        window.edex.log.log("error", `${error}: ${msg}`);
        window.edex.log.log("debug", `at ${path} ${line}:${col}`);
    });
}

// document.fonts.ready resolves when pending font loads finish, immediately if none — covers
// every state here. Old code attached onloadingdone inside readystatechange: reaching this
// after readyState "complete" with theme fonts still loading meant the listener never fired
// and initUI never ran (black screen, zero console output). Upstream bug; FontFaceSet.ready
// already is the promise this wanted.
export function waitForFonts(): Promise<FontFaceSet> {
    // Race a timeout: a font load that never settles (corrupt
    // user font, stalled fetch) must not hold initUI on the
    // boot screen forever; late fonts still swap in when ready.
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([
        document.fonts.ready,
        new Promise<FontFaceSet>((resolve) => {
            timer = setTimeout(() => resolve(document.fonts), 3000);
        }),
    ]).finally(() => clearTimeout(timer));
}

publish("themeChanger", async (theme: string): Promise<void> => {
    await window.edex.settings.setThemeOverride(theme);
    setTimeout(() => {
        window.location.reload();
    }, 100);
});

publish("toggleFullScreen", async (): Promise<void> => {
    const useFullscreen = await window.edex.window.toggleFullscreen();

    window.lastWindowState["useFullscreen"] = useFullscreen;
});

// Synchronous guard like settings: a double-press must not stack
// two modals with duplicate accordion ids (detach is refcounted,
// but the duplicate DOM ids break the toggle wiring below).
let shortcutsHelpOpen = false;
publish("openShortcutsHelp", (): void => {
    if (shortcutsHelpOpen || document.getElementById("settingsEditor")) return;

    const shortcutsDefinition: Record<string, string> = {
        COPY: "Copy selected buffer from the terminal.",
        PASTE: "Paste system clipboard to the terminal.",
        NEXT_TAB: "Switch to the next opened terminal tab (left to right order).",
        PREVIOUS_TAB: "Switch to the previous opened terminal tab (right to left order).",
        TAB_X: "Switch to terminal tab <strong>X</strong>, or create it if it hasn't been opened yet.",
        SETTINGS: "Open the settings editor.",
        SHORTCUTS: "List and edit available keyboard shortcuts.",
        FUZZY_SEARCH: "Search for entries in the current working directory.",
        FS_LIST_VIEW: "Toggle between list and grid view in the file browser.",
        FS_DOTFILES: "Toggle hidden files and directories in the file browser.",
        KB_PASSMODE:
            'Toggle the on-screen keyboard\'s "Password Mode", which allows you to safely<br>type sensitive information even if your screen might be recorded (disable visual input feedback).',
        DEV_DEBUG: "Open Chromium Dev Tools, for debugging purposes.",
        DEV_RELOAD: "Trigger front-end hot reload.",
        FOCUS_REGION:
            "Move keyboard focus between the terminal, shell tabs, file browser, top processes and on-screen keyboard.",
    };

    let appList = "";
    window.shortcuts
        .filter((e) => e.type === "app")
        .forEach((cut) => {
            const action = cut.action.startsWith("TAB_") ? "TAB_X" : cut.action;

            appList += `<tr>
                        <td>${cut.enabled ? "YES" : "NO"}</td>
                        <td><input disabled type="text" maxlength=25 aria-label="Trigger for ${window._escapeHtml(action)}" value="${window._escapeHtml(cut.trigger)}"></td>
                        <td>${shortcutsDefinition[action] || window._escapeHtml(action)}</td>
                    </tr>`;
        });

    // F6 is renderer-local (not a registered global shortcut),
    // so it has no shortcuts.json entry to list; show it anyway
    // unless the user defined the action themselves.
    if (!window.shortcuts.some((e) => e.type === "app" && (e.action as string) === "FOCUS_REGION")) {
        appList += `<tr>
                        <td>YES</td>
                        <td><input disabled type="text" maxlength=25 aria-label="Trigger for FOCUS_REGION" value="F6"></td>
                        <td>${shortcutsDefinition.FOCUS_REGION}</td>
                    </tr>`;
    }

    let customList = "";
    window.shortcuts
        .filter((e) => e.type === "shell")
        .forEach((cut, index) => {
            customList += `<tr>
                            <td>${cut.enabled ? "YES" : "NO"}</td>
                            <td><input disabled type="text" maxlength=25 aria-label="Trigger for custom command ${index + 1}" value="${window._escapeHtml(cut.trigger)}"></td>
                            <td>
                                <input disabled type="text" placeholder="Run terminal command..." aria-label="Command for custom shortcut ${index + 1}" value="${window._escapeHtml(cut.action)}">
                                <input disabled type="checkbox" id="shortcutsHelpEnter-${index}" name="shortcutsHelpNew_Enter" ${cut.linebreak ? "checked" : ""}>
                                <label for="shortcutsHelpEnter-${index}">Enter</label>
                            </td>
                        </tr>`;
        });

    // Shared claim (synchronous up to here, so no race window):
    // Settings/FuzzyFinder opening or open excludes this too.
    const claim = claimExclusiveModal();
    if (!claim) return;
    shortcutsHelpOpen = true;
    window.keyboard.detach();
    try {
        new Modal(
            {
                type: "custom",
                titleHtml: `Available Keyboard Shortcuts <i>(v${window._escapeHtml(runtime.appInfo?.version ?? "")})</i>`,
                html: `<h5>Using either the on-screen or a physical keyboard, you can use the following shortcuts:</h5>
                <details open id="shortcutsHelpAccordeon1">
                    <summary>Emulator shortcuts</summary>
                    <table class="shortcutsHelp">
                        <tr>
                            <th>Enabled</th>
                            <th>Trigger</th>
                            <th>Action</th>
                        </tr>
                        ${appList}
                    </table>
                </details>
                <br>
                <details id="shortcutsHelpAccordeon2">
                    <summary>Custom command shortcuts</summary>
                    <table class="shortcutsHelp">
                        <tr>
                            <th>Enabled</th>
                            <th>Trigger</th>
                            <th>Command</th>
                        <tr>
                       ${customList}
                    </table>
                </details>
                <br>`,
                buttons: [
                    {
                        label: "Open Shortcuts File",
                        action: async () => {
                            await window.edex.shell.openPath(`${window.edexPaths.userData}/shortcuts.json`);
                            await window.edex.window.minimize();
                        },
                    },
                    { label: "Reload UI", action: () => window.location.reload() },
                ],
            },
            () => {
                shortcutsHelpOpen = false;
                releaseExclusiveModal(claim);
                window.keyboard.attach();
                currentTerm()?.term.focus();
            }
        );
    } catch (err) {
        // Modal construction threw: no onclose will restore state.
        shortcutsHelpOpen = false;
        releaseExclusiveModal(claim);
        window.keyboard.attach();
        throw err;
    }

    const wrap1 = document.getElementById("shortcutsHelpAccordeon1") as HTMLDetailsElement;
    const wrap2 = document.getElementById("shortcutsHelpAccordeon2") as HTMLDetailsElement;

    wrap1.addEventListener("toggle", () => {
        wrap2.open = !wrap1.open;
    });

    wrap2.addEventListener("toggle", () => {
        wrap1.open = !wrap2.open;
    });
});

// Claim token for the finder below: the mount closure releases it
// on close, the opener releases it when nothing mounted; owner
// checking makes the double release harmless.
let fuzzyClaim: object | null = null;
const openFuzzyFinderClaimed = createOpenFuzzyFinder({
    load: async () => {
        const [, { default: FuzzyFinder }] = await Promise.all([
            loadPanelClasses(),
            import("./components/FuzzyFinder.svelte"),
        ]);
        return FuzzyFinder;
    },
    mount: (FuzzyFinder, fuzzyHandle) => {
        const instance = flushSync(() => mount(FuzzyFinder, { target: document.body, props: { handle: fuzzyHandle } }));
        // Hold the shared claim until the modal closes (its onclose
        // deletes activeFuzzyFinder/re-attaches; wrap, don't replace).
        // Blocked mount leaves disp.onclose unset and the caller
        // releases the claim instead.
        const prevOnclose = fuzzyHandle.disp?.onclose;
        if (prevOnclose) {
            fuzzyHandle.disp.onclose = () => {
                releaseExclusiveModal(fuzzyClaim);
                prevOnclose();
                // Unmount after the modal's 100ms close blink:
                // discarding the mount handle leaked the component
                // and its window resize listener on every open.
                setTimeout(() => void unmount(instance), 100);
            };
        } else {
            // Blocked mount rendered nothing; no onclose is coming.
            void unmount(instance);
        }
    },
    isMounted: () => Boolean(document.getElementById("fuzzyFinder")),
});
// Shared claim taken before the chunk load: Settings/ShortcutsHelp
// cannot open during the load window or while the finder is open.
const openFuzzyFinderExclusive = async (): Promise<void> => {
    const claim = claimExclusiveModal();
    if (!claim) return;
    fuzzyClaim = claim;
    try {
        await openFuzzyFinderClaimed();
    } catch (err) {
        releaseExclusiveModal(claim);
        throw err;
    }
    // Blocked mount (nothing rendered, no onclose coming) or an
    // already-claimed finder that mounted nothing new: free the claim.
    if (!document.getElementById("fuzzyFinder")) releaseExclusiveModal(claim);
};
publish(
    "useAppShortcut",
    createUseAppShortcut({
        openFuzzyFinder: openFuzzyFinderExclusive,
    })
);

// Global keyboard shortcuts (main owns registration; the renderer only
// supplies the list and receives trigger events — see #361 for the
// blur/unregister, focus/re-register lifecycle).
let _shortcutRegisterErrorLogged = false;
// Bumped on every focus/blur: a registerAll still in flight when
// blur unregisters must not land afterwards and leave global
// shortcuts live in a blurred window.
let _shortcutFocusGeneration = 0;
publish("registerKeyboardShortcuts", async (): Promise<string[]> => {
    const generation = _shortcutFocusGeneration;
    // Focus can fire before boot() publishes shortcuts;
    // registering undefined failed and latched the error log,
    // silencing a real later failure. boot() registers once
    // published, and later focus events re-register.
    if (!Array.isArray(window.shortcuts)) return [];
    // Registration failure must never block boot/reveal or spam on
    // every focus event: log once, keep the UI usable without
    // global shortcuts.
    try {
        const { registered, failed } = await window.edex.shortcuts.registerAll(window.shortcuts);
        if (generation !== _shortcutFocusGeneration && !document.hasFocus()) {
            window.edex.shortcuts.unregisterAll();
            return [];
        }
        if (failed.length > 0) {
            console.warn(`Failed to register shortcuts: ${failed.join(", ")}`);
        }
        return registered;
    } catch (err) {
        if (!_shortcutRegisterErrorLogged) {
            _shortcutRegisterErrorLogged = true;
            console.warn(`Could not register shortcuts: ${(err as Error).message}`);
        }
        return [];
    }
});

// Trigger dispatch lives in appShortcut.ts (ready guards and
// the shell-trigger intro window are unit-tested there).
window.edex.shortcuts.onTrigger((shortcut) => {
    handleShortcutTrigger(shortcut, (action) => window.useAppShortcut(action));
});

window.addEventListener("focus", () => {
    _shortcutFocusGeneration++;
    window.registerKeyboardShortcuts();
});

window.addEventListener("blur", () => {
    _shortcutFocusGeneration++;
    window.edex.shortcuts.unregisterAll();
});

// F6 focus-region cycle: plain F6 only, never while a modal
// owns focus (cycleFocusRegion also guards). Capture phase:
// xterm's textarea handler would otherwise send F6 to the PTY
// before a bubble listener saw it. This is the only shell key
// the renderer takes for focus escape.
document.addEventListener(
    "keydown",
    (e) => {
        if (e.key === "F6" && !e.ctrlKey && !e.altKey && !e.metaKey && !document.querySelector(".modal_popup")) {
            e.preventDefault();
            e.stopPropagation();
            window.useAppShortcut("FOCUS_REGION").catch((err: unknown) => console.warn(err));
        }
    },
    true
);

document.addEventListener("keydown", (e) => {
    if (e.key === "Alt") {
        e.preventDefault();
    }
    if (e.code.startsWith("Alt") && e.ctrlKey && e.shiftKey) {
        e.preventDefault();
    }
    if (e.key === "F11" && !window.settings?.allowWindowed) {
        e.preventDefault();
    }
    if (e.code === "KeyD" && e.ctrlKey) {
        e.preventDefault();
    }
    if (e.code === "KeyA" && e.ctrlKey) {
        e.preventDefault();
    }
});

window.addEventListener("keyup", (e) => {
    if (runtime.appInfo?.platform === "win32" && e.key === "F4" && e.altKey === true) {
        window.edex.app.quit();
    }
});

// Resize terminal with window: rAF-throttled (drag-resize fires
// per pixel; fit measures layout + SIGWINCHes), unchanged
// size/DPR skipped, final size always fitted (throttler reads
// the active term at fire time, timer fallback if rAF pauses).
let lastResizeSize: WindowSize | null = null;
const resizeFitThrottler = createFrameThrottler(() => {
    if (typeof window.currentTerm !== "undefined") {
        const activeTerm = window.term[window.currentTerm];
        if (typeof activeTerm !== "undefined" && activeTerm !== null) {
            activeTerm.fit();
        }
    }
});
publish("onresize", () => {
    const size = windowSizeSnapshot(window);
    if (sameWindowSize(size, lastResizeSize)) return;
    lastResizeSize = size;
    resizeFitThrottler.request();
});

publish("resizeTimeout", null);
// Generation guard: clearTimeout only cancels a pending run;
// one already awaiting the bridge would still enforce geometry
// for a superseded size (or fullscreen a window the user has
// since unmaximized). Only the latest resize may act.
let resizeGeneration = 0;
window.edex.window.onResize(() => {
    // Resize can fire before boot() publishes settings;
    // enforcing geometry before keepGeometry is known could
    // fight a keepGeometry:false window.
    if (!window.settings || window.settings.keepGeometry === false) return;
    const generation = ++resizeGeneration;
    const isCurrent = (): boolean => generation === resizeGeneration;
    clearTimeout(window.resizeTimeout ?? undefined);
    publish(
        "resizeTimeout",
        setTimeout(async () => {
            if (await window.edex.window.isFullscreen()) return false;
            if (!isCurrent()) return false;
            if (await window.edex.window.isMaximized()) {
                if (!isCurrent()) return false;
                await window.edex.window.unmaximize();
                if (!isCurrent()) return false;
                // Geometry enforcement, not a user toggle: don't persist fullscreen state.
                await window.edex.window.setFullscreen(true, false);
                return false;
            }

            const size = await window.edex.window.getSize();
            if (!isCurrent()) return false;

            if (size[0] >= size[1]) {
                await window.edex.window.setSize(size[0], parseInt(String((size[0] * 9) / 16)));
            } else {
                await window.edex.window.setSize(size[1], parseInt(String((size[1] * 9) / 16)));
            }
        }, 100)
    );
});

window.edex.window.onLeaveFullscreen(() => {
    window.edex.window.setSize(960, 540);
});

// BootLog's timed sequence resolves these off window; module eval
// reaches here synchronously before boot()'s first await, so none
// can be observed missing.
publish("reportBootFailure", reportBootFailure);
publish("initGraphicalErrorHandling", initGraphicalErrorHandling);
publish("waitForFonts", waitForFonts);
publish("initUI", initUI);
