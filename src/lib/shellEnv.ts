import { POSIX_SHELLS_WITH_FISH, shellBasename } from "./shellQuote.js";
import { safeLog } from "./safeLog.js";

// Login-shell env, shell-env's contract (win32 and non-POSIX shells = process.env; else `-ilc`
// delimiter-wrapped `command env`, ANSI stripped, KEY=value parsed) but owned here: shell-env
// exposed no child handle, so a hung rc file could only be abandoned, not killed. Timeout and
// the output cap SIGKILL the shell (interactive shells ignore SIGTERM) and stdin is EOF so rc
// files reading stdin finish instead of blocking; the caller then falls back to process.env.
const DELIMITER = "_SHELL_ENV_DELIMITER_";
// Cap stdout well above any real environment: a spewing rc file must not grow main's memory until the timeout.
export const SHELL_ENV_MAX_STDOUT_BYTES = 1024 * 1024;
const SHELL_COMMAND = `echo -n "${DELIMITER}"; command env; echo -n "${DELIMITER}"; exit`;
// CSI/OSC/single-char escapes (strip-ansi's surface), built from a string to keep controls out of a regex literal.
const ANSI_PATTERN = new RegExp(
    "[\\u001B\\u009B][[\\]()#;?]*(?:(?:(?:[a-zA-Z\\d]*(?:;[-a-zA-Z\\d/#&.:=?%@~_]*)*)?\\u0007)" +
        "|(?:(?:\\d{1,4}(?:[;:]\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]))",
    "g"
);

// POSIX env name: a malformed key ("BASH_FUNC_f%%", "a b", "=x", continuation line) is not a
// variable any child can receive, and "__proto__" must never merge into prototype pollution.
// Invalid keys dropped, not fatal: one bad line must not lose the whole login environment.
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function parseEnv(stdout: string): Record<string, string> {
    const body = stdout.split(DELIMITER)[1];
    if (body === undefined) throw new Error("shell environment output had no delimiter");
    const env: Record<string, string> = {};
    for (const line of body.replace(ANSI_PATTERN, "").split("\n").filter(Boolean)) {
        const [key, ...values] = line.split("=");
        if (key && key !== "__proto__" && ENV_KEY_PATTERN.test(key)) env[key] = values.join("=");
    }
    return env;
}

// Shells whose `-ilc` runs the POSIX command below as written: the POSIX set from shellQuote
// plus fish (`echo -n`, `command env` and `exit` all mean the same there), i.e.
// POSIX_SHELLS_WITH_FISH. pwsh/nu/elvish/cmd, csh/tcsh, xonsh and unknown names reject or
// misparse `-ilc`, so spawning them only to fail into the caller's process.env fallback hides
// why the login env is missing; they take the fallback up front, with a warning naming the shell.
const READABLE_SHELLS = POSIX_SHELLS_WITH_FISH;

export async function readShellEnv(
    shell: string,
    timeoutMs = 10000,
    platform: string = process.platform,
    warn: (message: string) => void = (message) => safeLog.warn(message)
): Promise<Record<string, string | undefined>> {
    if (platform === "win32") return { ...process.env };
    if (!READABLE_SHELLS.has(shellBasename(shell))) {
        warn(
            `Cannot read login-shell environment from ${shell || "(empty shell)"}: ` +
                "only POSIX shells and fish support the -ilc env probe; using process environment."
        );
        return { ...process.env };
    }
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (typeof value === "string") env[key] = value;
    }
    // Disables Oh My Zsh auto-update / tmux autostart, which can
    // block the login shell (shell-env set the same three).
    env.DISABLE_AUTO_UPDATE = "true";
    env.ZSH_TMUX_AUTOSTARTED = "true";
    env.ZSH_TMUX_AUTOSTART = "false";
    const proc = Bun.spawn([shell, "-ilc", SHELL_COMMAND], {
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reader = proc.stdout.getReader();
    const readStdout = async (): Promise<string> => {
        const decoder = new TextDecoder();
        let text = "";
        let bytes = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return text + decoder.decode();
            bytes += value.byteLength;
            if (bytes > SHELL_ENV_MAX_STDOUT_BYTES) {
                proc.kill("SIGKILL");
                void reader.cancel().catch(() => {});
                throw new Error(`login shell output exceeded ${SHELL_ENV_MAX_STDOUT_BYTES} bytes`);
            }
            text += decoder.decode(value, { stream: true });
        }
    };
    try {
        const [stdout, exitCode] = await Promise.race([
            Promise.all([readStdout(), proc.exited]),
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    proc.kill("SIGKILL");
                    // A grandchild inheriting the pipe would
                    // otherwise hold it (and this process's event
                    // loop) open long after the shell is dead.
                    void reader.cancel().catch(() => {});
                    reject(new Error(`timed out after ${timeoutMs / 1000}s`));
                }, timeoutMs);
            }),
        ]);
        if (exitCode !== 0) throw new Error(`login shell exited with code ${exitCode}`);
        return parseEnv(stdout);
    } finally {
        clearTimeout(timer);
    }
}
