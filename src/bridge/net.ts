import * as https from "node:https";
import * as net from "node:net";
import * as os from "node:os";
import { createCachedCall } from "../lib/cachedCall.js";
import { httpsJson } from "../lib/httpsJson.js";
import { registerInvoke } from "../main/rpcRegistry.js";
import type { BootContext } from "../main/bootContext.js";

// External-IP lookup cache: per local interface address (each
// interface can egress with a different external IP), success
// cached 10min, failure cools down 60s, concurrent calls share
// one fetch — a renderer loop must not hammer myexternalip.com.
const EXTERNAL_IP_CACHE_TTL_MS = 10 * 60 * 1000;
const EXTERNAL_IP_FAILURE_COOLDOWN_MS = 60 * 1000;
// Interface addresses are few; the cap only bounds a renderer
// cycling through addresses as interfaces come and go.
const EXTERNAL_IP_CACHE_MAX = 16;

export function createExternalIpLookup(
    fetchIp: (localAddress: string) => Promise<string>,
    now: () => number = Date.now
): (localAddress: string) => Promise<string> {
    const byLocal = new Map<string, () => Promise<string>>();
    return (localAddress) => {
        let cached = byLocal.get(localAddress);
        if (!cached) {
            if (byLocal.size >= EXTERNAL_IP_CACHE_MAX) {
                byLocal.delete(byLocal.keys().next().value as string);
            }
            cached = createCachedCall(() => fetchIp(localAddress), {
                successTtlMs: EXTERNAL_IP_CACHE_TTL_MS,
                failureCooldownMs: EXTERNAL_IP_FAILURE_COOLDOWN_MS,
                now,
            });
            byLocal.set(localAddress, cached);
        }
        return cached();
    };
}

// Ping cache/cooldown, same shape as the external-IP lookup:
// success cached 1s (a renderer burst shares one socket and the
// latency shown is at most 1s stale), failure cools down 5s so a
// dead target is not re-probed at invoke rate. Keyed by
// target+port+local address, capped like the IP cache.
const PING_CACHE_TTL_MS = 1000;
const PING_FAILURE_COOLDOWN_MS = 5000;
const PING_CACHE_MAX = 16;

export function createPingLookup(
    pingOnce: (target: string, port: number, localAddress: string) => Promise<number>,
    now: () => number = Date.now
): (target: string, port: number, localAddress: string) => Promise<number> {
    const byKey = new Map<string, () => Promise<number>>();
    return (target, port, localAddress) => {
        const key = `${target}:${port}:${localAddress}`;
        let cached = byKey.get(key);
        if (!cached) {
            if (byKey.size >= PING_CACHE_MAX) {
                byKey.delete(byKey.keys().next().value as string);
            }
            cached = createCachedCall(() => pingOnce(target, port, localAddress), {
                successTtlMs: PING_CACHE_TTL_MS,
                failureCooldownMs: PING_FAILURE_COOLDOWN_MS,
                now,
            });
            byKey.set(key, cached);
        }
        return cached();
    };
}

export function registerNetBridge(ctx: BootContext): void {
    const { readSettingsSync, reject } = ctx;
    // net: mirrors Netstat — myexternalip.com request + TCP ping, 1900ms timeout. localAddress must
    // be an interface address, response status/size validated (httpsJson), ping only to configured
    // pingAddr:80 (connectivity check, not a LAN probe).
    const netHttpsAgent = new https.Agent({ keepAlive: false, maxSockets: 10 });
    function requireLocalAddress(localAddress: unknown): string {
        if (typeof localAddress !== "string" || net.isIP(localAddress) === 0) {
            reject("localAddress must be an IP address");
        }
        const known = Object.values(os.networkInterfaces())
            .flat()
            .some((iface) => iface && iface.address === localAddress);
        if (!known) reject("localAddress is not a local interface address");
        return localAddress as string;
    }
    const lookupExternalIp = createExternalIpLookup(async (local) => {
        const body = (await httpsJson({
            host: "myexternalip.com",
            path: "/json",
            localAddress: local,
            agent: netHttpsAgent,
            timeoutMs: 5000,
            maxBytes: 64 * 1024,
            label: "external IP",
            statusLabel: "myexternalip.com",
        })) as { ip?: unknown };
        if (typeof body?.ip !== "string" || net.isIP(body.ip) === 0) {
            throw new Error("external IP response is not an IP address");
        }
        return body.ip;
    });
    registerInvoke("net", "getExternalIp", async (localAddress) => {
        if (readSettingsSync().externalIpLookup === false) {
            reject("external IP lookup disabled in settings");
        }
        // Settings/interface checks run before the cache, so
        // disabling the lookup or losing the interface takes
        // effect immediately instead of after the TTL.
        return lookupExternalIp(requireLocalAddress(localAddress));
    });
    const pingCached = createPingLookup((pingTarget, pingPort, local) => {
        const family = net.isIP(pingTarget) || net.isIP(local);
        return new Promise<number>((resolve, rejectPromise) => {
            const s = new net.Socket();
            const start = process.hrtime();
            s.connect({ port: pingPort, host: pingTarget, localAddress: local, family }, () => {
                const timeArr = process.hrtime(start);
                resolve((timeArr[0] * 1e9 + timeArr[1]) / 1e6);
                s.destroy();
            });
            s.on("error", (err) => {
                s.destroy();
                rejectPromise(err);
            });
            s.setTimeout(1900, () => {
                s.destroy();
                rejectPromise(new Error("Socket timeout"));
            });
        });
    });
    registerInvoke("net", "ping", async (target, port, localAddress) => {
        if (readSettingsSync().connectivityPing === false) {
            reject("connectivity ping disabled in settings");
        }
        const configured = readSettingsSync().pingAddr || "1.1.1.1";
        if (target !== configured && target !== "1.1.1.1") {
            reject("ping target must be the configured pingAddr");
        }
        if (port !== 80) reject("ping port must be 80");
        // Settings/interface checks run before the cache, like
        // getExternalIp, so a pingAddr change applies immediately.
        const local = requireLocalAddress(localAddress);
        return pingCached(target as string, port as number, local);
    });
}
