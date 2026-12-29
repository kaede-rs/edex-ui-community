// Terminal server on Bun.Terminal + Bun.serve websockets. Wire
// contract: loopback, subprotocol token, single client, text frames.
import { execFile } from "node:child_process";
import { existsSync, readlink } from "node:fs";
import { readFile as readFileAsync, readdir as readdirAsync } from "node:fs/promises";
import { constants, homedir } from "node:os";
import { normalizeWsMessage } from "../lib/normalizeWsMessage.js";
import { sanitizeTerminalEnv } from "../lib/terminalEnv.js";
import { generateTerminalToken, isAuthorizedTerminalClient } from "../lib/terminalAuth.js";
import { shellBasename } from "../lib/shellQuote.js";
import { stockShellCandidates } from "../lib/bootDefaults.js";
import { safeLog } from "../lib/safeLog.js";

// Minimal Bun surface used here (Bun.Terminal spawn options are
// not in the bundled types).
interface BunTerminal {
    write(data: string): void;
    resize(cols: number, rows: number): void;
    close(): void;
}
interface BunSubprocess {
    pid: number;
    exited: Promise<number>;
    signalCode: string | null;
    terminal: BunTerminal;
    kill(signal?: string): void;
}
interface BunSocket {
    send(data: string): number;
    close(code?: number, reason?: string): void;
    readonly bufferedAmount?: number;
    // Identity token handed to server.upgrade; the same object
    // rides the socket into open/close.
    readonly data?: unknown;
}
interface BunServer {
    readonly port?: number;
    stop(closeActiveConnections?: boolean): void;
    requestIP(req: Request): { address: string } | null;
    upgrade(req: Request, opts: { headers: Record<string, string>; data: unknown }): boolean;
}
interface BunLike {
    spawn(
        cmd: string[],
        opts: {
            cwd?: string;
            env: Record<string, string>;
            terminal: {
                cols: number;
                rows: number;
                name: string;
                data: (terminal: BunTerminal, data: Uint8Array) => void;
            };
        }
    ): BunSubprocess;
    serve(opts: {
        hostname: string;
        port: number;
        fetch: (req: Request, server: BunServer) => Response | undefined;
        websocket: {
            maxPayloadLength: number;
            open: (ws: BunSocket) => void;
            message: (ws: BunSocket, msg: string | Buffer) => void;
            close: (ws: BunSocket, code: number, reason: string) => void;
        };
    }): BunServer;
}
const Bun = (globalThis as unknown as { Bun: BunLike }).Bun;

export interface TerminalServerOptions {
    port?: number;
    shell?: string;
    // Injectable for tests; defaults to the running platform.
    platform?: string;
    params: string[];
    cwd?: string;
    // Injectable for tests; spawn-fallback home rescue target.
    home?: string;
    env: Record<string, string | undefined>;
    onCwdChange?: (cwd: string) => void;
    // Injectable flush clock/timer for tests: the 8ms coalesce
    // window and 16ms retries must not race wall-clock preemption.
    // scheduleFlush returns its cancel function.
    now?: () => number;
    scheduleFlush?: (fn: () => void, ms: number) => () => void;
    // Injectable pending-upgrade deadline for tests.
    pendingClientTimeoutMs?: number;
    // Push to the renderer.
    // Channels: "New cwd" | "New process" | "Fallback cwd".
    onPush: (channel: string, ...args: unknown[]) => void;
}

// Shared 1s tick for server terminals: one timer for all tabs
// instead of one interval per terminal (max 5).
const _terminalTickers = new Set<() => void>();
let _terminalTickTimer: ReturnType<typeof setInterval> | null = null;
function _registerTerminalTicker(fn: () => void): () => void {
    _terminalTickers.add(fn);
    if (!_terminalTickTimer) {
        _terminalTickTimer = setInterval(() => {
            for (const tick of [..._terminalTickers]) tick();
        }, 1000);
        if (_terminalTickTimer.unref) _terminalTickTimer.unref();
    }
    return () => {
        _terminalTickers.delete(fn);
        if (_terminalTickers.size === 0 && _terminalTickTimer) {
            clearInterval(_terminalTickTimer);
            _terminalTickTimer = null;
        }
    };
}

const EARLY_BUFFER_CAP = 256 * 1024;
// Pre-spawn queued input cap, aligned with the early-output cap:
// the queue only lives until first Resize/500ms, so a bigger
// backlog is a flood, not a paste worth keeping whole. Overflow
// drops the newest frame whole (never drop-oldest): losing the
// head of a bracketed paste would type its tail as keystrokes.
const QUEUED_INPUT_CAP = EARLY_BUFFER_CAP;
// Trim slack: copying the whole 256KiB early buffer on every
// pre-connect chunk made a flood quadratic; trim only once the
// buffer overshoots by this much, so copies amortize.
const EARLY_TRIM_SLACK = 64 * 1024;
// Backpressure hold cap + trim slack, same reasoning: slicing a
// 4MiB buffer on every chunk while the socket is stalled copies
// 4MiB per chunk (quadratic); trim back to the cap only once a
// slack of newer output has piled up, so copies amortize.
const OUT_BUFFER_CAP = 4 * 1024 * 1024;
const OUT_TRIM_SLACK = 1024 * 1024;
// Renderer ack flow control: socket bufferedAmount only bounds
// kernel/WS queues, not xterm's parse queue, so a fast shell could
// pile unbounded unparsed output in the renderer. The client acks
// each term.write() callback with this prefix + char count (same
// literal in TerminalClient.svelte); the server holds output in
// _outBuffer (existing cap/drop-oldest) once unacked output reaches
// the cap. A client that never acks (broken/disposed xterm) must
// not stall the terminal forever: after the timeout the unacked
// count resets and output resumes on bufferedAmount alone until
// the next ack window fills.
const TERMINAL_ACK_PREFIX = "\0edex-ack:";

// A frame is ack-shaped when it is exactly the prefix plus a
// canonical count; anything else is terminal input. Prefix-only
// matching consumed pasted text that happened to start with the
// prefix. An ack-shaped count larger than the chars sent and
// not yet acked (a genuine ack landing after the timeout reset
// zeroed the window, or a duplicate) returns 0: consumed with
// no credit, so it neither reopens the window nor falls
// through to write() and gets typed into the shell.
export function parseTerminalAck(text: string, unackedChars: number): number | null {
    if (!text.startsWith(TERMINAL_ACK_PREFIX)) return null;
    const count = text.slice(TERMINAL_ACK_PREFIX.length);
    if (!/^[1-9]\d*$/.test(count)) return null;
    const acked = Number(count);
    return Number.isSafeInteger(acked) && acked <= unackedChars ? acked : 0;
}
const UNACKED_CAP = 1024 * 1024;
const ACK_TIMEOUT_MS = 3000;

// Chunk-list text buffer: string += / tail-slice on a held
// 256KiB-4MiB buffer copies/flattens the whole backlog per chunk
// (quadratic under backpressure or pre-connect flood). Appends
// push, the one join happens at send, trims drop whole chunks
// plus at most one partial slice.
class TextChunks {
    private parts: string[] = [];
    length = 0;

    push(text: string): void {
        if (!text) return;
        this.parts.push(text);
        this.length += text.length;
    }

    prepend(text: string): void {
        if (!text) return;
        this.parts.unshift(text);
        this.length += text.length;
    }

    // Move other's chunks ahead of this one's (early -> out flush).
    prependChunks(other: TextChunks): void {
        if (!other.length) return;
        this.parts = other.parts.concat(this.parts);
        this.length += other.length;
        other.clear();
    }

    clear(): void {
        this.parts = [];
        this.length = 0;
    }

    take(): string {
        const text = this.parts.length === 1 ? (this.parts[0] as string) : this.parts.join("");
        this.clear();
        return text;
    }

    // Take at most `count` chars from the head, keeping the rest
    // buffered (ack-window slicing of a held backlog). A cut
    // landing inside a surrogate pair holds the high half back
    // for the next slice (trim's orphan rule, mirrored) instead
    // of sending both halves as replacement chars; a 1-char
    // window takes the whole pair, since holding it back would
    // send an empty frame and stall the window.
    takeHead(count: number): string {
        if (count >= this.length) return this.take();
        if (count > 0) {
            let offset = 0;
            for (let i = 0; i < this.parts.length; i++) {
                const part = this.parts[i] as string;
                if (offset + part.length >= count) {
                    const before = part.charCodeAt(count - offset - 1);
                    const after =
                        count - offset < part.length
                            ? part.charCodeAt(count - offset)
                            : (this.parts[i + 1]?.charCodeAt(0) ?? 0);
                    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
                        count = count === 1 ? 2 : count - 1;
                    }
                    break;
                }
                offset += part.length;
            }
            if (count >= this.length) return this.take();
        }
        // Index walk + one splice: shift() per chunk memmoved the
        // whole parts array each time (64B chunks x 1MiB measured
        // ~4.8x slower than this).
        let remaining = count;
        const taken: string[] = [];
        let index = 0;
        while (remaining > 0) {
            const part = this.parts[index] as string;
            if (part.length <= remaining) {
                taken.push(part);
                remaining -= part.length;
                this.length -= part.length;
                index++;
            } else {
                taken.push(part.slice(0, remaining));
                this.parts[index] = part.slice(remaining);
                this.length -= remaining;
                remaining = 0;
            }
        }
        if (index > 0) this.parts.splice(0, index);
        return taken.join("");
    }

    // Non-destructive join; tests assert buffer contents via String().
    toString(): string {
        return this.parts.length === 1 ? (this.parts[0] as string) : this.parts.join("");
    }

    // Drop-oldest to `cap`, only once past cap+slack so trims
    // amortize. Output buffers then drop through the first
    // newline so the flush starts at a line boundary instead of
    // mid-surrogate-pair/mid-ANSI-escape; with no newline (and
    // for queued input always), at least drop an orphaned low
    // surrogate left by the cut.
    trim(cap: number, slack: number, lineBoundary: boolean): void {
        if (this.length <= cap + slack) {
            // Queued input: an exactly-cap tail slice can still
            // start mid-surrogate-pair.
            const first = this.parts[0];
            if (!lineBoundary && first && /^[\uDC00-\uDFFF]/.test(first)) this.dropHead(1);
            return;
        }
        this.dropHead(this.length - cap);
        if (lineBoundary) {
            for (let i = 0; i < this.parts.length; i++) {
                const newline = (this.parts[i] as string).indexOf("\n");
                if (newline >= 0) {
                    this.dropHead(this.parts.slice(0, i).reduce((sum, part) => sum + part.length, 0) + newline + 1);
                    return;
                }
            }
        }
        const first = this.parts[0];
        if (first && /^[\uDC00-\uDFFF]/.test(first)) this.dropHead(1);
    }

    private dropHead(count: number): void {
        let index = 0;
        while (count > 0 && index < this.parts.length) {
            const part = this.parts[index] as string;
            if (part.length <= count) {
                count -= part.length;
                this.length -= part.length;
                index++;
            } else {
                this.parts[index] = part.slice(count);
                this.length -= count;
                count = 0;
            }
        }
        if (index > 0) this.parts.splice(0, index);
    }
}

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
const PROBE_TIMEOUT_MS = 5000;

export interface ProcStat {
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

export interface ProcIo {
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

// Login flag per shell: dash/sh/ash/mksh reject --login (exit 2) and take -l; bash/zsh/fish/ksh/
// yash/xonsh accept --login; tcsh/csh/PowerShell/cmd/elvish/unknown get none (non-login works,
// exiting on an unknown option does not). Basename match, .exe/leading "-" stripped.
const LONG_LOGIN_FLAG_SHELLS = new Set(["bash", "zsh", "fish", "ksh", "yash", "xonsh"]);
const SHORT_LOGIN_FLAG_SHELLS = new Set(["sh", "dash", "ash", "mksh"]);

// Spawn fallbacks with no shell/cwd supplied: win32 POSIX defaults are wrong ("bash" may not
// exist; Git-Bash $PWD "/c/Users/..." is rejected by ConPTY as cwd). Windows uses stock shell +
// home, POSIX-form supplied cwd likewise replaced. The stock shell is the first absolute
// candidate from lib/bootDefaults (System32 PowerShell / /bin/zsh / /usr/bin/bash), never a
// bare name: PATH may be empty or planted, and this is the fallback of last resort.
export function terminalFallbackShell(platform: string, env: Record<string, string | undefined> = process.env): string {
    return stockShellCandidates(platform, env)[0] as string;
}

export function terminalSpawnCwd(
    cwd: string | undefined,
    platform: string,
    pwd: string | undefined = process.env.PWD,
    home: string = homedir()
): string | undefined {
    if (platform === "win32") {
        if (!cwd) return home;
        if (/^[A-Za-z]:[\\/]/.test(cwd)) return cwd;
        // A real UNC share (\\server\share\...) is a directory
        // ConPTY can start in; device spellings (\\.\pipe\...,
        // \\?\C:\..., \\?\UNC\...) and a server-only \\server
        // are not, and handing one to ConPTY kills the spawn.
        // The server segment may not start with "." or "?",
        // which is what makes those spellings devices.
        if (/^\\\\[^\\.?][^\\]*\\[^\\]+/.test(cwd)) return cwd;
        return home;
    }
    return cwd || pwd;
}

// Spawn attempts for one terminal: the configured shell first,
// then — only if that spawn throws (bad shebang, wrong arch,
// .ps1/extensionless on win32, deleted cwd: resolution passed
// but exec fails) — each stock candidate in order, params
// dropped (they belong to the configured shell), and finally
// first-stock+home when the cwd itself is what died (dead UNC
// share). Candidates are absolute paths, so an empty/planted
// PATH cannot break or hijack the fallback; walking the list
// covers /usr/bin/bash absent but /bin/sh present. Deduped: a
// stock shell already in home gets exactly one attempt per
// candidate, so a genuinely broken environment still ends in
// terminal exit.
export function terminalSpawnAttempts(
    shell: string,
    params: string[],
    platform: string,
    cwd: string | undefined,
    home: string = homedir(),
    env: Record<string, string | undefined> = process.env
): { cmd: string[]; cwd: string | undefined }[] {
    const candidates = stockShellCandidates(platform, env);
    const shellFlag = loginFlagForShell(shell);
    const attempts: { cmd: string[]; cwd: string | undefined }[] = [
        { cmd: [shell, ...(params.length > 0 ? params : shellFlag ? [shellFlag] : [])], cwd },
    ];
    for (const stock of candidates) {
        if (shell === stock) continue;
        const stockFlag = loginFlagForShell(stock);
        attempts.push({ cmd: [stock, ...(stockFlag ? [stockFlag] : [])], cwd });
    }
    if (cwd && cwd !== home) {
        const stock = candidates[0] as string;
        const stockFlag = loginFlagForShell(stock);
        attempts.push({ cmd: [stock, ...(stockFlag ? [stockFlag] : [])], cwd: home });
    }
    return attempts;
}

export function loginFlagForShell(shell: string): "--login" | "-l" | null {
    const base = shellBasename(shell);
    if (LONG_LOGIN_FLAG_SHELLS.has(base)) return "--login";
    if (SHORT_LOGIN_FLAG_SHELLS.has(base)) return "-l";
    return null;
}

export class TerminalServer {
    port: number;
    token: string;
    whenListening: Promise<void>;
    _ttyExited = false;
    _cwd: string | undefined;
    _process: string | undefined;
    onclosed: (exitCode: number, signal?: number) => void = () => {};
    onopened: (pid: number) => void = () => {};
    onresized: (cols: unknown, rows: unknown) => void = () => {};
    ondisconnected: (code: number, reason: unknown) => void = () => {};

    private _proc: BunSubprocess | null = null;
    // Spawn on first Resize (or shortly after ws open): spawning at 80x24 printed the prompt, then
    // fit resize SIGWINCHed bash into printing it again. Deferred spawn prints once, at size.
    private _spawnEnv: Record<string, string> = {};
    private _spawnCwd: string | undefined;
    private _spawnTimer: ReturnType<typeof setTimeout> | null = null;
    private _queuedInput = new TextChunks();
    private _server: BunServer | null = null;
    private _client: BunSocket | null = null;
    // Set synchronously in fetch before upgrade: _client is only
    // assigned in websocket.open, so without this two concurrent
    // authorized upgrades could both pass the single-client
    // check. The value is the identity token handed to
    // server.upgrade as ws.data, so close-before-open clears
    // exactly this pending client (a boolean wedged forever when
    // the socket died between upgrade and open, refusing every
    // later client as busy), and a late open after the deadline
    // below is recognized as stale and closed instead of
    // becoming the client.
    private _pendingClient: object | null = null;
    private _pendingTimer: ReturnType<typeof setTimeout> | null = null;
    // Output produced before the renderer connects (login banner,
    // fast-exiting shell): ring-buffered and flushed on open
    // instead of dropped. Capped; oldest bytes go first.
    private _earlyBuffer = new TextChunks();
    // Coalescing, leading-edge: a chunk arriving >=8ms after the
    // last flush goes out immediately (interactive echo must not
    // pay a fixed 8ms), bursts inside the window batch into one
    // frame, 64KiB flushes at once. Backpressured socket: buffer
    // held (capped, drop-oldest).
    private _outBuffer = new TextChunks();
    // Chars in _earlyBuffer that arrived via rescue (a failed send
    // of an already-accepted chunk, up to the 1MiB ack window).
    // They were held under the out-buffer cap, so the early cap
    // must not mass-trim them; _emitText's pre-connect trim adds
    // this allowance. Reset when the early buffer merges into out.
    private _rescuedChars = 0;
    // One scheduled retry per rescued chunk episode: a send that
    // keeps failing must not re-arm the 16ms retry forever.
    private _rescueRetryArmed = false;
    // Chars sent but not yet acked by the renderer's term.write
    // callback, and when the current ack window last progressed.
    private _unackedChars = 0;
    private _lastAckAt = 0;
    // Cancel function of the pending flush timer, if any.
    private _flushTimer: (() => void) | null = null;
    private readonly _now: () => number;
    private readonly _scheduleFlush: (fn: () => void, ms: number) => () => void;
    private _lastFlushAt = 0;
    private _decoder = new TextDecoder();
    private _tornDown = false;
    private _rendererReady = false;
    private _disableCWDtracking = false;
    private _nextTickUpdateTtyCWD = false;
    private _nextTickUpdateProcess = false;
    private _lastCwdProbe = 0;
    private _lastProcessProbe = 0;
    private _cwdProbeInFlight = false;
    private _processProbeInFlight = false;
    // Consecutive probe failures, for the backoff in _tick.
    private _cwdProbeFailures = 0;
    private _processProbeFailures = 0;
    private _processProbeWanted = true;
    private _unregisterTick: () => void;
    private _opts: TerminalServerOptions;
    private readonly _platform: string;

    constructor(opts: TerminalServerOptions) {
        this._opts = opts;
        this._now = opts.now ?? Date.now;
        this._scheduleFlush =
            opts.scheduleFlush ??
            ((fn, ms) => {
                const timer = setTimeout(fn, ms);
                timer.unref?.();
                return () => clearTimeout(timer);
            });
        this._platform = opts.platform ?? process.platform;
        // cwd/process probes exist only on Linux (/proc, ps) and macOS (lsof, ps). Elsewhere disable
        // tracking from the start instead of probing/failing/logging per tick; renderer gets the same
        // detached "Fallback cwd" behaviour the failure path produced.
        if (this._platform !== "linux" && this._platform !== "darwin") {
            this._disableCWDtracking = true;
            this._processProbeWanted = false;
        }
        // port 0 = ephemeral (tests); the bound port replaces it
        // after Bun.serve below. Undefined keeps the 3000 default.
        this.port = opts.port ?? 3000;
        this.token = generateTerminalToken();

        const rawEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(opts.env || process.env)) {
            if (typeof v === "string") rawEnv[k] = v;
        }
        const env = sanitizeTerminalEnv(rawEnv);
        env.TERM = env.TERM || "xterm-256color";
        this._spawnEnv = env;
        this._spawnCwd = terminalSpawnCwd(opts.cwd, this._platform, process.env.PWD, opts.home ?? homedir());

        this._unregisterTick = _registerTerminalTicker(() => this._tick());

        // Loopback bind + per-launch token: this socket is a shell, unreachable from LAN/other local
        // processes/pages. Bun.serve bind-conflict throw becomes whenListening rejection for port retry.
        let resolveListening!: () => void;
        let rejectListening!: (err: Error) => void;
        this.whenListening = new Promise<void>((resolve, reject) => {
            resolveListening = resolve;
            rejectListening = reject;
        });
        try {
            this._server = Bun.serve({
                hostname: "127.0.0.1",
                port: this.port,
                fetch: (req, server) => {
                    if (this._client || this._pendingClient) {
                        return new Response("terminal busy", { status: 403 });
                    }
                    const authorized = isAuthorizedTerminalClient(
                        {
                            remoteAddress: server.requestIP(req)?.address,
                            protocols: req.headers.get("sec-websocket-protocol"),
                        },
                        this.token
                    );
                    if (!authorized) return new Response("unauthorized", { status: 403 });
                    const pending: object = {};
                    this._pendingClient = pending;
                    // Deadline: an upgrade whose open never lands
                    // (client vanished mid-handshake, no close
                    // either) must not wedge the terminal busy.
                    // Expiry rotates the token like a disconnect;
                    // the stale socket, if it ever opens, fails
                    // the identity check in open and is closed.
                    this._pendingTimer = setTimeout(() => {
                        this._pendingTimer = null;
                        if (this._pendingClient === pending) {
                            this._pendingClient = null;
                            this.token = generateTerminalToken();
                        }
                    }, opts.pendingClientTimeoutMs ?? 10000);
                    this._pendingTimer.unref?.();
                    if (
                        server.upgrade(req, {
                            headers: { "Sec-WebSocket-Protocol": "edex-terminal" },
                            data: pending,
                        })
                    ) {
                        return undefined;
                    }
                    this._clearPending(pending);
                    return new Response("upgrade failed", { status: 400 });
                },
                websocket: {
                    maxPayloadLength: 1024 * 1024,
                    open: (ws) => {
                        if (!this._pendingClient || ws.data !== this._pendingClient) {
                            // Stale socket: its pending slot expired
                            // or was superseded. Never becomes the
                            // client; the live slot stays untouched.
                            try {
                                ws.close();
                            } catch {
                                // Already closed.
                            }
                            return;
                        }
                        this._clearPending(this._pendingClient);
                        this._client = ws;
                        this._rescueRetryArmed = false;
                        this._unackedChars = 0;
                        // Flush held output too, not just early: backpressure-held
                        // bytes survive a disconnect in _outBuffer, and waiting for
                        // the next output would strand them on an idle shell.
                        if (this._earlyBuffer.length || this._outBuffer.length) this._flushOutput();
                        if (this._proc) this.onopened(this.pid);
                        else if (!this._spawnTimer && !this._ttyExited) {
                            this._spawnTimer = setTimeout(() => this._spawnShell(), 500);
                            this._spawnTimer.unref?.();
                        }
                    },
                    message: (ws, msg) => {
                        if (ws !== this._client) return;
                        const text = normalizeWsMessage(msg);
                        const acked = parseTerminalAck(text, this._unackedChars);
                        if (acked !== null) {
                            // 0 = ack-shaped excess: drop it without
                            // credit or a _lastAckAt refresh a stream
                            // of excess acks could stall output with.
                            if (acked > 0) this._onAck(acked);
                            return;
                        }
                        // Socket is token-authenticated and loopback-only.
                        // codeql[js/code-injection]
                        this.write(text);
                    },
                    close: (ws, code, reason) => {
                        if (ws !== this._client) {
                            // Close before open: release exactly
                            // this socket's pending slot so the
                            // next client is not refused as busy.
                            if (this._pendingClient && ws.data === this._pendingClient) {
                                this._clearPending(this._pendingClient);
                                this.token = generateTerminalToken();
                            }
                            return;
                        }
                        this._client = null;
                        this._unackedChars = 0;
                        // Rotate the token: a reconnect must fetch
                        // a fresh connection through the bridge.
                        this.token = generateTerminalToken();
                        this.ondisconnected(code, reason);
                    },
                },
            });
            if (this._server.port !== undefined) this.port = this._server.port;
            resolveListening();
        } catch (err) {
            safeLog.error(`Terminal websocket error on port ${this.port}:`, (err as Error).message);
            rejectListening(err as Error);
        }
    }

    get pid(): number {
        return this._proc?.pid ?? 0;
    }

    private _clearPending(pending: object): void {
        if (this._pendingClient === pending) this._pendingClient = null;
        if (this._pendingTimer) clearTimeout(this._pendingTimer);
        this._pendingTimer = null;
    }

    private _spawnShell(cols = 80, rows = 24): void {
        // _ttyExited: a failed spawn (or an exited shell) must
        // not re-spawn on every later Resize, re-firing onclosed
        // each time.
        if (this._proc || this._tornDown || this._ttyExited) return;
        if (this._spawnTimer) clearTimeout(this._spawnTimer);
        this._spawnTimer = null;
        const opts = this._opts;
        const shell = opts.shell || terminalFallbackShell(this._platform);
        // Shell kind decides the login flag, not platform: a POSIX shell on win32 (Git-Bash/MSYS)
        // still takes its login flag; PowerShell/cmd map to null in loginFlagForShell everywhere.
        // A spawn throw (bad shebang/arch, deleted/dead-share cwd) falls back per
        // terminalSpawnAttempts instead of ending the terminal; only when every attempt
        // throws is it a terminal exit (extra tabs tear down, main goes through
        // onMainTerminalExit). Bun.spawn throws from a timer/Resize handler, and uncaught
        // it killed the app, so no attempt may escape this loop.
        let proc: BunSubprocess | null = null;
        let lastErr: unknown = null;
        for (const attempt of terminalSpawnAttempts(
            shell,
            opts.params,
            this._platform,
            this._spawnCwd,
            opts.home ?? homedir()
        )) {
            try {
                proc = Bun.spawn(attempt.cmd, {
                    ...(attempt.cwd ? { cwd: attempt.cwd } : {}),
                    env: this._spawnEnv,
                    terminal: {
                        cols,
                        rows,
                        name: this._spawnEnv.TERM as string,
                        data: (_terminal, data) => this._onData(data),
                    },
                });
                if (attempt.cmd[0] !== shell || attempt.cwd !== this._spawnCwd) {
                    safeLog.error(
                        `Terminal spawn fell back to ${attempt.cmd[0]} in ${attempt.cwd ?? "(inherited cwd)"} on port ${this.port}`
                    );
                }
                break;
            } catch (err) {
                lastErr = err;
                safeLog.error(
                    `Terminal spawn failed (${attempt.cmd[0]}) on port ${this.port}:`,
                    (err as Error).message
                );
            }
        }
        if (!proc) {
            safeLog.error(`Terminal spawn failed on port ${this.port}:`, (lastErr as Error)?.message);
            this._ttyExited = true;
            this.onclosed(1);
            return;
        }
        this._proc = proc;
        proc.exited.then((exitCode) => {
            this._ttyExited = true;
            const tail = this._decoder.decode();
            if (tail) {
                this._emitText(tail);
                this._flushOutput();
            }
            const signal = proc.signalCode
                ? constants.signals[proc.signalCode as keyof typeof constants.signals]
                : undefined;
            this.onclosed(exitCode, signal);
        });
        if (this._queuedInput.length) {
            this.write(this._queuedInput.take());
        }
        if (this._client) this.onopened(proc.pid);
    }

    get tty(): { pid: number; _cwd: string | undefined; _process: string | undefined } {
        return { pid: this.pid, _cwd: this._cwd, _process: this._process };
    }

    write(data: string): void {
        if (this._ttyExited || this._tornDown) return;
        if (!this._proc) {
            // Bounded, drop-newest: ws frames are 1MiB and spawn
            // waits for Resize, so an uncapped queue is an OOM
            // from repeated frames. A frame that would overflow
            // is discarded whole instead of trimming the head:
            // the head may be a bracketed-paste start marker, and
            // its tail must not execute as keystrokes. Earlier
            // queued input is untouched.
            if (this._queuedInput.length + data.length > QUEUED_INPUT_CAP) return;
            this._queuedInput.push(data);
            return;
        }
        try {
            this._proc.terminal.write(data);
        } catch {
            // PTY already closed.
        }
    }

    resize(cols: number, rows: number): void {
        if (!this._proc) {
            const valid = Number.isFinite(cols) && Number.isFinite(rows) && cols > 0 && rows > 0;
            this._spawnShell(valid ? cols : 80, valid ? rows : 24);
            return;
        }
        try {
            this._proc.terminal.resize(cols, rows);
        } catch {
            //Keep going, it'll work anyways.
        }
    }

    kill(): void {
        if (!this._proc) {
            // Killed before first Resize spawned the shell:
            // report closure so tab teardown still runs.
            if (this._spawnTimer) clearTimeout(this._spawnTimer);
            this._spawnTimer = null;
            if (!this._ttyExited) {
                this._ttyExited = true;
                this.onclosed(0, constants.signals.SIGHUP);
            }
            return;
        }
        try {
            if (this._platform === "win32") {
                // No SIGHUP on Windows: terminate the process and
                // close the ConPTY terminal so the shell and its
                // children actually go away.
                this._proc.kill();
                try {
                    this._proc.terminal.close();
                } catch {
                    // Already closed/exited.
                }
            } else {
                this._proc.kill("SIGHUP");
            }
        } catch {
            // Already closed/exited.
        }
    }

    handleRendererMessage(args: unknown[]): void {
        switch (args[0]) {
            case "Renderer startup":
                this._rendererReady = true;
                if (!this._disableCWDtracking && this._cwd) {
                    this._opts.onPush("New cwd", this._cwd);
                }
                if (this._disableCWDtracking) {
                    this._opts.onPush("Fallback cwd", terminalSpawnCwd(this._opts.cwd, this._platform));
                }
                break;
            case "Resize":
                this.resize(Number(args[1]), Number(args[2]));
                this.onresized(args[1], args[2]);
                break;
            default:
                return;
        }
    }

    close(): void {
        if (this._tornDown) return;
        this._tornDown = true;
        this._unregisterTick();
        this._clearFlushTimer();
        this._outBuffer.clear();
        this._earlyBuffer.clear();
        this._queuedInput.clear();
        if (this._pendingTimer) clearTimeout(this._pendingTimer);
        this._pendingTimer = null;
        this._pendingClient = null;
        if (this._client) {
            try {
                this._client.close();
            } catch {
                // Already closed/exited.
            }
            this._client = null;
        }
        if (this._server) {
            this._server.stop(true);
            this._server = null;
        }
        if (this._spawnTimer) clearTimeout(this._spawnTimer);
        this._spawnTimer = null;
        this.kill();
        try {
            this._proc?.terminal.close();
        } catch {
            // Already closed/exited.
        }
    }

    private _onData(data: Uint8Array): void {
        // Tick flags regardless of client presence: cwd/process
        // tracking must start even if output preceded the connect.
        this._nextTickUpdateTtyCWD = true;
        this._nextTickUpdateProcess = true;
        // Streaming decode: a multibyte char split across PTY
        // reads must not reach xterm as replacement chars.
        const text = this._decoder.decode(data, { stream: true });
        if (!text) return;
        this._emitText(text);
    }

    private _emitText(text: string): void {
        if (!this._client) {
            this._earlyBuffer.push(text);
            // Rescued bytes keep their out-cap allowance (see
            // _rescuedChars): only fresh pre-connect output is
            // bounded by the early cap alone.
            this._earlyBuffer.trim(EARLY_BUFFER_CAP + this._rescuedChars, EARLY_TRIM_SLACK, true);
            return;
        }
        this._outBuffer.push(text);
        // New output is a new rescue episode: its flush may arm
        // one retry again (bounded by arrivals, never a loop).
        this._rescueRetryArmed = false;
        if (this._outBuffer.length >= 64 * 1024) {
            this._flushOutput();
        } else if (!this._flushTimer) {
            const waitMs = 8 - (this._now() - this._lastFlushAt);
            if (waitMs <= 0) {
                this._flushOutput();
            } else {
                this._armFlushTimer(waitMs);
            }
        }
    }

    private _armFlushTimer(ms: number): void {
        this._flushTimer = this._scheduleFlush(() => {
            this._flushTimer = null;
            this._flushOutput();
        }, ms);
    }

    private _clearFlushTimer(): void {
        if (this._flushTimer) this._flushTimer();
        this._flushTimer = null;
    }

    private _onAck(ackedChars: number): void {
        this._unackedChars = Math.max(0, this._unackedChars - ackedChars);
        this._lastAckAt = this._now();
        if (this._unackedChars < UNACKED_CAP && (this._outBuffer.length || this._earlyBuffer.length)) {
            this._flushOutput();
        }
    }

    private _flushOutput(): void {
        this._clearFlushTimer();
        const client = this._client;
        if (!client) return;
        // A chunk rescued into _earlyBuffer by a failed send rides this flush ahead of newer output,
        // not waiting for a reconnect that may never come. Retries only at flush opportunities, so a
        // dead socket cannot busy-loop.
        this._outBuffer.prependChunks(this._earlyBuffer);
        this._rescuedChars = 0;
        if (!this._outBuffer.length) return;
        // Every attempt (sent, held, rescued) opens the next
        // coalesce window, so a failing socket retries at most
        // once per window from _emitText, never per chunk.
        this._lastFlushAt = this._now();
        // Backpressure: hold (bounded) instead of piling frames into the socket; Bun.Terminal has no
        // pause, so past the cap oldest output drops — scrollback would discard it, unbounded OOMs.
        if ((client.bufferedAmount ?? 0) > 1024 * 1024) {
            this._outBuffer.trim(OUT_BUFFER_CAP, OUT_TRIM_SLACK, true);
            this._armFlushTimer(16);
            return;
        }
        if (this._unackedChars >= UNACKED_CAP) {
            if (this._now() - this._lastAckAt < ACK_TIMEOUT_MS) {
                this._outBuffer.trim(OUT_BUFFER_CAP, OUT_TRIM_SLACK, true);
                this._armFlushTimer(16);
                return;
            }
            // Ack timeout fallback: assume the ack path is broken
            // and resume rather than stall output forever.
            this._unackedChars = 0;
        }
        const chunk = this._outBuffer.takeHead(UNACKED_CAP - this._unackedChars);
        let sent: number;
        try {
            sent = client.send(chunk);
        } catch {
            // Websocket closed; keep the bytes for the next client
            // via the early buffer rather than losing them.
            this._rescueChunk(chunk);
            return;
        }
        if (sent === 0) {
            // Dropped (socket closing): same rescue as a throw,
            // instead of silently eating output mid-stream.
            this._rescueChunk(chunk);
            return;
        }
        // Delivered or queued (-1): counts against the ack window
        // until the renderer's write callback acks it.
        if (this._unackedChars === 0) this._lastAckAt = this._now();
        this._unackedChars += chunk.length;
        if (sent === -1 && !this._flushTimer) {
            // Queued under backpressure: retry the next flush
            // shortly rather than piling on more frames now.
            this._armFlushTimer(16);
        } else if (sent > 0) {
            this._rescueRetryArmed = false;
        }
        // Sliced backlog remains: arm a retry so the ack-timeout
        // fallback (and any missed ack) is re-checked even if no
        // new output arrives; acks flush sooner via _onAck.
        if (this._outBuffer.length && !this._flushTimer) this._armFlushTimer(16);
    }

    // Rescue a failed send into the early buffer and arm exactly
    // one 16ms retry: without it the chunk sat until the next
    // output (or a reconnect that may never come); re-arming on
    // every failure would spin against a dead socket.
    private _rescueChunk(chunk: string): void {
        this._earlyBuffer.prepend(chunk);
        // The chunk was already accepted under the out-buffer cap
        // (it can be a full 1MiB ack window): trimming it to the
        // 256KiB early cap silently ate most of it. Retain under
        // the out cap instead — the explicit bound is
        // OUT_BUFFER_CAP + slack, same as a held out buffer.
        this._rescuedChars = Math.min(this._earlyBuffer.length, OUT_BUFFER_CAP);
        this._earlyBuffer.trim(OUT_BUFFER_CAP, OUT_TRIM_SLACK, true);
        this._rescuedChars = Math.min(this._rescuedChars, this._earlyBuffer.length);
        if (this._rescueRetryArmed || this._flushTimer || this._tornDown) return;
        this._rescueRetryArmed = true;
        this._armFlushTimer(16);
    }

    private _tick(): void {
        // cwd/process probes spawn lsof/ps; run each at most every 2s, only after terminal data,
        // and never overlapping (the 2s gate is start-based, so the in-flight flags are what stop
        // a slow probe stacking a second lsof/ps). Results landing after close() are dropped:
        // onCwdChange grants FS roots and onPush targets a dead tab. Consecutive failures back
        // off exponentially (2s -> 60s cap) instead of respawning a failing lsof/ps every 2s
        // forever; success resets. The success-path interval is unchanged (freshness).
        const probeIntervalMs = (failures: number): number => Math.min(60000, 2000 * 2 ** failures);
        if (
            this._nextTickUpdateTtyCWD &&
            this._disableCWDtracking === false &&
            !this._cwdProbeInFlight &&
            Date.now() - this._lastCwdProbe >= probeIntervalMs(this._cwdProbeFailures)
        ) {
            this._nextTickUpdateTtyCWD = false;
            this._lastCwdProbe = Date.now();
            this._cwdProbeInFlight = true;
            this._getTtyCWD()
                .then((cwd) => {
                    if (this._tornDown) return;
                    this._cwdProbeFailures = 0;
                    if (this._cwd === cwd) return;
                    this._cwd = cwd;
                    this._processProbeWanted = true;
                    if (typeof this._opts.onCwdChange === "function") this._opts.onCwdChange(cwd);
                    if (this._rendererReady) this._opts.onPush("New cwd", cwd);
                })
                .catch((e) => {
                    if (this._tornDown) return;
                    safeLog.warn(
                        "Error while tracking TTY working directory:",
                        e instanceof Error ? e.message : String(e)
                    );
                    // Transient failures (pid race, hung lsof)
                    // retry on the backoff above; only a long
                    // unbroken run disables tracking for good, as
                    // a single failure used to.
                    this._cwdProbeFailures++;
                    if (this._cwdProbeFailures >= 8) this._disableCWDtracking = true;
                    // Re-arm: the flag was consumed at probe start,
                    // and no new output may arrive to set it again.
                    this._nextTickUpdateTtyCWD = true;
                    if (this._rendererReady) {
                        this._opts.onPush("Fallback cwd", terminalSpawnCwd(this._opts.cwd, this._platform));
                    }
                })
                .finally(() => {
                    this._cwdProbeInFlight = false;
                });
        }

        if (
            (this._platform === "linux" || this._platform === "darwin") &&
            this._rendererReady &&
            this._nextTickUpdateProcess &&
            !this._processProbeInFlight &&
            (this._processProbeWanted || Date.now() - this._lastProcessProbe >= 10000) &&
            Date.now() - this._lastProcessProbe >= probeIntervalMs(this._processProbeFailures)
        ) {
            this._nextTickUpdateProcess = false;
            this._processProbeWanted = false;
            this._lastProcessProbe = Date.now();
            this._processProbeInFlight = true;
            this._getTtyProcess()
                .then((proc) => {
                    if (this._tornDown) return;
                    this._processProbeFailures = 0;
                    if (this._process === proc) return;
                    this._process = proc;
                    if (this._rendererReady) this._opts.onPush("New process", proc);
                })
                .catch((e) => {
                    if (this._tornDown) return;
                    safeLog.warn("Error while retrieving TTY subprocess:", e instanceof Error ? e.message : String(e));
                    this._processProbeFailures++;
                    this._nextTickUpdateProcess = true;
                    if (this._rendererReady) this._opts.onPush("New process", "");
                })
                .finally(() => {
                    this._processProbeInFlight = false;
                });
        }
    }

    private _getTtyCWD(): Promise<string> {
        return new Promise((resolve, reject) => {
            switch (this._platform) {
                case "linux":
                    readlink(`/proc/${this.pid}/cwd`, (e: Error | null, cwd: string) => {
                        if (e !== null) reject(e);
                        else resolve(cwd);
                    });
                    break;
                case "darwin":
                    // execFile with an argv array: pid is a number
                    // from Bun.spawn, no shell parses this.
                    execFile(
                        lsofPath(),
                        ["-a", "-d", "cwd", "-p", String(this.pid), "-Fn"],
                        { timeout: PROBE_TIMEOUT_MS },
                        (e: Error | null, stdout: string) => {
                            if (e !== null) {
                                reject(e);
                            } else {
                                const line = stdout
                                    .split("\n")
                                    .filter((l: string) => l.startsWith("n"))
                                    .pop();
                                // Strip only the n prefix and a CR
                                // line ending: a directory name may
                                // legitimately start/end with spaces,
                                // and trim() silently pointed the cwd
                                // grant at a different directory.
                                if (line) resolve(line.slice(1).replace(/\r$/, ""));
                                else reject(new Error("lsof returned no cwd"));
                            }
                        }
                    );
                    break;
                default:
                    reject(new Error("Unsupported OS"));
            }
        });
    }

    private _getTtyProcess(): Promise<string> {
        return new Promise((resolve, reject) => {
            switch (this._platform) {
                case "linux":
                    // /proc foreground pgrp, no ps spawn per probe
                    // (see foregroundProcessName).
                    foregroundProcessName(this.pid).then(resolve, reject);
                    break;
                case "darwin": {
                    // BSD/macOS ps -g as process-group selection is
                    // unverified on real macOS here, so an error or
                    // empty result falls back to -p (the shell
                    // itself) rather than blanking the process
                    // display. Only a fallback failure rejects.
                    const run = (args: string[], fallback: boolean): void => {
                        execFile(psPath(), args, { timeout: PROBE_TIMEOUT_MS }, (e: Error | null, stdout: string) => {
                            // stat=,comm= rows: the stat column's +
                            // marks the foreground process group.
                            // Prefer the last foreground row over the
                            // last row overall, which is as often a
                            // background job. comm may contain
                            // spaces, so only the first token is stat.
                            const rows =
                                e === null
                                    ? stdout
                                          .split("\n")
                                          .map((l: string) => l.trim())
                                          .filter(Boolean)
                                          .map((l: string) => {
                                              const splitAt = l.search(/\s/);
                                              return splitAt === -1
                                                  ? { stat: "", comm: l }
                                                  : { stat: l.slice(0, splitAt), comm: l.slice(splitAt).trim() };
                                          })
                                          .filter((row) => row.comm)
                                    : [];
                            const foreground = rows.filter((row) => row.stat.includes("+"));
                            const picked = foreground[foreground.length - 1] ?? rows[rows.length - 1];
                            if (picked) {
                                resolve(picked.comm);
                            } else if (!fallback && !this._tornDown) {
                                run(["-o", "stat=,comm=", "-p", String(this.pid)], true);
                            } else if (e !== null) {
                                reject(e);
                            } else {
                                resolve("");
                            }
                        });
                    };
                    run(["-o", "stat=,comm=", "-g", String(this.pid)], false);
                    break;
                }
                default:
                    reject(new Error("Unsupported OS"));
            }
        });
    }
}
