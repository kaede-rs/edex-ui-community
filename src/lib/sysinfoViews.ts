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

export function transformSysinfoResult(type: string, value: unknown): unknown {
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
