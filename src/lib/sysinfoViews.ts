// Trimmed systeminformation result views, computed where the
// raw result already is (the si worker, or main's fallback) so
// the full processes list — the largest recurring payload, argv
// fields included — never crosses the worker structured-clone
// boundary just to be cut down to top rows/count in main. Main
// re-runs the same transform on what arrives (idempotent on
// already-trimmed views), so a malformed or untrimmed result
// still fails closed before the renderer.

interface ProcessRow {
    pid: number;
    name: string;
    cpu: number;
    mem: number;
    // Full-list (process modal) fields; absent in top views.
    user?: string;
    state?: string;
    started?: string;
}

const PROCESS_VIEW_TYPES = ["processesTop", "processesAggTop", "processesCount"] as const;

export function isProcessViewType(type: string): boolean {
    return (PROCESS_VIEW_TYPES as readonly string[]).includes(type);
}

// One processes() result -> the three poll views, so the poller
// pays one si execution and one small clone for all of them.
export function processViewsBundle(value: unknown): Record<string, unknown> {
    return {
        processesTop: transformSysinfoResult("processesTop", value),
        processesAggTop: transformSysinfoResult("processesAggTop", value),
        processesCount: transformSysinfoResult("processesCount", value),
    };
}

// Modal (full trimmed list) + poll views from one processes()
// execution: the modal's enumeration seeds the views cache in
// main, so opening the modal does not double the 2s enumeration.
export function processFullBundle(value: unknown): Record<string, unknown> {
    return { processes: transformSysinfoResult("processes", value), ...processViewsBundle(value) };
}

// Consumer fields per type, from the renderer call sites
// (src/types/globals.d.ts SiProxy shapes): everything else si
// returns — serial/UUID/assetTag on system/chassis/battery/
// blockDevices, MAC-adjacent ip6/dhcp on interfaces, argv-adjacent
// extras — never reaches the renderer or main's cache. Adding a
// renderer field means adding it here, or it reads undefined.
const OBJECT_FIELDS: Record<string, readonly string[]> = {
    system: ["manufacturer", "model"],
    chassis: ["type"],
    cpu: ["manufacturer", "brand", "cores"],
    battery: ["hasBattery", "isCharging", "acConnected", "percent"],
    mem: ["total", "free", "used", "active", "available", "swapused", "swaptotal"],
    cpuCurrentSpeed: ["avg", "max"],
    // main rides along for main's sensorless detection
    // (hasCpuTemperature); the renderer reads max only.
    cpuTemperature: ["main", "max"],
};

const ROW_FIELDS: Record<string, readonly string[]> = {
    networkStats: ["tx_sec", "rx_sec", "tx_bytes", "rx_bytes"],
    fsSize: ["mount", "use", "size", "used"],
    blockDevices: ["mount", "type", "removable", "label", "name"],
};

// Pick present keys only: an absent si field must stay absent
// (renderer undefined checks), not become an explicit undefined.
function pickFields(value: unknown, fields: readonly string[]): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const record = value as Record<string, unknown>;
    const picked: Record<string, unknown> = {};
    for (const field of fields) {
        if (Object.hasOwn(record, field)) picked[field] = record[field];
    }
    return picked;
}

function trimObjectResult(type: string, value: unknown): unknown {
    if (type === "currentLoad") {
        const cpus = (value as { cpus?: unknown } | null)?.cpus;
        if (!Array.isArray(cpus)) return {};
        return { cpus: cpus.map((cpu) => pickFields(cpu, ["load"])) };
    }
    return pickFields(value, OBJECT_FIELDS[type] as readonly string[]);
}

function trimRowResult(type: string, value: unknown): unknown {
    if (!Array.isArray(value)) return [];
    if (type === "networkInterfaces") {
        // Netstat reads mac only as present/absent when picking an
        // interface; the address itself is a stable identifier the
        // renderer never displays, so ship the presence bit in its
        // place (same string shape, emptiness semantics kept).
        return value.map((row) => {
            const picked = pickFields(row, ["iface", "operstate", "internal", "ip4", "mac"]);
            if (typeof picked.mac === "string" && picked.mac !== "") picked.mac = "present";
            return picked;
        });
    }
    return value.map((row) => pickFields(row, ROW_FIELDS[type] as readonly string[]));
}

export function transformSysinfoResult(type: string, value: unknown): unknown {
    if (type === "currentLoad" || type in OBJECT_FIELDS) return trimObjectResult(type, value);
    if (type === "networkInterfaces" || type in ROW_FIELDS) return trimRowResult(type, value);
    if (type === "networkConnections") {
        // Sole consumer (LocationGlobe) reads peeraddress+state
        // of ESTABLISHED rows; si rows also carry local
        // address/port, protocol and pid per connection, shipped
        // untrimmed every 5s. Keep the two fields, same names.
        // Fail closed like the processes views below: a
        // malformed result ships the empty shape, never the
        // raw si payload (pid/local address per connection).
        if (!Array.isArray(value)) return [];
        return value
            .filter((conn) => conn !== null && typeof conn === "object")
            .map((conn) => {
                const { peeraddress, state } = conn as { peeraddress: unknown; state: unknown };
                return { peeraddress, state };
            });
    }
    if (type === "processesCount") {
        const all = (value as { all?: unknown } | null)?.all;
        return { all: typeof all === "number" && Number.isFinite(all) ? all : 0 };
    }
    // Fail closed: a non-array list means the si result is
    // malformed, and passing it through would ship whatever
    // fields it carries (command/params can embed secrets).
    // The empty shape matches the renderer's fallback.
    const rawList = (value as { list?: unknown } | null)?.list;
    if (!Array.isArray(rawList)) return { all: 0, list: [] };
    if (type === "processes") {
        // Modal renders pid/name/user/cpu/mem/state/started only; si rows also carry command/params/path
        // (full argv, can embed secrets) per process. Drop unused fields; counts ride unchanged.
        return {
            ...(value as Record<string, unknown>),
            list: (rawList as ProcessRow[]).map(({ pid, name, user, cpu, mem, state, started }) => ({
                pid,
                name,
                user,
                cpu,
                mem,
                state,
                started,
            })),
        };
    }
    if (type === "processesTop" || type === "processesAggTop") {
        let list = [...(rawList as ProcessRow[])];
        if (type === "processesAggTop") {
            list.sort((a, b) => a.pid - b.pid);
            const byName = new Map<string, ProcessRow>();
            for (const proc of list) {
                const first = byName.get(proc.name);
                if (first) {
                    first.cpu += proc.cpu;
                    first.mem += proc.mem;
                } else {
                    byName.set(proc.name, { pid: proc.pid, name: proc.name, cpu: proc.cpu, mem: proc.mem });
                }
            }
            list = [...byName.values()];
        }
        list = list
            .sort((a, b) => (b.cpu - a.cpu) * 100 + b.mem - a.mem)
            .slice(0, 25)
            .map(({ pid, name, cpu, mem }) => ({ pid, name, cpu, mem }));
        return { ...(value as Record<string, unknown>), list };
    }
    return value;
}
