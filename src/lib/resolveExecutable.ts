// Shell executable resolution for boot: a bare name goes through
// PATH lookup, a path with a separator is checked directly and
// returned absolute — a relative shell ("./myshell", "bin/sh")
// kept relative would resolve against whatever cwd the terminal
// later spawns from, not the directory boot validated it in.
import * as fs from "node:fs";
import * as path from "node:path";

export interface ResolveExecutableDeps {
    // PATH lookup for bare names (Bun.which in boot).
    which?: (name: string) => string | null;
    accessSync?: typeof fs.accessSync;
    statSync?: typeof fs.statSync;
}

export function resolveExecutable(name: string, deps: ResolveExecutableDeps = {}): string | null {
    const which = deps.which ?? ((candidate: string) => Bun.which(candidate));
    const accessSync = deps.accessSync ?? fs.accessSync;
    const statSync = deps.statSync ?? fs.statSync;
    const candidate = name.includes("/") || name.includes(path.sep) ? path.resolve(name) : which(name);
    if (!candidate) return null;
    try {
        // X_OK alone passes for a directory (search permission),
        // so require a regular file: a directory "shell" otherwise
        // reaches spawn and kills boot.
        accessSync(candidate, fs.constants.X_OK);
        return statSync(candidate).isFile() ? candidate : null;
    } catch {
        return null;
    }
}
