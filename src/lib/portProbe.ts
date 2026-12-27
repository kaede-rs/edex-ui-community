// settings.port taken by another process left a silently dead terminal (EADDRINUSE logged,
// shell unreachable). Probe before spawning, fall back to next free port; renderer learns the
// actual port via getAppInfo, settings.json is not rewritten.
import * as net from "node:net";

// Injection point: only the server surface the probe touches.
export interface PortProbeNet {
    createServer(): {
        once(event: "error", listener: () => void): unknown;
        listen(port: number, host: string, callback: () => void): unknown;
        close(callback: () => void): unknown;
    };
}

export function isPortFree(port: number, host = "127.0.0.1", netImpl: PortProbeNet = net): Promise<boolean> {
    // Out-of-range ports (extra terminals at mainPort+2..+5 near 65535) make listen() throw sync,
    // rejecting the spawn invoke instead of returning { ok: false }. Not free, by fiat.
    if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false);
    return new Promise((resolve) => {
        const server = netImpl.createServer();
        server.once("error", () => resolve(false));
        server.listen(port, host, () => {
            server.close(() => resolve(true));
        });
    });
}

// First free port at or after `start`, scanning at most `attempts`
// ports. Returns null when the whole range is busy. The first
// port probes alone (the common free case costs one probe, as
// before); a busy start scans the rest in parallel batches —
// serial probing stacked 100 listen/close round-trips before the
// window could be created when the whole range was occupied.
// Batch order preserves "first free" exactly.
export async function findFreePort(
    start: number,
    opts: { attempts?: number; probe?: (port: number) => Promise<boolean> } = {}
): Promise<number | null> {
    const attempts = opts.attempts ?? 100;
    const probe = opts.probe ?? ((port) => isPortFree(port));
    if (attempts <= 0 || start > 65535) return null;
    if (await probe(start)) return start;
    const BATCH = 16;
    for (let i = 1; i < attempts; i += BATCH) {
        const ports: number[] = [];
        for (let j = i; j < Math.min(i + BATCH, attempts) && start + j <= 65535; j++) ports.push(start + j);
        if (!ports.length) return null;
        const results = await Promise.all(ports.map((port) => probe(port)));
        const free = ports.find((_, index) => results[index]);
        if (free !== undefined) return free;
    }
    return null;
}

// Whether err is a bind conflict worth retrying on the next port
// (the probe->bind TOCTOU window: another process can take the
// probed port before the terminal server binds it).
export function isBindConflict(err: unknown, platform: string = process.platform): boolean {
    if (!err || typeof err !== "object") return false;
    const code = (err as NodeJS.ErrnoException).code;
    // Windows excluded port ranges (Hyper-V/WSL reservations)
    // refuse bind with EACCES, not EADDRINUSE: same retry-next
    // verdict. POSIX EACCES is a privilege error, not a conflict.
    return code === "EADDRINUSE" || (platform === "win32" && code === "EACCES");
}

// attempt(port) per candidate until one succeeds. Only bind conflicts advance; other failures
// propagate (retrying a broken shell spawn on ten ports helps nobody). Exhaustion returns
// port/value null with the last bind error for caller guidance.
export async function attemptPorts<T>(
    ports: number[],
    attempt: (port: number) => Promise<T>,
    platform: string = process.platform
): Promise<{ port: number; value: T; error: null } | { port: null; value: null; error: Error | null }> {
    let lastError: Error | null = null;
    for (const port of ports) {
        try {
            return { port, value: await attempt(port), error: null };
        } catch (err) {
            if (!isBindConflict(err, platform)) throw err;
            lastError = err as Error;
        }
    }
    return { port: null, value: null, error: lastError };
}
