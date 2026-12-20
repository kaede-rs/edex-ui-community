// Minimal declarations for deps whose bundled .d.ts bun check does not pick up (TS7016);
// only the used surface, and these shadow bundled types — extend when a new API is used.

declare module "color" {
    // bridge/terminal passes the factory to computeTerminalColors;
    // ColorFactory in lib/terminalColors is exactly that surface.
    import type { ColorFactory } from "./lib/terminalColors.js";
    const Color: ColorFactory;
    export default Color;
}

declare module "maxmind" {
    // lib/geoLookup opens the downloaded database; records stay
    // unknown (renderer-boundary data, validated by consumers),
    // matching GeoReader there.
    export interface Reader {
        get(ip: string): unknown;
    }
    export function open(filepath: string): Promise<Reader>;
}

declare module "systeminformation" {
    // Dispatch is by validated method name (lib/sysinfoSchema allowlist, minus its internal
    // processes* views, never dispatched under those names); results are treated as unknown.
    type SysinfoMethod = (...args: unknown[]) => Promise<unknown>;
    export const battery: SysinfoMethod;
    export const blockDevices: SysinfoMethod;
    export const chassis: SysinfoMethod;
    export const cpu: SysinfoMethod;
    export const cpuCurrentSpeed: SysinfoMethod;
    export const cpuTemperature: SysinfoMethod;
    export const currentLoad: SysinfoMethod;
    export const fsSize: SysinfoMethod;
    export const mem: SysinfoMethod;
    export const networkConnections: SysinfoMethod;
    export const networkInterfaces: SysinfoMethod;
    export const networkStats: (iface?: string) => Promise<unknown>;
    export const processes: SysinfoMethod;
    export const system: SysinfoMethod;
}
