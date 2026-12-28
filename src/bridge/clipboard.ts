import { Utils } from "electrobun/main";
import { registerInvoke } from "../main/rpcRegistry.js";
import type { BootContext } from "../main/bootContext.js";
import { createClipboardReadGate } from "../lib/clipboardGate.js";

export function registerClipboardBridge(ctx: BootContext): void {
    const { reject, log } = ctx;
    // Clipboard read cannot be tied to a paste gesture from main (no user-activation proof); kept
    // for the terminal paste shortcut, recorded as residual renderer-compromise impact. The rate
    // gate + audit log bound polling exfiltration: burst 8, then
    // 1/s, every served read logged by length only (never content).
    const readGate = createClipboardReadGate();
    registerInvoke("clipboard", "readText", () => {
        if (!readGate.tryAcquire()) reject("clipboard read rate limit exceeded");
        const text = Utils.clipboardReadText() ?? "";
        // Same 1 MiB cap as writeText: an unbounded clipboard must
        // not be hauled into the renderer (paste path) whole.
        if (text.length > 1024 * 1024) reject("clipboard text exceeds 1 MiB");
        log.info(`clipboard readText served (${text.length} chars)`);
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
