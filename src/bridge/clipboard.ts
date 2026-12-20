// Clipboard namespace of the window.edex bridge.
import { Utils } from "electrobun/main";
import { invoke } from "./context.js";
import type { BridgeContext } from "./context.js";

export function registerClipboardBridge(ctx: BridgeContext): void {
    const { reject } = ctx;
    // Clipboard read cannot be tied to a paste gesture from main (no user-activation proof); kept
    // for the terminal paste shortcut, recorded as residual renderer-compromise impact.
    // Electrobun returns null for empty clipboard; the renderer contract is a string.
    // Same 1 MiB cap as writeText: an unbounded clipboard must
    // not be hauled into the renderer (paste path) whole.
    invoke("clipboard", "readText", () => {
        const text = Utils.clipboardReadText() ?? "";
        if (text.length > 1024 * 1024) reject("clipboard text exceeds 1 MiB");
        return text;
    });
    invoke("clipboard", "writeText", (text) => {
        if (typeof text !== "string" || text.length > 1024 * 1024) {
            reject("clipboard text must be a string of at most 1 MiB");
        }
        Utils.clipboardWriteText(text as string);
        return true;
    });
}
