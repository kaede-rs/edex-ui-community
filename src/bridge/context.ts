// Bridge context contract: canonical shape is BootContext (main/bootContext.ts); bridge modules
// destructure only what they use. win/actualTerminalPort are getters (assigned after register).
import { registerInvoke, registerSend } from "../main/rpcRegistry.js";
import type { BootContext, BootLogger, BootSettings, LogType, WindowAdapter } from "../main/bootContext.js";

export type { BootContext, BootLogger, BootSettings, LogType, WindowAdapter };
export type BridgeContext = BootContext;
export type BridgeLogger = BootLogger;
export type BridgeSettings = BootSettings;

// Registration helpers: payload caps/unknown-method rejection live in main/rpcRegistry.ts;
// sender identity is the RPC transport's per-view token, replacing ipcGuard's sender check.
export function invoke(namespace: string, method: string, handler: (...args: unknown[]) => unknown): void {
    registerInvoke(namespace, method, handler);
}

export function send(namespace: string, method: string, handler: (...args: unknown[]) => void): void {
    registerSend(namespace, method, handler);
}

// Sysinfo service surface (src/main/sysinfo.ts SysinfoService).
export interface SysinfoLike {
    call(type: unknown, ...args: unknown[]): Promise<unknown>;
    subscribe(): void;
    setActive(active: boolean): void;
    setIface(iface: unknown): void;
}
