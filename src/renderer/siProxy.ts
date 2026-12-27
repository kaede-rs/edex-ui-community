declare global {
    interface Window {
        initSystemInformationProxy: typeof initSystemInformationProxy;
    }
}

// Systeminformation proxy: panel polls answer from main-pushed values, falling back to IPC
// invoke. boot.ts imports initSystemInformationProxy; also published on window for compat.
const SI_FALLBACKS: Record<string, () => unknown> = {
    processes: () => ({ list: [], all: 0, running: 0, blocked: 0, sleeping: 0, unknown: 0 }),
    processesTop: () => ({ list: [], all: 0 }),
    processesAggTop: () => ({ list: [], all: 0 }),
    processesCount: () => ({ all: 0 }),
    mem: () => ({ total: 0, free: 0, used: 0, active: 0, available: 0, swapused: 0, swaptotal: 0 }),
    networkInterfaces: () => [{ iface: "", operstate: "down", internal: true, ip4: "", mac: "" }],
    blockDevices: () => [],
    fsSize: () => [],
    networkConnections: () => [],
    battery: () => ({}),
    cpu: () => ({ manufacturer: "", brand: "", cores: 0, physicalCores: 0, speed: 0 }),
    currentLoad: () => ({ currentLoad: 0, cpus: [] }),
    // Match the real shapes (max is null, not undefined, when no
    // sensor exists) so panels never render "undefined°C".
    cpuTemperature: () => ({ main: null, cores: [], max: null }),
    cpuCurrentSpeed: () => ({ avg: 0, min: 0, max: 0, cores: [] }),
    networkStats: () => [{}],
    system: () => ({ manufacturer: "", model: "", version: "" }),
    chassis: () => ({ type: "", manufacturer: "", model: "" }),
};
// Renderer-side dedupe: duplicate panel polls within the TTL share
// one IPC invoke (main caches too, but the invoke itself costs).
// cpu TTL is bounded at 1h like main's cache, not Infinity.
const SI_PROXY_TTL_MS: Record<string, number> = {
    processes: 1500,
    processesTop: 1500,
    processesAggTop: 1500,
    processesCount: 4000,
    // readFS recalcs disk usage on every listing/watcher tick;
    // main already caches fsSize 10s, so coalesce the IPC too.
    fsSize: 5000,
    battery: 14000,
    cpu: 3600000,
};
export function initSystemInformationProxy(): void {
    const proxyCache = new Map<string, { expires: number; promise: Promise<unknown> }>();
    // Aggregated polling: main pushes changed values while visible; polls answer here, no IPC.
    // Pushed value expires after max(3x interval, 45s) — main heartbeats unchanged every 30s, so
    // expiry means the poller is gone and invoke fallback takes over.
    const pushedValues = new Map<string, { value: unknown; expires: number }>();
    let pushedIface: string | null = null;
    window.edex.sysinfo.onUpdate((updates: Record<string, { value: unknown; intervalMs: number }>) => {
        for (const [key, update] of Object.entries(updates)) {
            pushedValues.set(key, {
                value: update.value,
                expires: Date.now() + Math.max(update.intervalMs * 3, 45000),
            });
        }
    });
    window.edex.sysinfo.subscribe();
    window.edex.sysinfo.setActive(!document.hidden);
    document.addEventListener("visibilitychange", () => {
        window.edex.sysinfo.setActive(!document.hidden);
    });
    // eslint-disable-next-line no-restricted-syntax -- pre-existing global; new state goes on window.edexState
    window.si = new Proxy({} as SiProxy, {
        apply: () => {
            throw new Error("Cannot use sysinfo proxy directly as a function");
        },
        set: () => {
            throw new Error("Cannot set a property on the sysinfo proxy");
        },
        get: (target, prop) => {
            // Not thenable, no symbol traps: awaiting
            // window.si or inspecting it must not invoke a fake
            // sysinfo method named "then"/Symbol.*.
            if (prop === "then" || typeof prop === "symbol") return undefined;
            return function (...args: unknown[]): Promise<unknown> {
                // Trailing-callback compatibility: the callback is NOT
                // sent over the bridge (functions cannot be cloned);
                // it runs with the result after the invoke resolves.
                const callback =
                    typeof args[args.length - 1] === "function"
                        ? (args[args.length - 1] as (value: unknown) => void)
                        : null;
                const callArgs = callback ? args.slice(0, -1) : args;
                // Pushed value first, no invoke. networkStats is iface-keyed; a new iface is reported to main
                // and this call falls through to invoke while the poller catches up.
                if (prop === "networkStats" && typeof callArgs[0] === "string" && callArgs[0] !== pushedIface) {
                    pushedIface = callArgs[0];
                    window.edex.sysinfo.setIface(pushedIface);
                }
                const pushedKey = prop === "networkStats" ? `networkStats:${callArgs[0]}` : String(prop);
                const pushed = pushedValues.get(pushedKey);
                if (pushed && pushed.expires > Date.now()) {
                    if (callback) callback(pushed.value);
                    return Promise.resolve(pushed.value);
                }
                const ttl = SI_PROXY_TTL_MS[prop];
                const cacheKey = ttl ? `${String(prop)}:${JSON.stringify(callArgs)}` : null;
                if (cacheKey) {
                    const hit = proxyCache.get(cacheKey);
                    if (hit && hit.expires > Date.now()) {
                        return hit.promise.then((res) => {
                            if (callback) callback(res);
                            return res;
                        });
                    }
                }
                const promise: Promise<unknown> = window.edex.sysinfo
                    .call(prop, ...callArgs)
                    .then((res: unknown) => {
                        if (callback) callback(res);
                        return res;
                    })
                    .catch((err: Error) => {
                        // Worker timeout/exit rejects: panels keep polling with a shape-safe fallback instead of
                        // freezing on unhandled rejection. Fallback must not stay cached: cpu TTL is 1h, so one
                        // transient startup timeout otherwise pins cores: 0 (broken CPU panel) all session.
                        console.warn(`sysinfo ${String(prop)} failed:`, err.message);
                        if (cacheKey && proxyCache.get(cacheKey)?.promise === promise) {
                            proxyCache.delete(cacheKey);
                        }
                        const fallback = SI_FALLBACKS[prop];
                        return typeof fallback === "function" ? fallback() : {};
                    });
                if (cacheKey) proxyCache.set(cacheKey, { expires: Date.now() + (ttl as number), promise });
                return promise;
            };
        },
    });
}

// BootLog resolves initSystemInformationProxy off window (the
// boot sequence publishes its entry points there).
// eslint-disable-next-line no-restricted-syntax -- pre-existing global; new state goes on window.edexState
window.initSystemInformationProxy = initSystemInformationProxy;
