import { flushSync, mount, unmount } from "svelte";
import { publish } from "./context.js";
import { loadPanelClasses } from "./panels.js";
import Keyboard from "./components/Keyboard.svelte";
import { keyboardApi, loadKeyboardLayout, type KeyboardLayout } from "./components/keyboardState.js";

// Publish before any <section id="keyboard"> exists: named access would make window.keyboard
// that element, and `if (window.keyboard)` callers would call methods it lacks. Stubs pre-mount.
publish("keyboard", keyboardApi);
// TerminalClient gates stdout audio on passwordMode === "false"; initialize to the section's
// dataset default or the gate stays shut (undefined) until mount. ??= keeps a pre-set "true"
// on the safe gated side.
publish("passwordMode", window.passwordMode ?? "false");

let keyboardInstance: Record<string, unknown> | null = null;
function mountKeyboard(
    layout: KeyboardLayout,
    placeholder: HTMLElement = document.getElementById("keyboard") as HTMLElement,
    // Remake passes the outgoing section's style/class: after
    // initUI reveals the keyboard both are empty, and mounting
    // with the hidden boot defaults left the remade keyboard
    // invisible (nothing clears them a second time).
    initialStyle?: string,
    initialClass?: string
): void {
    // Mount before the placeholder, then drop it: same body
    // position, and the component section carries the same
    // id/initial style the placeholder had.
    keyboardInstance = flushSync(() =>
        mount(Keyboard, { target: document.body, anchor: placeholder, props: { layout, initialStyle } })
    ) as Record<string, unknown>;
    placeholder.remove();
    if (initialClass !== undefined) {
        document.querySelector("section#keyboard")?.setAttribute("class", initialClass);
    }
    publish("keyboard", keyboardApi);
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

// Serialized: concurrent remakes both loaded, then unmounted
// the same instance and mounted two keyboards (the slower
// first call won). Queueing keeps call order, so the last
// requested layout is the one left mounted; a failed remake
// does not wedge the queue.
let remakeQueue: Promise<void> = Promise.resolve();
publish("remakeKeyboard", (layout?: string): Promise<void> => {
    const run = remakeQueue.then(() => remakeKeyboardOnce(layout));
    remakeQueue = run.catch(() => {});
    return run;
});

async function remakeKeyboardOnce(layout?: string): Promise<void> {
    const loaded = await loadKeyboardLayout(layout || window.settings.keyboard, { fallback: false });
    // Reject before unmounting so a broken layout file cannot
    // take the working keyboard down with it.
    if (!isUsableKeyboardLayout(loaded)) throw new Error(`Keyboard layout "${layout}" is invalid`);
    // Confirm the override before unmounting (themeChanger's
    // order): a cancelled confirmation must leave the working
    // keyboard mounted, not a remade one the override denies.
    await window.edex.settings.setKbOverride(layout);
    const outgoing = document.querySelector("section#keyboard");
    const initialStyle = outgoing?.getAttribute("style") ?? undefined;
    const initialClass = outgoing?.getAttribute("class") ?? undefined;
    if (keyboardInstance) {
        await unmount(keyboardInstance);
        keyboardInstance = null;
        // Unmount empties the section but can leave the element
        // itself connected (anchor mount into body): a leftover
        // empty section#keyboard duplicates the id and wins
        // getElementById over the live keyboard. Drop any
        // remnants before the placeholder goes in.
        document.querySelectorAll("section#keyboard").forEach((el) => el.remove());
    }
    // Placeholder keeps the mount position (body end, after
    // filesystem) after unmount removes the section. Passed by
    // element, not looked up by id: the unmounted section can
    // still be in the DOM here, and getElementById would return
    // it — mountKeyboard would then remove the old section and
    // leave this empty placeholder behind as a second #keyboard.
    const placeholder = document.createElement("section");
    placeholder.id = "keyboard";
    placeholder.setAttribute("aria-hidden", "true");
    placeholder.setAttribute("style", "opacity:0; width: 0px; overflow: hidden;");
    document.body.appendChild(placeholder);
    mountKeyboard(loaded, placeholder, initialStyle, initialClass);
}
