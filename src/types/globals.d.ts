// Renderer window globals not owned by one module: siProxy, modal registry, lazily loaded UMD
// bundles (howler/smoothie/xterm addons/encom-globe), password-mode flag. Everything else is
// declared by its producer (context.ts); UMD shapes are the minimal called surface.
import type { XTermLike } from "../renderer/components/componentTypes.js";

declare global {
    // window.si: every property access is a sysinfo call (siProxy). Called methods get the
    // minimal result shape consumers read; the index signature covers the rest.
    interface SiProxy {
        [method: string]: (...args: unknown[]) => Promise<unknown>;
        battery: () => Promise<{ hasBattery: boolean; isCharging: boolean; acConnected: boolean; percent: number }>;
        mem: () => Promise<{
            free: number;
            used: number;
            total: number;
            active: number;
            available: number;
            swapused: number;
            swaptotal: number;
        }>;
        system: () => Promise<{ manufacturer: string; model: string }>;
        chassis: () => Promise<{ type: string }>;
        networkInterfaces: () => Promise<
            Array<{ iface: string; operstate: string; internal: boolean; ip4: string; mac: string }>
        >;
        networkConnections: () => Promise<Array<{ peeraddress: string; state: string }>>;
        blockDevices: () => Promise<
            Array<{ mount: string; type: string; removable: boolean; label: string; name: string }>
        >;
        fsSize: () => Promise<Array<{ mount: string; use: number; size: number; used: number }>>;
        cpu: () => Promise<{ cores: number; manufacturer: string; brand: string }>;
        currentLoad: () => Promise<{ cpus?: { load: number }[] }>;
        cpuTemperature: () => Promise<{ max: number | null }>;
        cpuCurrentSpeed: () => Promise<{ avg: number; max: number }>;
        processesCount: () => Promise<{ all: number }>;
        networkStats: (
            iface: string
        ) => Promise<Array<{ tx_sec: number; rx_sec: number; tx_bytes: number; rx_bytes: number }>>;
        processesTop: () => Promise<{ list: SiProcessTop[] }>;
        processesAggTop: () => Promise<{ list: SiProcessTop[] }>;
        processes: () => Promise<{ list: SiProcess[] }>;
    }

    // Top views ship pid/name/cpu/mem only (main trims the rest);
    // the full list adds the modal fields. runtime is derived in
    // the renderer from started, never sent by main.
    interface SiProcessTop {
        pid: number;
        name: string;
        cpu: number;
        mem: number;
    }

    interface SiProcess extends SiProcessTop {
        user: string;
        state: string;
        started: string;
        runtime?: Date;
    }

    interface HowlLike {
        play: () => boolean;
    }

    interface Window {
        si: SiProxy;
        modals: Record<string, { close: () => void; focus: () => void; unfocus: () => void }>;
        // UMD bundles loaded via loadScriptOnce (lib/lazyAssetLoader).
        Howl: new (options: { src: string[]; volume?: number; preload?: boolean }) => HowlLike;
        Howler: { volume: (level?: number) => number; ctx?: AudioContext };
        TimeSeries: new () => {
            append: (time: number, value: number) => void;
            maxValue: number;
            minValue: number;
        };
        SmoothieChart: new (options: unknown) => {
            addTimeSeries: (
                series: { append: (time: number, value: number) => void },
                options: { lineWidth: number; strokeStyle: string }
            ) => void;
            streamTo: (canvas: HTMLElement | null, delay: number) => void;
            stop: () => void;
            start: () => void;
        };
        Terminal: new (options: Record<string, unknown>) => XTermLike;
        FitAddon: { FitAddon: new () => { proposeDimensions: () => { cols: number; rows: number } | undefined } };
        ENCOM: {
            Globe: new (
                width: number,
                height: number,
                options: Record<string, unknown>
            ) => {
                domElement: HTMLElement;
                camera: { aspect: number; updateProjectionMatrix: () => void };
                renderer: { setSize: (width: number, height: number) => void };
                markers: { remove: () => void }[];
                pins: { remove: () => void }[];
                init: (color: unknown, callback: () => void) => void;
                tick: () => void;
                addPin: (lat: number, lon: number, label: string, scale?: number) => { remove: () => void };
                addMarker: (
                    lat: number,
                    lon: number,
                    label: string,
                    flag?: boolean,
                    scale?: number
                ) => { remove: () => void };
                addConstellation: (constellation: { lat: number; lon: number; altitude: number }[]) => void;
            };
        };
        passwordMode: "true" | "false";
    }
}
