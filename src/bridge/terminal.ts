// Terminal namespace of the window.edex bridge: theme colors,
// per-launch socket token lookup, renderer->terminal forwarding.

import Color from "color";
import { computeTerminalColors } from "../lib/terminalColors.js";
import { reserveExtraTerminalSlot, releaseExtraTerminalSlot } from "../lib/terminalSlots.js";
import type { ExtraTerminals } from "../lib/terminalSlots.js";
import { isPortFree, isBindConflict } from "../lib/portProbe.js";
import { formatTerminalDimension } from "../lib/terminalSize.js";
import { invoke, send } from "./context.js";
import type { BridgeContext } from "./context.js";

// The terminal-server surface the bridge touches
// (src/main/terminalServer.ts, Bun.Terminal).
export interface TerminalLike {
    port: number;
    token: string;
    whenListening: Promise<void>;
    _ttyExited: boolean;
    _cwd?: string;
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
    getMainTty: () => TerminalLike;
}

// Populated by _boot.js as terminals are created; getConnection
// rejects unknown ports.
export const terminalRegistry = new Map<number, TerminalLike>();

// Resize cols/rows are zero-padded numeric strings. The old 3-digit check dropped every resize
// past 999 cols/rows (wide window, small font), leaving the PTY stale. Accept 1-4 digits, clamp
// to a sane PTY range; null for malformed input.
export function parseTerminalResize(cols: unknown, rows: unknown): [string, string] | null {
    if (typeof cols !== "string" || !/^\d{1,4}$/.test(cols)) return null;
    if (typeof rows !== "string" || !/^\d{1,4}$/.test(rows)) return null;
    return [formatTerminalDimension(Number(cols)), formatTerminalDimension(Number(rows))];
}

export function registerTerminalBridge(ctx: BridgeContext): void {
    const { reject, log: signale } = ctx;
    // terminal
    invoke("terminal", "computeColors", (colorFilter, themeColor) =>
        computeTerminalColors(Color, colorFilter, themeColor)
    );
    // Per-launch terminal socket token, delivered only through this
    // bridge. The registry is populated when terminals are
    // created in app.whenReady(); unknown ports are rejected.
    invoke("terminal", "getConnection", (port) => {
        if (!Number.isInteger(port)) reject("terminal port must be an integer");
        const term = terminalRegistry.get(port as number);
        if (!term) reject(`no terminal on port ${port}`);
        return { port: port as number, token: term!.token };
    });
    // Forward renderer -> terminal-server messages to the registered server. Validated: integer
    // port, command "Renderer startup"|"Resize", Resize cols/rows 1-4 digits clamped 1-1000.
    send("terminal", "send", (port, ...args) => {
        if (!Number.isInteger(port)) {
            signale.warn(`Bridge validation: terminal.send port must be an integer, got ${String(port)}`);
            return;
        }
        if (args[0] !== "Renderer startup" && args[0] !== "Resize") {
            signale.warn(`Bridge validation: unknown terminal command: ${String(args[0])}`);
            return;
        }
        let forwarded = args;
        if (args[0] === "Resize") {
            const size = parseTerminalResize(args[1], args[2]);
            if (!size) {
                signale.warn("Bridge validation: Resize cols/rows must be 1-4 digit numeric strings");
                return;
            }
            forwarded = ["Resize", size[0], size[1]];
        }
        const term = terminalRegistry.get(port as number);
        if (!term) {
            signale.warn(`Bridge validation: no terminal on port ${port}`);
            return;
        }
        term.handleRendererMessage(forwarded);
    });
}

// Extra-terminal spawn for tabs. Registered from initApp once the
// main terminal, settings and shell env exist; deps carry that
// per-launch state.
export function registerTerminalSpawn(ctx: BridgeContext, deps: TerminalSpawnDeps): void {
    const { log: signale, fsCaps } = ctx;
    const { Terminal, settings, cleanEnv, extraTtys, getMainTty } = deps;
    invoke("terminal", "spawn", async () => {
        // Reserve a slot, probe its port, spawn. Any failure gives the slot back: a Terminal throw or
        // busy port used to leak the {} placeholder, and four failures killed tab creation.
        const triedBusy = new Set<number>();
        for (;;) {
            const port = reserveExtraTerminalSlot(extraTtys, triedBusy);
            if (port === null) {
                signale.error("TTY spawn denied (Reason: exceeded max TTYs number)");
                return { ok: false, error: "max number of ttys reached" };
            }
            if (!(await isPortFree(port))) {
                releaseExtraTerminalSlot(extraTtys, port);
                triedBusy.add(port);
                signale.warn(`Extra TTY port ${port} is in use; trying the next slot.`);
                continue;
            }
            signale.pending(`Creating new TTY process on port ${port}`);
            let term: TerminalLike;
            try {
                term = new Terminal({
                    shell: settings.shell,
                    params: settings.shellArgs,
                    cwd: getMainTty()._cwd || settings.cwd,
                    env: cleanEnv,
                    port,
                    onCwdChange: (cwd) => fsCaps.grantRoot(cwd),
                    // Server pushes bare channel names ("New cwd"
                    // etc.); the renderer subscribes per-port.
                    onPush: (channel, ...args) => ctx.pushToRenderer(`terminal_channel-${port}`, channel, ...args),
                });
            } catch (err) {
                releaseExtraTerminalSlot(extraTtys, port);
                signale.error(`TTY spawn failed on port ${port}: ${(err as Error).message}`);
                return { ok: false, error: `terminal spawn failed: ${(err as Error).message}` };
            }
            // Wire lifecycle callbacks BEFORE awaiting bind: a shell exiting in the whenListening gap fired
            // the default no-op onclosed, leaking a dead terminal + slot. `dead` distinguishes teardown.
            let dead = false;
            const teardown = (): void => {
                if (dead) return;
                dead = true;
                term.ondisconnected = () => {};
                term.onclosed = () => {};
                term.close();
                terminalRegistry.delete(term.port);
                extraTtys[term.port] = null;
            };
            term.onclosed = (code, signal) => {
                const wasDead = dead;
                teardown();
                if (!wasDead) signale.complete(`TTY exited at ${port}`, code, signal);
            };
            term.onopened = (pid) => {
                signale.success(`TTY ${port} connected to frontend (process PID ${pid})`);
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
                    signale.warn(`Extra TTY port ${port} was taken before bind; trying the next slot.`);
                    continue;
                }
                signale.error(`TTY spawn failed on port ${port}: ${(err as Error).message}`);
                return { ok: false, error: `terminal spawn failed: ${(err as Error).message}` };
            }
            if (dead || term._ttyExited) {
                teardown();
                signale.error(`TTY spawn failed on port ${port}: shell exited during startup`);
                return { ok: false, error: "terminal spawn failed: shell exited during startup" };
            }
            terminalRegistry.set(term.port, term);
            signale.success(`New terminal back-end initialized at ${port}`);
            extraTtys[port] = term;
            return { ok: true, port };
        }
    });
}
