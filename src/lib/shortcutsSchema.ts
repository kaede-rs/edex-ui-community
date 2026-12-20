// valibot schema for shortcut entries: element validation only; skip/failed sorting stays with
// the caller (missing/oversized trigger or enabled === false skipped silently before this runs;
// a schema failure lands in the failed list). Entries are loose objects: unknown keys pass
// through (full descriptor forwarded on trigger); enabled/linebreak not type-checked, matching
// registerAll (only enabled === false matters, and that is the caller's skip rule).
import * as v from "valibot";
import { MAX_SHORTCUTS } from "./shortcutsPolicy.js";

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

const triggerSchema = v.pipe(
    v.string("shortcut trigger must be a string"),
    v.maxLength(64, "shortcut trigger must be at most 64 characters")
);

const appShortcutSchema = v.looseObject({
    type: v.literal("app"),
    trigger: triggerSchema,
    action: v.picklist([...APP_SHORTCUT_ACTIONS, "TAB_X"], "shortcut action is not an allowed app action"),
});

const shellShortcutSchema = v.looseObject({
    type: v.literal("shell"),
    trigger: triggerSchema,
    // Shell actions are arbitrary command strings main never
    // executes; only the length is bounded.
    action: v.pipe(
        v.string("shell shortcut action must be a string"),
        v.maxLength(4096, "shortcut action must be at most 4096 characters")
    ),
});

export const shortcutSchema = v.variant(
    "type",
    [appShortcutSchema, shellShortcutSchema],
    'shortcut type must be "app" or "shell"'
);

export type ShortcutEntry = v.InferOutput<typeof shortcutSchema>;

export function safeParseShortcut(input: unknown) {
    return v.safeParse(shortcutSchema, input);
}

// Cap as schema: bridge truncates over-cap lists (warn once) rather than rejecting, so this only
// pins the value. Elements stay unknown: one bad entry fails individually, not the array.
const shortcutsMessage = `shortcuts must be an array of at most ${MAX_SHORTCUTS} entries`;
export const shortcutsSchema = v.pipe(
    v.array(v.unknown(), shortcutsMessage),
    v.maxLength(MAX_SHORTCUTS, shortcutsMessage)
);

export function safeParseShortcuts(input: unknown) {
    return v.safeParse(shortcutsSchema, input);
}
