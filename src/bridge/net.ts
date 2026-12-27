// Net namespace of the window.edex bridge: external-IP lookup and
// connectivity ping, both pinned to configured/local addresses.
import * as https from "node:https";
import * as net from "node:net";
import * as os from "node:os";
import { invoke } from "./context.js";
import type { BridgeContext } from "./context.js";

export function registerNetBridge(ctx: BridgeContext): void {
    const { readSettingsSync, reject } = ctx;
    // net: mirrors Netstat — myexternalip.com request + TCP ping, 1900ms timeout. localAddress must
    // be an interface address, response status/size validated, ping only to configured pingAddr:80
    // (connectivity check, not a LAN probe). Bun: net.Socket localAddress verified 1.4.4; https
    // localAddress unverified, so the deadline is also an explicit timer.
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
    invoke("net", "getExternalIp", async (localAddress) => {
        if (readSettingsSync().externalIpLookup === false) {
            reject("external IP lookup disabled in settings");
        }
        const local = requireLocalAddress(localAddress);
        return new Promise<string>((resolve, rejectPromise) => {
            let settled = false;
            // eslint-disable-next-line prefer-const -- assigned after req exists; settle closures clear it
            let deadline: ReturnType<typeof setTimeout> | undefined;
            const settleResolve = (value: string): void => {
                if (settled) return;
                settled = true;
                if (deadline) clearTimeout(deadline);
                resolve(value);
            };
            const settleReject = (err: unknown): void => {
                if (settled) return;
                settled = true;
                if (deadline) clearTimeout(deadline);
                rejectPromise(err);
            };
            const req = https.get(
                {
                    host: "myexternalip.com",
                    port: 443,
                    path: "/json",
                    localAddress: local,
                    agent: netHttpsAgent,
                    timeout: 5000,
                },
                (res) => {
                    if (res.statusCode !== 200) {
                        res.resume();
                        settleReject(new Error(`myexternalip.com returned HTTP ${res.statusCode}`));
                        return;
                    }
                    const chunks: Buffer[] = [];
                    let size = 0;
                    res.on("data", (chunk) => {
                        size += chunk.length;
                        if (size > 64 * 1024) {
                            req.destroy(new Error("external IP response too large"));
                            return;
                        }
                        chunks.push(chunk);
                    });
                    res.on("error", settleReject);
                    res.on("end", () => {
                        try {
                            const ip = JSON.parse(Buffer.concat(chunks).toString("utf-8")).ip;
                            if (typeof ip !== "string" || net.isIP(ip) === 0) {
                                throw new Error("external IP response is not an IP address");
                            }
                            settleResolve(ip);
                        } catch (err) {
                            settleReject(err);
                        }
                    });
                }
            );
            req.on("timeout", () => req.destroy(new Error("external IP request timed out")));
            deadline = setTimeout(() => req.destroy(new Error("external IP request timed out")), 5000);
            deadline.unref();
            req.on("error", settleReject);
        });
    });
    invoke("net", "ping", async (target, port, localAddress) => {
        const configured = readSettingsSync().pingAddr || "1.1.1.1";
        if (target !== configured && target !== "1.1.1.1") {
            reject("ping target must be the configured pingAddr");
        }
        if (port !== 80) reject("ping port must be 80");
        const local = requireLocalAddress(localAddress);
        const pingTarget = target as string;
        const pingPort = port as number;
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
}
