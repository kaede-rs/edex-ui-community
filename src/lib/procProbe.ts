// TTY process/cwd probe helpers for terminalServer: stock
// lsof/ps locations (macOS) and the Linux /proc foreground
// process lookup. Split out of terminalServer so the probe
// logic is unit-testable without the websocket server.
import { existsSync } from "node:fs";
import { readFile as readFileAsync, readdir as readdirAsync } from "node:fs/promises";

// Stock macOS lsof lives in /usr/sbin, which is not always on a
// GUI app's PATH; the absolute path also keeps a PATH-planted
// lsof from running. Fall back to PATH lookup only when the
// stock binary is absent (non-stock install).
export function lsofPath(exists: (path: string) => boolean = existsSync): string {
    return exists("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof";
}

// Same reasoning for ps (macOS probe only; Linux reads /proc):
// stock locations first, PATH lookup only when neither exists.
export function psPath(exists: (path: string) => boolean = existsSync): string {
    if (exists("/usr/bin/ps")) return "/usr/bin/ps";
    if (exists("/bin/ps")) return "/bin/ps";
    return "ps";
}

// lsof/ps normally answer in milliseconds; a hung probe must die
// instead of stacking behind the 2s tick gate.
export const PROBE_TIMEOUT_MS = 5000;

interface ProcStat {
    pid: number;
    comm: string;
    pgrp: number;
    session: number;
    tpgid: number;
}

// /proc/<pid>/stat: comm is parenthesized and may itself contain
// spaces/parens, so fields resume after the last ") " (state is
// field 3; pgrp 5, session 6, tpgid 8).
export function parseProcStat(text: string): ProcStat | null {
    const open = text.indexOf("(");
    const close = text.lastIndexOf(") ");
    if (open <= 0 || close <= open) return null;
    const pid = Number.parseInt(text.slice(0, open).trim(), 10);
    const fields = text.slice(close + 2).split(" ");
    const pgrp = Number.parseInt(fields[2] ?? "", 10);
    const session = Number.parseInt(fields[3] ?? "", 10);
    const tpgid = Number.parseInt(fields[5] ?? "", 10);
    if (![pid, pgrp, session, tpgid].every(Number.isInteger)) return null;
    return { pid, comm: text.slice(open + 1, close), pgrp, session, tpgid };
}

interface ProcIo {
    readdir: (dir: string) => Promise<string[]>;
    readFile: (file: string) => Promise<string>;
}

const defaultProcIo: ProcIo = {
    readdir: (dir) => readdirAsync(dir),
    readFile: (file) => readFileAsync(file, "utf-8"),
};

// Linux foreground-process name without spawning ps: the shell's
// tpgid names the foreground process group. Fast path: the
// group leader (pid == tpgid) alone, one stat read instead of
// scanning every pid on a busy desktop. Tradeoff, pinned in
// tests: a pipeline names its first command (the leader), not
// the highest-pid member the full scan used to pick. The leader
// is trusted only in the shell's session and group — a reused
// pid in another session is an impostor. Leader gone or
// untrusted falls back to the full scan (highest-pid member of
// the group in the shell's session). comm is the same 15-char
// truncated name ps prints. No controlling terminal (tpgid -1)
// or an empty group falls back to the shell's own comm, like
// the old ps -p fallback. A dead shell rejects.
export async function foregroundProcessName(shellPid: number, io: ProcIo = defaultProcIo): Promise<string> {
    const shell = parseProcStat(await io.readFile(`/proc/${shellPid}/stat`));
    if (!shell) throw new Error(`unparseable /proc/${shellPid}/stat`);
    if (shell.tpgid <= 0) return shell.comm;
    if (shell.tpgid === shellPid) return shell.comm;
    const leader = await io
        .readFile(`/proc/${shell.tpgid}/stat`)
        .then(parseProcStat)
        .catch(() => null);
    if (leader && leader.pgrp === shell.tpgid && leader.session === shell.session) return leader.comm;
    const names = (await io.readdir("/proc")).filter((name) => /^\d+$/.test(name));
    let best: ProcStat | null = null;
    // Chunked: one readFile per process on a busy desktop is
    // thousands of promises; 128 in flight bounds fd pressure
    // while staying far under the probe interval.
    for (let from = 0; from < names.length; from += 128) {
        const stats = await Promise.all(
            names.slice(from, from + 128).map(async (name) => {
                try {
                    return parseProcStat(await io.readFile(`/proc/${name}/stat`));
                } catch {
                    return null; // Exited mid-scan.
                }
            })
        );
        for (const stat of stats) {
            if (stat && stat.pgrp === shell.tpgid && stat.session === shell.session && (!best || stat.pid > best.pid)) {
                best = stat;
            }
        }
    }
    return best?.comm ?? shell.comm;
}
