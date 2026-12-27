// Shortcut cap shared by boot/bridge: an abuse bound, not a product limit — a user's
// shortcuts.json may hold hundreds, so it sits far above the default set while bounding RPC
// payload and registration work.
export const MAX_SHORTCUTS = 1024;

// App actions registerAll accepts; TAB_X expands to TAB_1..TAB_5 in
// the caller, so it is valid input but never a registered action.
export const APP_SHORTCUT_ACTIONS = [
    "COPY",
    "PASTE",
    "NEXT_TAB",
    "PREVIOUS_TAB",
    "TAB_1",
    "TAB_2",
    "TAB_3",
    "TAB_4",
    "TAB_5",
    "SETTINGS",
    "SHORTCUTS",
    "FUZZY_SEARCH",
    "FS_LIST_VIEW",
    "FS_DOTFILES",
    "KB_PASSMODE",
    "DEV_DEBUG",
    "DEV_RELOAD",
] as const;

// Over-cap lists truncate to MAX_SHORTCUTS, never reject: excess must not block boot or
// registration. Warning latches because registration repeats on every window focus.
export function createShortcutsCapper(warn: (message: string) => void): <T>(shortcuts: readonly T[]) => T[] {
    let warned = false;
    return (shortcuts) => {
        if (shortcuts.length <= MAX_SHORTCUTS) return [...shortcuts];
        if (!warned) {
            warned = true;
            warn(`Too many shortcuts (${shortcuts.length}); only the first ${MAX_SHORTCUTS} entries are used.`);
        }
        return shortcuts.slice(0, MAX_SHORTCUTS);
    };
}

// macOS Cmd twin of a Ctrl trigger, or null: non-darwin never changes, no leading Ctrl = no
// twin, already naming Cmd/Command/Meta/Super = user's own binding. Bridge registers the twin
// alongside the original (both live) unless the user's list already claims that trigger.
// System-reserved Cmd combos never get a twin: Cmd+Tab / Cmd+Shift+Tab is the app switcher
// (the default NEXT_TAB/PREVIOUS_TAB Ctrl triggers would otherwise fight it), Cmd+Space is
// Spotlight, Cmd+` / Cmd+Shift+` cycles windows. Extra modifiers (Alt etc.) make a different
// combo the system does not reserve, so those still twin.
const SYSTEM_RESERVED_CMD_KEYS = new Set(["tab", "`"]);

function isSystemReservedCmdTwin(rest: string): boolean {
    const parts = rest.toLowerCase().split("+");
    const key = parts.at(-1) ?? "";
    const modifiers = parts.slice(0, -1);
    if (key === "space") return modifiers.length === 0;
    if (!SYSTEM_RESERVED_CMD_KEYS.has(key)) return false;
    return modifiers.every((modifier) => modifier === "shift");
}

export function darwinCmdTrigger(trigger: string, platform: string): string | null {
    if (platform !== "darwin") return null;
    if (!/^ctrl\+/i.test(trigger)) return null;
    if (/(^|\+)(cmd|command|meta|super)\+/i.test(trigger)) return null;
    const rest = trigger.slice(trigger.indexOf("+") + 1);
    if (isSystemReservedCmdTwin(rest)) return null;
    return `Cmd+${rest}`;
}

// Shortcut entry as forwarded to the renderer. Extra keys pass
// through unvalidated (full descriptor forwarded on trigger);
// registerAll's per-entry guards are the runtime check.
export type ShortcutEntry =
    | { type: "app"; trigger: string; action: (typeof APP_SHORTCUT_ACTIONS)[number] | "TAB_X"; [key: string]: unknown }
    | { type: "shell"; trigger: string; action: string; [key: string]: unknown };

export interface Shortcut {
    type: "app" | "shell";
    trigger: string;
    action: string;
    linebreak?: boolean;
    enabled: boolean;
}

export const DEFAULT_SHORTCUTS: Shortcut[] = [
    { type: "app", trigger: "Ctrl+Shift+C", action: "COPY", enabled: true },
    { type: "app", trigger: "Ctrl+Shift+V", action: "PASTE", enabled: true },
    { type: "app", trigger: "Ctrl+Tab", action: "NEXT_TAB", enabled: true },
    { type: "app", trigger: "Ctrl+Shift+Tab", action: "PREVIOUS_TAB", enabled: true },
    { type: "app", trigger: "Ctrl+X", action: "TAB_X", enabled: true },
    { type: "app", trigger: "Ctrl+Shift+S", action: "SETTINGS", enabled: true },
    { type: "app", trigger: "Ctrl+Shift+K", action: "SHORTCUTS", enabled: true },
    { type: "app", trigger: "Ctrl+Shift+F", action: "FUZZY_SEARCH", enabled: true },
    { type: "app", trigger: "Ctrl+Shift+L", action: "FS_LIST_VIEW", enabled: true },
    { type: "app", trigger: "Ctrl+Shift+H", action: "FS_DOTFILES", enabled: true },
    { type: "app", trigger: "Ctrl+Shift+P", action: "KB_PASSMODE", enabled: true },
    { type: "app", trigger: "Ctrl+Shift+I", action: "DEV_DEBUG", enabled: false },
    { type: "app", trigger: "Ctrl+Shift+F5", action: "DEV_RELOAD", enabled: true },
    { type: "shell", trigger: "Ctrl+Shift+Alt+Space", action: "neofetch", linebreak: true, enabled: false },
];
