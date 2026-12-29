// Split from boot.ts so ready guards are unit-testable without
// the boot sequence; boot.ts injects the FuzzyFinder mount.
import type { FuzzyFinderHandle } from "./components/componentTypes.js";
import type { TerminalClientHandle } from "./components/TerminalClient.svelte";
import { publish } from "./windowGlobals.js";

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

// The chunk load is async, so a double-press could mount twice
// (the blocked mount overwrote activeFuzzyFinder with an empty
// handle, breaking the first modal's Select). The flag covers
// the load window; the claim until the modal closes.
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
        publish("activeFuzzyFinder", handle);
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

// F6 focus-region cycle (terminal -> tab strip -> filesystem
// roving row -> top processes -> on-screen keyboard ->
// terminal): the one key taken from the shell, so keyboard
// users can escape the terminal without tabbing through every
// panel. Missing or hidden regions (empty filesystem, toplist
// not mounted yet, keyboard hidden by a notype theme or
// cyborg-focus, whose keys are display:none by design except
// the pressed-key flash) are skipped; an open modal keeps
// focus, so the cycle is a no-op there.
export function cycleFocusRegion(): boolean {
    if (document.querySelector(".modal_popup")) return false;
    const w: ShortcutWindow = window;
    const regions: { name: string; focus: () => boolean }[] = [
        {
            name: "terminal",
            focus: () => {
                const term = w.term?.[w.currentTerm] as { term?: { focus?: () => void } } | undefined;
                if (typeof term?.term?.focus !== "function") return false;
                term.term.focus();
                return true;
            },
        },
        {
            name: "tabs",
            focus: () =>
                focusFirst("#main_shell_tabs [tabindex='0']") || focusFirst("#main_shell_tabs [data-shell-tab]"),
        },
        { name: "filesystem", focus: () => focusFirst("#fs_disp_container [tabindex='0']") },
        { name: "toplist", focus: () => focusFirst("#mod_toplist button") },
        { name: "keyboard", focus: () => focusFirst("#keyboard .keyboard_key[tabindex='0']") },
    ];
    const active = document.activeElement;
    const current = active?.closest("#main_shell_tabs")
        ? "tabs"
        : active?.closest("#fs_disp_container")
          ? "filesystem"
          : active?.closest("#mod_toplist")
            ? "toplist"
            : active?.closest("#keyboard")
              ? "keyboard"
              : "terminal";
    const start = regions.findIndex((region) => region.name === current);
    for (let step = 1; step <= regions.length; step++) {
        if (regions[(start + step) % regions.length]!.focus()) return true;
    }
    return false;
}

function focusFirst(selector: string): boolean {
    const el = document.querySelector<HTMLElement>(selector);
    if (!el || !isVisible(el)) return false;
    el.focus();
    return document.activeElement === el;
}

// A display:none region (hidden filesystem band, notype /
// cyborg-focus keyboard) must not become an invisible focus
// stop. Ancestors count: the hiding rule usually targets the
// section, not the focusable row/key inside it.
function isVisible(el: HTMLElement): boolean {
    for (let node: HTMLElement | null = el; node; node = node.parentElement) {
        if (node.getAttribute?.("aria-hidden") === "true") return false;
        const style = getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
            return false;
        }
    }
    return true;
}

export function createUseAppShortcut(deps: { openFuzzyFinder: () => Promise<void> }) {
    return async (action: string): Promise<boolean> => {
        const w: ShortcutWindow = window;
        // Shortcuts register before the intro finishes: drop actions whose pieces do not exist yet, never throw.
        const termReady = Boolean(w.term?.[w.currentTerm]);
        const fsReady = Boolean(w.fsDisp);
        // Tab movement must survive the current tab dying: initUI
        // deletes the slot, then asks for PREVIOUS_TAB — gating on
        // the current slot made that recovery a no-op and stranded
        // the user on a dead tab. Any surviving tab (or a spawnable
        // slot next to one) is enough; no terminal at all (intro)
        // still drops the shortcut.
        const anyTerm = Boolean(w.term && Object.values(w.term).some(Boolean));
        const tabReady = anyTerm && fsReady && Boolean(w.audioManager);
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
            FOCUS_REGION: termReady,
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
                w.fsDisp?.toggleFsListView();
                return true;
            case "FS_DOTFILES":
                w.fsDisp?.toggleHideDotfiles();
                return true;
            case "KB_PASSMODE":
                w.keyboard?.togglePasswordMode();
                return true;
            case "FOCUS_REGION":
                return cycleFocusRegion();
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

// Shell commands are written into the active terminal by the
// renderer; main never executes them.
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
