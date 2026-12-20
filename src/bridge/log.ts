// Log namespace of the window.edex bridge: renderer log lines,
// type-allowlisted and truncated.
import { send } from "./context.js";
import type { BridgeContext, LogType } from "./context.js";

export function registerLogBridge(ctx: BridgeContext): void {
    const { log: signale } = ctx;
    // log
    // Unknown type → signale.warn + drop; content truncated to 4096 chars.
    const LOG_TYPES: readonly LogType[] = [
        "fatal",
        "error",
        "warn",
        "info",
        "debug",
        "note",
        "success",
        "pending",
        "watch",
        "complete",
        "start",
        "time",
        "timeEnd",
    ];
    send("log", "log", (type, content) => {
        // Renderer text must not forge extra log lines or terminal
        // escapes in main's log: controls (incl. \n and C1, whose
        // CSI/OSC spellings some terminals honour) and line
        // separators become "?" (tab kept).
        const clean = (value: unknown): string =>
            // eslint-disable-next-line no-control-regex -- matching controls is the point
            String(value).replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/g, "?");
        if (typeof type !== "string" || !LOG_TYPES.includes(type as LogType)) {
            signale.warn(`Bridge validation: unknown log type: ${clean(type).slice(0, 64)}`);
            return;
        }
        signale[type as LogType](clean(content).slice(0, 4096));
    });
}
