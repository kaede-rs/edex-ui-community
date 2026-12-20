// Sysinfo bridge: on-demand calls + aggregated-poll subscription controls. main/sysinfo.ts owns
// polling and pushes diffs; this module only forwards, preserving the preload surface.
import { invoke, send } from "./context.js";
import type { BridgeContext, SysinfoLike } from "./context.js";

export function registerSysinfoBridge(ctx: BridgeContext, service: SysinfoLike): void {
    void ctx;
    invoke("sysinfo", "call", (type, ...args) => service.call(type, ...args));
    send("sysinfo", "subscribe", () => service.subscribe());
    send("sysinfo", "setActive", (active) => {
        if (typeof active === "boolean") service.setActive(active);
    });
    send("sysinfo", "setIface", (iface) => service.setIface(iface));
}
