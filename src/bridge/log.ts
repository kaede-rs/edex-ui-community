import { registerSend } from "../main/rpcRegistry.js";
import type { BootContext, LogType } from "../main/bootContext.js";

export function registerLogBridge(ctx: BootContext): void {
    const { log } = ctx;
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
    registerSend("log", "log", (type, content) => {
        // Renderer text must not forge extra log lines or terminal
        // escapes in main's log: controls (incl. \n and C1, whose
        // CSI/OSC spellings some terminals honour) and line
        // separators become "?" (tab kept).
        const clean = (value: unknown): string =>
            // eslint-disable-next-line no-control-regex -- matching controls is the point
            String(value).replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/g, "?");
        if (typeof type !== "string" || !LOG_TYPES.includes(type as LogType)) {
            log.warn(`Bridge validation: unknown log type: ${clean(type).slice(0, 64)}`);
            return;
        }
        log[type as LogType](clean(content).slice(0, 4096));
    });
}
