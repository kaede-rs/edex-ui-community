// Sanitized one-line logger for lib/main modules without a
// BootContext logger: interpolated values (shell paths, env
// keys, error messages, RPC names) are renderer/OS-influenced,
// and a raw newline/ESC in one forges log lines or drives the
// terminal reading the log. Boot's logger is this same sink at
// more levels (safeLog.level), not a second implementation:
// sanitizeConfirmText (newlines become ␊, controls U+FFFD) and
// an 8192-char cap so one value cannot flood the log.
import { sanitizeConfirmText } from "./confirmText.js";

function write(level: string, args: unknown[]): void {
    // Errors keep their stack (boot's fatal path relies on it);
    // the sanitizer flattens it to one line like everything else.
    const raw = args.map((a) => (a instanceof Error ? a.stack || a.message : String(a))).join(" ");
    const line = sanitizeConfirmText(raw.length > 8192 ? `${raw.slice(0, 8192)}…` : raw);
    if (level === "fatal" || level === "error") console.error(`[${level}] ${line}`);
    else if (level === "warn") console.warn(`[${level}] ${line}`);
    else console.log(`[${level}] ${line}`);
}

export const safeLog = {
    warn: (...args: unknown[]): void => write("warn", args),
    error: (...args: unknown[]): void => write("error", args),
    info: (...args: unknown[]): void => write("info", args),
    // Any other boot level (fatal/debug/note/success/...), same sink.
    level: (level: string, ...args: unknown[]): void => write(level, args),
};
