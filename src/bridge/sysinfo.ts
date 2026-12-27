// main/sysinfo.ts owns polling and pushes diffs; this module only forwards.
import { registerInvoke, registerSend } from "../main/rpcRegistry.js";
import type { BootContext } from "../main/bootContext.js";

export interface SysinfoLike {
    call(type: unknown, ...args: unknown[]): Promise<unknown>;
    subscribe(): void;
    setActive(active: boolean): void;
    setIface(iface: unknown): void;
}

export function registerSysinfoBridge(ctx: BootContext, service: SysinfoLike): void {
    void ctx;
    registerInvoke("sysinfo", "call", (type, ...args) => service.call(type, ...args));
    registerSend("sysinfo", "subscribe", () => service.subscribe());
    registerSend("sysinfo", "setActive", (active) => {
        if (typeof active === "boolean") service.setActive(active);
    });
    registerSend("sysinfo", "setIface", (iface) => service.setIface(iface));
}
