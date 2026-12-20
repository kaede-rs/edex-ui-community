// On-screen keyboard mount/remake. The placeholder section in
// buildShell keeps the body position; the component section
// carries the same id/initial style.
import { flushSync, mount, unmount } from "svelte";
import { loadPanelClasses } from "./panels.js";
import Keyboard from "./components/Keyboard.svelte";
import { keyboardApi, loadKeyboardLayout, type KeyboardLayout } from "./components/keyboardState.js";

// Publish before any <section id="keyboard"> exists: named access would make window.keyboard
// that element, and `if (window.keyboard)` callers would call methods it lacks. Stubs pre-mount.
// eslint-disable-next-line no-restricted-syntax -- pre-existing global; new state goes on window.edexState
window.keyboard = keyboardApi;
// TerminalClient gates stdout audio on passwordMode === "false"; initialize to the section's
// dataset default or the gate stays shut (undefined) until mount. ??= keeps a pre-set "true"
// on the safe gated side.
// eslint-disable-next-line no-restricted-syntax -- pre-existing global; new state goes on window.edexState
window.passwordMode ??= "false";

let keyboardInstance: Record<string, unknown> | null = null;
function mountKeyboard(layout: KeyboardLayout): void {
    const placeholder = document.getElementById("keyboard") as HTMLElement;
    // Mount before the placeholder, then drop it: same body
    // position, and the component section carries the same
    // id/initial style the placeholder had.
    keyboardInstance = flushSync(() =>
        mount(Keyboard, { target: document.body, anchor: placeholder, props: { layout } })
    ) as Record<string, unknown>;
    placeholder.remove();
    // eslint-disable-next-line no-restricted-syntax -- pre-existing global; new state goes on window.edexState
    window.keyboard = keyboardApi;
}

// Layout JSON is user-editable: usable = at least one row with a key Keyboard.svelte renders
// (string name/cmd and every field string; its filter drops any non-string field, so counting
// such a key would mount zero keys instead of falling back). Partial layouts mount (bad entries
// skipped); wholly unusable fall back to en-US.
export function isUsableKeyboardLayout(layout: unknown): layout is KeyboardLayout {
    if (!layout || typeof layout !== "object" || Array.isArray(layout)) return false;
    return Object.values(layout).some(
        (row) =>
            Array.isArray(row) &&
            row.some(
                (key) =>
                    key !== null &&
                    typeof key === "object" &&
                    !Array.isArray(key) &&
                    typeof (key as Record<string, unknown>).name === "string" &&
                    typeof (key as Record<string, unknown>).cmd === "string" &&
                    Object.values(key).every((value) => typeof value === "string")
            )
    );
}

export async function initKeyboard(): Promise<void> {
    // Panel CSS load started in boot(); awaited before first keyboard use. Failure throws into
    // reportBootFailure instead of hanging on the boot screen.
    await loadPanelClasses();
    let layout = await loadKeyboardLayout(window.settings.keyboard);
    if (!isUsableKeyboardLayout(layout)) {
        console.warn(`Keyboard layout "${window.settings.keyboard}" is invalid; using "en-US".`);
        window.settings.keyboard = "en-US";
        layout = await loadKeyboardLayout("en-US");
    }
    mountKeyboard(layout);
}

// eslint-disable-next-line no-restricted-syntax -- pre-existing global; new state goes on window.edexState
window.remakeKeyboard = async (layout?: string): Promise<void> => {
    const loaded = await loadKeyboardLayout(layout || window.settings.keyboard, { fallback: false });
    // Reject before unmounting so a broken layout file cannot
    // take the working keyboard down with it.
    if (!isUsableKeyboardLayout(loaded)) throw new Error(`Keyboard layout "${layout}" is invalid`);
    if (keyboardInstance) {
        await unmount(keyboardInstance);
        keyboardInstance = null;
    }
    // unmount removed the old section; a placeholder keeps the
    // mount position (body end, after filesystem) identical.
    document.body.insertAdjacentHTML(
        "beforeend",
        `<section id="keyboard" style="opacity:0; width: 0px; overflow: hidden;"></section>`
    );
    mountKeyboard(loaded);
    await window.edex.settings.setKbOverride(layout);
};
