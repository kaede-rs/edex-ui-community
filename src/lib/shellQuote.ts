// Quote one argument for the terminal (file click/fuzzy finder), branching on the configured
// shell's basename, not platform: Git-Bash on Windows needs POSIX quoting (PowerShell '' would
// leave a';cmd;'b executable), PowerShell on POSIX needs its own. cmd takes double quotes but
// expands %VAR% and (with delayed expansion on) !VAR! inside, so %, ! or " in cmd values is
// refused. Unknown shell: single quotes only
// with no quote character present — no escaping rule is trustworthy for it. Controls (C0+DEL,
// tab included) refused: typed text makes \x03/\x15/\r keystrokes and tab triggers completion.
// eslint-disable-next-line no-control-regex -- matching controls is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

type ShellKind = "cmd" | "powershell" | "fish" | "posix" | "unknown";

// Shells with POSIX single-quote rules ('\'' escape). csh/tcsh, elvish/nu/xonsh deliberately
// absent (different rules): they fall to "unknown" and quote-bearing paths are refused.
// Shared shell-name sets live here so quoting, shellArgs splitting
// (settingsNormalize) and the login-env probe (shellEnv) cannot
// drift apart; consumers whose fish handling differs say so by
// picking POSIX_SHELLS_WITH_FISH instead of re-listing names.
export const POSIX_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh", "mksh", "pdksh", "oksh", "yash"]);
// POSIX set plus fish: fish arg splitting and its `-ilc` env probe
// follow the POSIX forms, but its quoting escapes differ, so
// shellKind keeps fish separate above.
export const POSIX_SHELLS_WITH_FISH = new Set([...POSIX_SHELLS, "fish"]);
export const POWERSHELL_SHELLS = new Set(["powershell", "pwsh", "powershell-preview"]);

// Normalized shell basename, shared with terminalServer's
// login-flag lookup: path stripped (either separator),
// lowercased, leading "-" (login argv[0]) and ".exe" removed.
export function shellBasename(shell: string | undefined): string {
    return (typeof shell === "string" ? shell.split(/[\\/]/).pop() || "" : "")
        .toLowerCase()
        .replace(/^-/, "")
        .replace(/\.exe$/, "");
}

function shellKind(shell: string | undefined, platform: string | undefined): ShellKind {
    const base = shellBasename(shell);
    if (!base) return platform === "win32" ? "powershell" : "posix";
    if (base === "cmd") return "cmd";
    if (POWERSHELL_SHELLS.has(base)) return "powershell";
    if (base === "fish") return "fish";
    if (POSIX_SHELLS.has(base)) return "posix";
    return "unknown";
}

/** @param shell configured shell name/path, if known */
export function quoteShellArg(value: string, platform?: string, shell?: string): string {
    const text = String(value);
    if (CONTROL_CHARS.test(text)) {
        throw new Error("refusing to type a path containing control characters into the terminal");
    }
    switch (shellKind(shell, platform)) {
        case "cmd":
            if (/["%!]/.test(text)) {
                throw new Error('refusing to type a path containing ", % or ! into cmd.exe');
            }
            return `"${text}"`;
        case "powershell":
            // PowerShell's tokenizer also treats curly quotes as string delimiters,
            // so one inside the value would end the quoted string early: refuse.
            if (/[\u2018\u2019\u201c\u201d]/.test(text)) {
                throw new Error("refusing to type a path containing curly quotes into PowerShell");
            }
            // PowerShell single-quoted strings: '' is an escaped quote.
            return `'${text.replace(/'/g, "''")}'`;
        case "fish":
            // Fish single quotes escape only \' and \\; the POSIX
            // '\'' form would also work, but a trailing backslash
            // (C:\) would escape the closing quote, so escape both.
            return `'${text.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
        case "posix":
            return `'${text.replace(/'/g, `'\\''`)}'`;
        case "unknown":
            if (/['"\u2018\u2019\u201c\u201d]/.test(text)) {
                throw new Error("refusing to type a path containing quotes into an unrecognised shell");
            }
            return `'${text}'`;
    }
}

// Cd into a child dir by bare name. The "./" prefix is load-bearing: a bare operand is looked
// up in CDPATH first (POSIX/fish) and a dir named "-" reads as $OLDPWD. Prefixed = child of cwd.
export function relativeCdCommand(name: string, platform?: string, shell?: string): string {
    const kind = shellKind(shell, platform);
    const prefix = kind === "cmd" || kind === "powershell" ? ".\\" : "./";
    return `cd ${quoteShellArg(prefix + name, platform, shell)}`;
}

// The shell whose quoting rules the terminal actually speaks. Main resolves settings.shell
// (PATH lookup + fallback): quoting for the configured name would fish-quote into the bash that
// spawned after fish was uninstalled. realShell is symlink-resolved (link "fish" -> bash quotes
// as bash); busybox/toybox dispatch on argv[0], so their link name wins. Wrappers (env/wsl/sudo)
// and lone "-c exec <shell>" hand over to the inner shell, whose name counts; other -c commands
// leave no trustworthy rules, reported unrecognised so quote-bearing paths are refused.
const WRAPPER_SHELLS = new Set(["env", "wsl", "busybox", "toybox", "sudo", "doas", "nice", "nohup", "stdbuf"]);

// Wrapper options that consume the next token: without this, "sudo -u bash fish"
// reads the user name "bash" as the inner shell and quotes for the wrong shell.
const WRAPPER_ARG_OPTIONS: Record<string, { short: string; long: string[] }> = {
    env: { short: "uCS", long: ["unset", "chdir", "split-string", "argv0"] },
    wsl: { short: "du", long: ["distribution", "user", "cd", "shell-type"] },
    sudo: {
        short: "ughpCDRTUrtca",
        long: [
            "user",
            "group",
            "host",
            "prompt",
            "chdir",
            "chroot",
            "command-timeout",
            "other-user",
            "role",
            "type",
            "close-from",
        ],
    },
    doas: { short: "uCa", long: [] },
    nice: { short: "n", long: ["adjustment"] },
    nohup: { short: "", long: [] },
    stdbuf: { short: "ioe", long: ["input", "output", "error"] },
    busybox: { short: "", long: [] },
    toybox: { short: "", long: [] },
};

// First non-option token of a wrapper invocation (the command it
// hands over to) plus its arguments, or null when there is none.
function wrapperCommand(base: string, args: string[]): { command: string; rest: string[] } | null {
    const options = WRAPPER_ARG_OPTIONS[base] ?? { short: "", long: [] };
    for (let i = 0; i < args.length; i++) {
        const arg = args[i] as string;
        if (arg === "--") {
            return i + 1 < args.length ? { command: args[i + 1] as string, rest: args.slice(i + 2) } : null;
        }
        if ((base === "env" || base === "sudo") && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) continue;
        if (arg.startsWith("--") && arg.length > 2) {
            const name = (arg.slice(2).split("=")[0] as string).toLowerCase();
            if (!arg.includes("=") && options.long.includes(name)) i++;
            continue;
        }
        if (arg.startsWith("-") && arg.length > 1) {
            // Combined cluster: an arg-taking letter consumes the
            // rest of the token, or the next token when it is last.
            for (let j = 1; j < arg.length; j++) {
                if (!options.short.includes(arg[j] as string)) continue;
                if (j === arg.length - 1) i++;
                break;
            }
            continue;
        }
        return { command: arg, rest: args.slice(i + 1) };
    }
    return null;
}

// A command string that is exactly one shell invocation (optional
// exec, optional flags): the shell that ends up reading the
// terminal. Anything compound returns null (unjudgeable).
function loneShellCommand(command: string): { shell: string; exec: boolean } | null {
    const inner = /^(exec\s+)?("[^"]+"|'[^']+'|\S+)(?:\s+-[^\s;|&]+)*$/.exec(command.trim());
    if (!inner) return null;
    const shell = (inner[2] as string).replace(/^["']|["']$/g, "");
    return shellKind(shell, undefined) !== "unknown" ? { shell, exec: !!inner[1] } : null;
}

// A known shell named anywhere in a compound command may be the
// one reading at click time, so the outer rules cannot be trusted.
function mentionsShell(command: string): boolean {
    return command.split(/[^A-Za-z0-9_./\\-]+/).some((token) => token && shellKind(token, undefined) !== "unknown");
}

export function effectiveShellForQuoting(shell: string, shellArgs: readonly string[] = [], realShell?: string): string {
    const linkBase = shellBasename(shell);
    const realBase = shellBasename(realShell);
    let base = realBase || linkBase;
    if ((base === "busybox" || base === "toybox") && shellKind(linkBase, undefined) !== "unknown") {
        base = linkBase;
    }
    const args = shellArgs.filter((arg) => typeof arg === "string");
    if (WRAPPER_SHELLS.has(base)) {
        const inner = wrapperCommand(base, args);
        if (!inner) return base;
        const innerBase = shellBasename(inner.command);
        // Nested wrapper (env sudo fish) or a shell with its own
        // args (env bash -c ...): judge the inner invocation.
        if (WRAPPER_SHELLS.has(innerBase) || shellKind(inner.command, undefined) !== "unknown") {
            return effectiveShellForQuoting(inner.command, inner.rest);
        }
        return base;
    }
    const kind = shellKind(base, undefined);
    if (kind === "unknown") return base;
    // Command-flag scan. outerStays: PowerShell -NoExit / cmd /k
    // keep the outer shell after a plain startup command, but an
    // inner shell means either may read at click time: trust
    // neither. fish -C is init-only: a plain command leaves fish
    // in charge, an exec replaces it, anything else is unknown.
    // A script operand / encoded command is likewise unjudgeable.
    let outerStays = false;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i] as string;
        let command: string | null;
        let initOnly = false;
        if (kind === "cmd") {
            if (/^\/k$/i.test(arg)) {
                outerStays = true;
                command = args.slice(i + 1).join(" ");
                if (!command) break;
            } else if (/^\/c$/i.test(arg)) {
                command = args.slice(i + 1).join(" ");
            } else if (/^\/[ck]./i.test(arg)) {
                // Attached /k<command> or /c<command>: the command
                // text is glued to the switch, unjudgeable here.
                return "unknown-shell";
            } else if (/^\//.test(arg)) {
                continue;
            } else {
                return "unknown-shell";
            }
        } else if (kind === "powershell") {
            // PowerShell accepts any unambiguous parameter prefix
            // (-encodedc, -fil, -noe) and :/= attached values, so
            // match by prefix, not by enumerated spellings. -e/-ec/
            // -enc are EncodedCommand's special short forms.
            const lower = arg.toLowerCase();
            const name = lower.replace(/^-+/, "").split(/[:=]/)[0] as string;
            const attached = /[:=]/.test(lower);
            const isPrefixOf = (full: string, minLength: number): boolean =>
                name.length >= minLength && full.startsWith(name);
            if (isPrefixOf("noexit", 3)) {
                outerStays = true;
                continue;
            }
            if (isPrefixOf("command", 1)) {
                const commandMatch = /^-{1,2}[a-z]+[:=](.*)$/.exec(lower);
                command = commandMatch ? (commandMatch[1] as string) : args.slice(i + 1).join(" ");
            } else if (
                name === "e" ||
                name === "ec" ||
                isPrefixOf("encodedcommand", 3) ||
                isPrefixOf("encodedarguments", 8) ||
                isPrefixOf("file", 1)
            ) {
                return "unknown-shell";
            } else if (
                [
                    "executionpolicy",
                    "windowstyle",
                    "workingdirectory",
                    "configurationname",
                    "version",
                    "inputformat",
                    "outputformat",
                    "settingsfile",
                    "custompipename",
                ].some((full) => isPrefixOf(full, 2)) ||
                name === "wd"
            ) {
                if (!attached) i++; // value is the next token
                continue;
            } else if (arg.startsWith("-") && arg !== "-") {
                continue;
            } else {
                return "unknown-shell";
            }
        } else {
            // fish / POSIX: -c in a combined cluster (-ic) takes the
            // next token; fish -C is the init-command spelling. An
            // attached form (-cexec, -Cexec) glues the command to
            // the cluster: unjudgeable, never guess the split.
            const longCommand = /^--(?:command|init-command)(?:=(.*))?$/.exec(arg);
            const cluster = /^[+-][a-zA-Z]+$/.exec(arg)?.[0];
            if (longCommand) {
                initOnly = arg.startsWith("--init-command");
                command = longCommand[1] ?? args[++i] ?? "";
            } else if (cluster) {
                let clusterCommand: string | null = null;
                let skipNext = false;
                for (let j = 1; j < cluster.length; j++) {
                    const letter = cluster[j] as string;
                    const isLast = j === cluster.length - 1;
                    if (letter === "c" || (kind === "fish" && letter === "C")) {
                        if (!isLast) return "unknown-shell"; // attached command text
                        initOnly = letter === "C";
                        clusterCommand = args[++i] ?? "";
                        break;
                    }
                    // -o/+o/-O (POSIX) and fish -d take an argument:
                    // the rest of the cluster, or the next token.
                    // Letters after them are that argument, not flags
                    // (-oc is option "c", not a command).
                    if (
                        (kind === "posix" && (letter === "o" || letter === "O")) ||
                        (kind === "fish" && letter === "d")
                    ) {
                        skipNext = isLast;
                        break;
                    }
                    if (kind === "posix" && letter === "s") {
                        return "unknown-shell"; // reads commands from stdin
                    }
                }
                if (clusterCommand === null) {
                    if (skipNext) i++;
                    continue;
                }
                command = clusterCommand;
            } else if (/^--/.test(arg)) {
                // Startup-file long options, =attached or GNU-style
                // abbreviated (--rcfile=/x, --init-f=/x): the file
                // runs at startup and may exec another shell.
                const name = (arg.slice(2).split("=")[0] as string).toLowerCase();
                if (name.length >= 2 && ("rcfile".startsWith(name) || "init-file".startsWith(name))) {
                    return "unknown-shell";
                }
                continue;
            } else if ((arg.startsWith("-") && arg !== "-") || arg.startsWith("+")) {
                continue;
            } else {
                return "unknown-shell"; // script operand
            }
        }
        if (!command.trim()) return "unknown-shell";
        const lone = loneShellCommand(command);
        if (initOnly) {
            if (lone?.exec) return lone.shell;
            if (lone || /\bexec\b/.test(command) || mentionsShell(command)) return "unknown-shell";
            continue; // plain init command: outer fish stays
        }
        if (lone) return outerStays ? "unknown-shell" : lone.shell;
        if (outerStays && !mentionsShell(command)) return base;
        return "unknown-shell";
    }
    if (realShell && base === realBase) return realShell;
    return base === linkBase ? shell : base;
}

// Cd to a disk/mount path. Bare drive root: cmd "C:" only switches drive to its remembered dir,
// so root needs cd /d "C:\"; PowerShell needs quoted Set-Location. cmd needs /d to cross drives
// for non-root too. cmd cannot cd to UNC at all, so UNC goes through pushd (temp drive); POSIX
// shells on Windows take the //server/share spelling.
export function cdShellCommand(targetPath: string, platform?: string, shell?: string): string {
    const kind = shellKind(shell, platform);
    if (platform === "win32") {
        const driveRoot = /^([A-Za-z]:)\\?$/.exec(targetPath);
        if (driveRoot) {
            if (kind === "cmd") return `cd /d ${quoteShellArg(`${driveRoot[1]}\\`, platform, shell)}`;
            return `cd ${quoteShellArg(`${driveRoot[1]}\\`, platform, shell)}`;
        }
        const isUnc = /^\\\\[^\\]+\\[^\\]+/.test(targetPath) || /^\/\/[^/]+\/[^/]+/.test(targetPath);
        if (isUnc) {
            if (kind === "cmd") return `pushd ${quoteShellArg(targetPath, platform, shell)}`;
            if (kind === "posix" || kind === "fish") {
                return `cd ${quoteShellArg(targetPath.replace(/\\/g, "/"), platform, shell)}`;
            }
            return `cd ${quoteShellArg(targetPath, platform, shell)}`;
        }
        if (kind === "cmd") return `cd /d ${quoteShellArg(targetPath, platform, shell)}`;
    }
    return `cd ${quoteShellArg(targetPath, platform, shell)}`;
}
