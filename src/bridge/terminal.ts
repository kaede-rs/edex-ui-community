import Color from "color";
import { computeTerminalColors } from "../lib/terminalColors.js";
import { reserveExtraTerminalSlot, releaseExtraTerminalSlot } from "../lib/terminalSlots.js";
import type { ExtraTerminals } from "../lib/terminalSlots.js";
import { isPortFree, isBindConflict } from "../lib/portProbe.js";
import { formatTerminalDimension } from "../lib/terminalSize.js";
import { registerInvoke, registerSend } from "../main/rpcRegistry.js";
import type { BootContext } from "../main/bootContext.js";

export interface TerminalLike {
    port: number;
    token: string;
    whenListening: Promise<void>;
    _ttyExited: boolean;
    // Always present on TerminalServer, undefined until the cwd
    // probe first lands (exactOptionalPropertyTypes: an optional
    // _cwd?: string would reject the real class).
    _cwd: string | undefined;
    _process: string | undefined;
    close(): void;
    /** renderer -> terminal commands ("Renderer startup" | "Resize") */
    handleRendererMessage(args: unknown[]): void;
    onclosed: (code: number, signal?: number) => void;
    onopened: (pid: number) => void;
    onresized: (cols: unknown, rows: unknown) => void;
    ondisconnected: (code: number, reason: unknown) => void;
}

export interface TerminalSpawnOptions {
    shell: string;
    params: string[];
    cwd: string;
    env: Record<string, string | undefined>;
    port: number;
    onCwdChange: (cwd: string) => void;
    onPush: (channel: string, ...args: unknown[]) => void;
}

export interface TerminalSpawnDeps {
    Terminal: new (options: TerminalSpawnOptions) => TerminalLike;
    settings: { shell: string; shellArgs: string[]; cwd: string };
    cleanEnv: Record<string, string | undefined>;
    extraTtys: ExtraTerminals;
    // Null until the main terminal binds (and after shutdown):
    // spawn falls back to the configured cwd then.
    getMainTty: () => TerminalLike | null;
    // How long a spawned extra terminal may sit without a client
    // connecting before it is reaped and its slot freed (renderer
    // mount failure / crash after spawn). Test seam; production
    // default is generous — mount+connect normally takes <1s.
    connectTimeoutMs?: number;
}

export const terminalRegistry = new Map<number, TerminalLike>();

// Resize cols/rows are zero-padded numeric strings. The old 3-digit check dropped every resize
// past 999 cols/rows (wide window, small font), leaving the PTY stale. Accept 1-4 digits, clamp
// to a sane PTY range; null for malformed input.
export function parseTerminalResize(cols: unknown, rows: unknown): [string, string] | null {
    if (typeof cols !== "string" || !/^\d{1,4}$/.test(cols)) return null;
    if (typeof rows !== "string" || !/^\d{1,4}$/.test(rows)) return null;
    return [formatTerminalDimension(Number(cols)), formatTerminalDimension(Number(rows))];
}

export function registerTerminalBridge(ctx: BootContext): void {
    const { reject, log } = ctx;
    registerInvoke("terminal", "computeColors", (colorFilter, themeColor) =>
        computeTerminalColors(Color, colorFilter, themeColor)
    );
    // Per-launch terminal socket token, delivered only through
    // this bridge; unknown ports are rejected.
    registerInvoke("terminal", "getConnection", (port) => {
        if (!Number.isInteger(port)) reject("terminal port must be an integer");
        const term = terminalRegistry.get(port as number);
        if (!term) reject(`no terminal on port ${port}`);
        return { port: port as number, token: term!.token };
    });
    registerSend("terminal", "send", (port, ...args) => {
        if (!Number.isInteger(port)) {
            log.warn(`Bridge validation: terminal.send port must be an integer, got ${String(port)}`);
            return;
        }
        if (args[0] !== "Renderer startup" && args[0] !== "Resize") {
            log.warn(`Bridge validation: unknown terminal command: ${String(args[0])}`);
            return;
        }
        let forwarded = args;
        if (args[0] === "Resize") {
            const size = parseTerminalResize(args[1], args[2]);
            if (!size) {
                log.warn("Bridge validation: Resize cols/rows must be 1-4 digit numeric strings");
                return;
            }
            forwarded = ["Resize", size[0], size[1]];
        }
        const term = terminalRegistry.get(port as number);
        if (!term) {
            log.warn(`Bridge validation: no terminal on port ${port}`);
            return;
        }
        term.handleRendererMessage(forwarded);
    });
}

// Extra-terminal spawn for tabs. Registered from initApp once the
// main terminal, settings and shell env exist; deps carry that
// per-launch state.
export function registerTerminalSpawn(ctx: BootContext, deps: TerminalSpawnDeps): void {
    const { log, fsCaps } = ctx;
    const { Terminal, settings, cleanEnv, extraTtys, getMainTty } = deps;
    registerInvoke("terminal", "spawn", async () => {
        // Reserve a slot, probe its port, spawn. Any failure gives
        // the slot back: a leaked {} placeholder per failure would
        // kill tab creation after four.
        const triedBusy = new Set<number>();
        for (;;) {
            const port = reserveExtraTerminalSlot(extraTtys, triedBusy);
            if (port === null) {
                log.error("TTY spawn denied (Reason: exceeded max TTYs number)");
                return { ok: false, error: "max number of ttys reached" };
            }
            if (!(await isPortFree(port))) {
                releaseExtraTerminalSlot(extraTtys, port);
                triedBusy.add(port);
                log.warn(`Extra TTY port ${port} is in use; trying the next slot.`);
                continue;
            }
            log.pending(`Creating new TTY process on port ${port}`);
            let term: TerminalLike;
            try {
                term = new Terminal({
                    shell: settings.shell,
                    params: settings.shellArgs,
                    cwd: getMainTty()?._cwd || settings.cwd,
                    env: cleanEnv,
                    port,
                    onCwdChange: (cwd) => fsCaps.grantRoot(cwd),
                    // Server pushes bare channel names ("New cwd"
                    // etc.); the renderer subscribes per-port.
                    onPush: (channel, ...args) => ctx.pushToRenderer(`terminal_channel-${port}`, channel, ...args),
                });
            } catch (err) {
                releaseExtraTerminalSlot(extraTtys, port);
                log.error(`TTY spawn failed on port ${port}: ${(err as Error).message}`);
                return { ok: false, error: `terminal spawn failed: ${(err as Error).message}` };
            }
            // Wire lifecycle callbacks BEFORE awaiting bind: a shell exiting in the whenListening gap fired
            // the default no-op onclosed, leaking a dead terminal + slot. `dead` distinguishes teardown.
            let dead = false;
            let opened = false;
            let connectTimer: ReturnType<typeof setTimeout> | null = null;
            const teardown = (): void => {
                if (dead) return;
                dead = true;
                if (connectTimer) clearTimeout(connectTimer);
                connectTimer = null;
                term.ondisconnected = () => {};
                term.onclosed = () => {};
                term.close();
                terminalRegistry.delete(term.port);
                extraTtys[term.port] = null;
            };
            term.onclosed = (code, signal) => {
                const wasDead = dead;
                teardown();
                if (!wasDead) log.complete(`TTY exited at ${port}`, code, signal);
            };
            term.onopened = (pid) => {
                // Client connected: the mount succeeded, so the
                // unconnected-reap below must not fire.
                opened = true;
                if (connectTimer) clearTimeout(connectTimer);
                connectTimer = null;
                log.success(`TTY ${port} connected to frontend (process PID ${pid})`);
            };
            term.onresized = () => {};
            term.ondisconnected = () => teardown();
            // Confirm the bind before telling the renderer the port: the probe is a TOCTOU window, and a
            // port taken in between handed the tab a dead socket. On conflict, try the next slot.
            try {
                await term.whenListening;
            } catch (err) {
                teardown();
                if (isBindConflict(err)) {
                    triedBusy.add(port);
                    log.warn(`Extra TTY port ${port} was taken before bind; trying the next slot.`);
                    continue;
                }
                log.error(`TTY spawn failed on port ${port}: ${(err as Error).message}`);
                return { ok: false, error: `terminal spawn failed: ${(err as Error).message}` };
            }
            if (dead || term._ttyExited) {
                teardown();
                log.error(`TTY spawn failed on port ${port}: shell exited during startup`);
                return { ok: false, error: "terminal spawn failed: shell exited during startup" };
            }
            terminalRegistry.set(term.port, term);
            log.success(`New terminal back-end initialized at ${port}`);
            extraTtys[port] = term;
            // Mount failure / renderer crash after spawn: a spawned
            // extra terminal no client ever connects to is reaped
            // and its slot freed, instead of leaking one of four
            // until the shell exits on its own.
            if (!opened) {
                connectTimer = setTimeout(() => {
                    connectTimer = null;
                    if (dead || opened) return;
                    log.warn(`Extra TTY port ${port} never connected; releasing its slot.`);
                    teardown();
                }, deps.connectTimeoutMs ?? 30_000);
                connectTimer.unref?.();
            }
            return { ok: true, port };
        }
    });
}
