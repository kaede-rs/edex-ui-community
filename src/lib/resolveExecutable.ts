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
    platform?: string;
}

export function resolveExecutable(name: string, deps: ResolveExecutableDeps = {}): string | null {
    const which = deps.which ?? ((candidate: string) => Bun.which(candidate));
    const accessSync = deps.accessSync ?? fs.accessSync;
    const statSync = deps.statSync ?? fs.statSync;
    const platform = deps.platform ?? process.platform;
    if (platform === "win32") {
        // Drive-relative "C:foo" resolves against that drive's
        // remembered cwd, not boot's: path.resolve would silently
        // absolutize it to a place the user never named.
        if (/^[A-Za-z]:[^\\/]/.test(name)) return null;
    }
    const candidate = name.includes("/") || name.includes(path.sep) ? path.resolve(name) : which(name);
    if (!candidate) return null;
    if (platform === "win32") {
        // A shell on a UNC share: the sync access/stat below has
        // no timeout, so a dead share hangs boot; and the shell
        // binary would be fetched over SMB at every launch.
        // Reject so boot falls back to the stock local shell.
        if (/^[\\/]{2}/.test(candidate)) return null;
        // PATHEXT lookup can land on .bat/.cmd/.ps1 (Bun.which
        // honours it): scripts are not spawnable as a terminal
        // shell (CreateProcess needs a real executable; an
        // interpreter would have to run it), so reject and let
        // boot fall back. Allowlist, not denylist: only .exe/.com
        // are CreateProcess images; extensionless, .vbs/.js/.wsf
        // (script hosts), .scr/.msi/.lnk and every other spelling
        // fail the same way. Trailing dots/spaces are stripped
        // by Windows first, so judge the stripped basename
        // ("myshell." is extensionless, a dot in a parent dir
        // does not count).
        const base = (candidate.split(/[\\/]/).pop() ?? "").replace(/[. ]+$/, "");
        if (!/\.(exe|com)$/i.test(base)) return null;
        if (/^[A-Za-z]:[^\\/]/.test(candidate)) return null;
    }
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
