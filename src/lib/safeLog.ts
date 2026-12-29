// Sanitized one-line logger for lib/main modules without a
// BootContext logger: interpolated values (shell paths, env
// keys, error messages, RPC names) are renderer/OS-influenced,
// and a raw newline/ESC in one forges log lines or drives the
// terminal reading the log. Same sink rules as boot's logger:
// sanitizeConfirmText (newlines become ␊, controls U+FFFD) and
// an 8192-char cap so one value cannot flood the log.
import { sanitizeConfirmText } from "./confirmText.js";

function write(level: "warn" | "error" | "info", args: unknown[]): void {
    const raw = args.map((a) => (a instanceof Error ? a.message : String(a))).join(" ");
    const line = sanitizeConfirmText(raw.length > 8192 ? `${raw.slice(0, 8192)}…` : raw);
    if (level === "error") console.error(`[error] ${line}`);
    else if (level === "warn") console.warn(`[warn] ${line}`);
    else console.log(`[info] ${line}`);
}

export const safeLog = {
    warn: (...args: unknown[]): void => write("warn", args),
    error: (...args: unknown[]): void => write("error", args),
    info: (...args: unknown[]): void => write("info", args),
};
