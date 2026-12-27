import { Utils } from "electrobun/main";
import { registerInvoke } from "../main/rpcRegistry.js";
import type { BootContext } from "../main/bootContext.js";

export function registerClipboardBridge(ctx: BootContext): void {
    const { reject } = ctx;
    // Clipboard read cannot be tied to a paste gesture from main (no user-activation proof); kept
    // for the terminal paste shortcut, recorded as residual renderer-compromise impact.
    // Same 1 MiB cap as writeText: an unbounded clipboard must
    // not be hauled into the renderer (paste path) whole.
    registerInvoke("clipboard", "readText", () => {
        const text = Utils.clipboardReadText() ?? "";
        if (text.length > 1024 * 1024) reject("clipboard text exceeds 1 MiB");
        return text;
    });
    registerInvoke("clipboard", "writeText", (text) => {
        if (typeof text !== "string" || text.length > 1024 * 1024) {
            reject("clipboard text must be a string of at most 1 MiB");
        }
        Utils.clipboardWriteText(text as string);
        return true;
    });
}
