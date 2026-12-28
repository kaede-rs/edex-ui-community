// Aggregated sysinfo polling: per-panel invokes would cost
// ~6 RPC/s and ~4.5 si executions/s; main polls while visible
// and pushes only changed values, one message per tick. Proxy
// answers from pushed values, falls back to invoke for unpushed (fsSize/blockDevices/process
// modal) or stale data. Intervals match display cadence (battery 15s, cpu speed/RAM 2s,
// chart-fed 1s); processesViews is one processes() fanned out to top/agg/count. networkStats
// needs the iface from the renderer, skipped until known.

export interface SiPollEntry {
    type: string;
    intervalMs: number;
    needsIface?: boolean;
    // Platforms where the value is discarded/unavailable: polling
    // there is pure spawn cost (cpuTemperature on win32).
    excludePlatforms?: string[];
    // Only polled while GeoIP lookup is enabled: the sole
    // consumer (globe pins) discards the value when it is off.
    requiresGeoIp?: boolean;
}

export const SI_POLL_SCHEDULE: SiPollEntry[] = [
    { type: "currentLoad", intervalMs: 1000 },
    { type: "networkStats", intervalMs: 1000, needsIface: true },
    { type: "cpuCurrentSpeed", intervalMs: 2000 },
    // Temperature label; sensors exec is the priciest recurring
    // one and the value moves slowly, so 10s loses no freshness
    // a reader can see.
    { type: "cpuTemperature", intervalMs: 10000, excludePlatforms: ["win32"] },
    { type: "mem", intervalMs: 2000 },
    { type: "processesViews", intervalMs: 2000 },
    // Interface list/IPs change rarely; 60s not 10s. Cost: Netstat may show the old iface/IP ~60s
    // after a switch (networkStats keeps polling known iface at 1s). Service caches this type 30s,
    // so at 10s most polls were cache hits still costing a push-diff cycle.
    { type: "networkInterfaces", intervalMs: 60000 },
    // GeoIP-gated: with geoIpLookup off (the default) the globe
    // places no pins, so the 5s connections exec bought nothing.
    { type: "networkConnections", intervalMs: 5000, requiresGeoIp: true },
    { type: "battery", intervalMs: 15000 },
    // Static identity (system/chassis/cpu model); live speed is cpuCurrentSpeed. Bounded at 1h, not
    // Infinity, so a VM resize/CPU hotplug eventually reflects without restart.
    { type: "system", intervalMs: 3600000 },
    { type: "chassis", intervalMs: 3600000 },
    { type: "cpu", intervalMs: 3600000 },
];

// Schedule entries due at `now` given last-run timestamps
// (lastRunAt: type -> ms epoch of last run; hasIface: whether a
// networkStats iface is known).
export function duePollEntries(
    schedule: readonly SiPollEntry[],
    lastRunAt: Map<string, number>,
    now: number,
    hasIface: boolean,
    platform: string = process.platform,
    // Learned exclusions: types whose value this machine cannot
    // produce (cpuTemperature with no sensor), found by polling.
    excludedTypes?: ReadonlySet<string>,
    // GeoIP opt-in state; defaults on so existing callers/tests
    // keep the full schedule, main passes the live setting.
    geoIpEnabled: boolean = true
): SiPollEntry[] {
    return schedule.filter((entry) => {
        if (entry.excludePlatforms?.includes(platform)) return false;
        if (excludedTypes?.has(entry.type)) return false;
        if (entry.requiresGeoIp && !geoIpEnabled) return false;
        if (entry.needsIface && !hasIface) return false;
        const last = lastRunAt.get(entry.type);
        return last === undefined || now - last >= entry.intervalMs;
    });
}

// Diff gate: true when value differs structurally from last pushed. Field comparison, not
// JSON.stringify (volatile payloads stringified whole per tick only to conclude "changed").
// Previous kept by reference: poll results are fresh and never mutated after push, no clone.
export function diffPushValue<T>(previous: unknown, value: T): { changed: boolean; value: T } {
    return { changed: !deepEqual(previous, value), value };
}

function isPlainObject(value: object): boolean {
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function deepEqual(a: unknown, b: unknown): boolean {
    // Object.is: NaN equals NaN (a sensor row reporting NaN every
    // tick is unchanged, not a push per tick).
    if (Object.is(a, b)) return true;
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    // Date/class instances compare by reference only (Object.is
    // above): their own enumerable keys say nothing about value,
    // so two distinct Dates must not read as equal.
    if (!Array.isArray(a) && !(isPlainObject(a) && isPlainObject(b))) return false;
    const recordA = a as Record<string, unknown>;
    const recordB = b as Record<string, unknown>;
    const keysA = Object.keys(recordA);
    if (keysA.length !== Object.keys(recordB).length) return false;
    for (const key of keysA) {
        if (!Object.prototype.hasOwnProperty.call(recordB, key) || !deepEqual(recordA[key], recordB[key])) {
            return false;
        }
    }
    return true;
}

// A cpuTemperature reading with no usable number anywhere means
// this machine exposes no sensor (VMs, many desktops): the value
// will read "--°C" forever, so the poller learns to stop paying
// the sensors exec for it. 0 is a reading, not an absence.
export function hasCpuTemperature(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    const record = value as { main?: unknown; max?: unknown; cores?: unknown };
    const usable = (entry: unknown): boolean => typeof entry === "number" && Number.isFinite(entry);
    if (usable(record.main) || usable(record.max)) return true;
    return Array.isArray(record.cores) && record.cores.some(usable);
}
