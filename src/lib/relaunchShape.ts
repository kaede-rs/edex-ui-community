// Relaunch process-shape classification, split from boot so the
// shapes are unit-testable (boot imports Electrobun). Only two
// shapes relaunch ("bun-entry": bundled bun + existing entry
// file, since bun with only flags starts a REPL; "launcher":
// launcher itself + flag-only argv, replaying the original
// launch); anything else aborts and stays running rather than
// guessing an argv layout that could lose the loader environment
// or double-launch beside this instance.
export type RelaunchShape = "bun-entry" | "bun-without-entry" | "launcher" | "launcher-with-entry" | "unknown";

// argv is process.argv.slice(1): the entry candidate is argv[0].
// entryIsFile is injected so classification stays pure in tests.
export function classifyRelaunchShape(
    execPath: string,
    argv: readonly string[],
    entryIsFile: (entry: string) => boolean
): RelaunchShape {
    const execBase = execPath.split(/[\\/]/).pop() ?? "";
    const entry = argv[0];
    if (/^bun(\.exe)?$/i.test(execBase)) {
        return entry && !entry.startsWith("-") && entryIsFile(entry) ? "bun-entry" : "bun-without-entry";
    }
    if (/^launcher(\.exe)?$/i.test(execBase)) {
        return !entry || entry.startsWith("-") ? "launcher" : "launcher-with-entry";
    }
    return "unknown";
}

// Log-safe process description: shape + exec basename + argv
// token shapes. Flag names survive (they are the app's own
// switches); flag values and positional args are redacted, since
// argv can carry paths and secrets a log line must not keep.
export function describeProcessShape(
    execPath: string,
    argv: readonly string[],
    entryIsFile: (entry: string) => boolean
): string {
    const execBase = execPath.split(/[\\/]/).pop() ?? "";
    const tokens = argv.map((arg) => {
        const flag = /^(--?[A-Za-z][A-Za-z0-9-]*)(=.*)?$/.exec(arg);
        if (!flag) return "<arg>";
        return flag[2] ? `${flag[1]}=<value>` : (flag[1] as string);
    });
    return `shape=${classifyRelaunchShape(execPath, argv, entryIsFile)} exec=${execBase} argv=[${tokens.join(", ")}]`;
}
