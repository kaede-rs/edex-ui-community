// App-shortcut dispatch, split from boot.ts so ready guards are unit-testable without
// the boot sequence; boot.ts publishes createUseAppShortcut as window.useAppShortcut
// and injects the FuzzyFinder mount (panel CSS + dynamic chunk stay there).
import type { FuzzyFinderHandle } from "./components/componentTypes.js";
import type { TerminalClientHandle } from "./components/TerminalClient.svelte";

// Window publications typed from context.ts's single declaration (no drifting copy); Partial because ready-guard pieces may be missing during the intro.
type ShortcutWindow = Partial<
    Pick<Window, "term" | "fsDisp" | "audioManager" | "mods" | "shortcuts" | "keyboard" | "edex">
> &
    Pick<Window, "currentTerm" | "openSettings" | "openShortcutsHelp" | "focusShellTab" | "location">;

// The term slot is only a handle once TerminalClient filled it;
// a truthy placeholder must not be trusted with clipboard calls.
function isTerminalHandle(value: unknown): value is TerminalClientHandle {
    if (!value || typeof value !== "object") return false;
    const clipboard = (value as { clipboard?: unknown }).clipboard;
    if (!clipboard || typeof clipboard !== "object") return false;
    const { copy, paste } = clipboard as { copy?: unknown; paste?: unknown };
    return typeof copy === "function" && typeof paste === "function";
}

// FuzzyFinder opener with the settings/shortcuts synchronous
// guard: the chunk load is async, so a double-press used to mount
// twice (the second, blocked mount overwrote activeFuzzyFinder
// with an empty handle and broke the first modal's Select). The
// flag covers the load window; the claimed handle covers until
// the modal closes (its onclose deletes activeFuzzyFinder).
export function createOpenFuzzyFinder<C>(deps: {
    load: () => Promise<C>;
    mount: (component: C, handle: FuzzyFinderHandle) => void;
    isMounted: () => boolean;
}): () => Promise<void> {
    let opening = false;
    return async () => {
        if (opening || window.activeFuzzyFinder) return;
        opening = true;
        const handle = {} as FuzzyFinderHandle;
        // eslint-disable-next-line no-restricted-syntax -- pre-existing global; new state goes on window.edexState
        window.activeFuzzyFinder = handle;
        try {
            deps.mount(await deps.load(), handle);
            // Blocked mount (settings editor opened during the load):
            // nothing rendered and no onclose will clear the claim.
            if (!deps.isMounted() && window.activeFuzzyFinder === handle) {
                delete (window as Partial<Window>).activeFuzzyFinder;
            }
        } catch (err) {
            if (window.activeFuzzyFinder === handle) delete (window as Partial<Window>).activeFuzzyFinder;
            throw err;
        } finally {
            opening = false;
        }
    };
}

export function createUseAppShortcut(deps: { openFuzzyFinder: () => Promise<void> }) {
    return async (action: string): Promise<boolean> => {
        const w: ShortcutWindow = window;
        // Shortcuts register before the intro finishes: drop actions whose pieces do not exist yet, never throw.
        const termReady = Boolean(w.term?.[w.currentTerm]);
        const fsReady = Boolean(w.fsDisp);
        const tabReady = termReady && fsReady && Boolean(w.audioManager);
        const ready: Record<string, boolean> = {
            COPY: termReady,
            PASTE: termReady,
            NEXT_TAB: tabReady,
            PREVIOUS_TAB: tabReady,
            TAB_1: tabReady,
            TAB_2: tabReady,
            TAB_3: tabReady,
            TAB_4: tabReady,
            TAB_5: tabReady,
            SETTINGS: termReady && Boolean(w.mods?.netstat),
            SHORTCUTS: termReady && Array.isArray(w.shortcuts),
            FUZZY_SEARCH: termReady && fsReady,
            FS_LIST_VIEW: fsReady,
            FS_DOTFILES: fsReady,
            KB_PASSMODE: Boolean(w.keyboard?.container),
            DEV_DEBUG: typeof w.edex?.window?.toggleDevTools === "function",
            DEV_RELOAD: typeof w.location?.reload === "function",
        };
        if (action in ready && !ready[action]) return false;
        const term = w.term?.[w.currentTerm];
        switch (action) {
            case "COPY":
                if (!isTerminalHandle(term)) return false;
                await term.clipboard.copy();
                return true;
            case "PASTE":
                if (!isTerminalHandle(term)) return false;
                await term.clipboard.paste();
                return true;
            case "NEXT_TAB": {
                let next = 0;
                for (let offset = 1; offset <= 4; offset++) {
                    if (w.term?.[w.currentTerm + offset]) {
                        next = w.currentTerm + offset;
                        break;
                    }
                }
                await w.focusShellTab(next);
                return true;
            }
            case "PREVIOUS_TAB": {
                // From tab 0, i = 4 wraps to the highest existing tab
                // (tab 0 itself last); otherwise scan down from current.
                const i = w.currentTerm || 4;
                for (let index = i; index >= i - 4; index--) {
                    if (w.term?.[index] && (index !== w.currentTerm || index === i - 4)) {
                        await w.focusShellTab(index);
                        break;
                    }
                }
                return true;
            }
            case "TAB_1":
                await w.focusShellTab(0);
                return true;
            case "TAB_2":
                await w.focusShellTab(1);
                return true;
            case "TAB_3":
                await w.focusShellTab(2);
                return true;
            case "TAB_4":
                await w.focusShellTab(3);
                return true;
            case "TAB_5":
                await w.focusShellTab(4);
                return true;
            case "SETTINGS":
                await w.openSettings();
                return true;
            case "SHORTCUTS":
                w.openShortcutsHelp();
                return true;
            case "FUZZY_SEARCH":
                await deps.openFuzzyFinder();
                return true;
            case "FS_LIST_VIEW":
                w.fsDisp?.toggleListview();
                return true;
            case "FS_DOTFILES":
                w.fsDisp?.toggleHidedotfiles();
                return true;
            case "KB_PASSMODE":
                w.keyboard?.togglePasswordMode();
                return true;
            case "DEV_DEBUG":
                await w.edex?.window?.toggleDevTools?.();
                return true;
            case "DEV_RELOAD":
                w.location?.reload?.();
                return true;
            default:
                console.warn(`Unknown "${action}" app shortcut action`);
                return false;
        }
    };
}

export interface ShortcutTrigger {
    type: string;
    action: string;
    linebreak?: boolean;
    trigger?: string;
}

// Trigger dispatch: app actions go through useAppShortcut;
// shell commands are written into the active terminal by the
// renderer, exactly as before (main never executes them).
export function handleShortcutTrigger(
    shortcut: ShortcutTrigger,
    useAppShortcut: (action: string) => Promise<boolean>
): void {
    const w: ShortcutWindow = window;
    if (shortcut.type === "app") {
        Promise.resolve(useAppShortcut(shortcut.action)).catch((err: unknown) => console.warn(err));
    } else if (shortcut.type === "shell") {
        // Same intro window as useAppShortcut: no terminal yet
        // (or only a placeholder), drop instead of throwing.
        const term = w.term?.[w.currentTerm];
        const fn = shortcut.linebreak ? "writelr" : "write";
        if (!term || typeof term[fn] !== "function") return;
        term[fn](shortcut.action);
    } else {
        console.warn(`${shortcut.trigger} has unknown type`);
    }
}
