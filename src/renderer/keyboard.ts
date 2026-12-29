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
// Layout of the live keyboard, for remounting it when a remake's
// mount throws after the old instance was already unmounted.
let currentLayout: KeyboardLayout | null = null;

function makePlaceholder(): HTMLElement {
    const placeholder = document.createElement("section");
    placeholder.id = "keyboard";
    placeholder.setAttribute("aria-hidden", "true");
    placeholder.setAttribute("style", "opacity:0; width: 0px; overflow: hidden;");
    document.body.appendChild(placeholder);
    return placeholder;
}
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
    currentLayout = layout;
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
    try {
        mountKeyboard(layout);
    } catch (err) {
        // Mount threw (bad layout shape past the usable check):
        // drop the placeholder/remnants and retry once with
        // en-US instead of leaving a hidden empty section that
        // initUI then reveals as a dead keyboard.
        keyboardInstance = null;
        document.querySelectorAll("section#keyboard").forEach((el) => el.remove());
        if (window.settings.keyboard === "en-US") throw err;
        console.warn(`Keyboard layout "${window.settings.keyboard}" failed to mount; using "en-US".`, err);
        window.settings.keyboard = "en-US";
        mountKeyboard(await loadKeyboardLayout("en-US"), makePlaceholder());
    }
}

// Serialized: concurrent remakes both loaded, then unmounted
// the same instance and mounted two keyboards (the slower
// first call won). Queueing keeps call order, so the last
// requested layout is the one left mounted; a failed remake
// does not wedge the queue.
let remakeQueue: Promise<void> = Promise.resolve();
publish("remakeKeyboard", (layout?: string): Promise<void> => {
    const run = remakeQueue.then(() => remakeKeyboardOnce(layout));
    // Queue tail swallows the failure (the caller still gets it
    // via run) so one failed remake cannot wedge later ones.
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
    // A leftover placeholder (no key rows) is not the outgoing
    // keyboard: capturing its hidden boot style/class would
    // mount the new keyboard invisible. Remakes only happen
    // after reveal, so a placeholder means "visible, no class".
    const isPlaceholder = !outgoing?.querySelector(".keyboard_row");
    const initialStyle = isPlaceholder ? "" : (outgoing?.getAttribute("style") ?? undefined);
    const initialClass = isPlaceholder ? "" : (outgoing?.getAttribute("class") ?? undefined);
    const previousLayout = currentLayout;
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
    const placeholder = makePlaceholder();
    try {
        mountKeyboard(loaded, placeholder, initialStyle, initialClass);
    } catch (err) {
        // Mount failed after the old keyboard was unmounted:
        // remove the placeholder and any partial section, then
        // remount the previous layout so the user keeps a
        // working keyboard. The original error still propagates.
        keyboardInstance = null;
        document.querySelectorAll("section#keyboard").forEach((el) => el.remove());
        if (previousLayout) {
            try {
                mountKeyboard(previousLayout, makePlaceholder(), initialStyle, initialClass);
            } catch {
                // Recovery mount failed too: leave no placeholder
                // behind; the original error is the one reported.
                keyboardInstance = null;
                document.querySelectorAll("section#keyboard").forEach((el) => el.remove());
            }
        }
        throw err;
    }
}
