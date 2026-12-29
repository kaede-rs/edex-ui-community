// Shared HTTPS GET + JSON parse for the net/update bridges:
// status check, size cap, socket timeout plus an explicit
// deadline (Bun https localAddress/timeout behaviour is only
// partly verified, so the deadline does not rely on the socket
// timeout firing), settle-once. Error messages keep each
// caller's wording via label/statusLabel.
import * as https from "node:https";

export interface HttpsJsonOptions {
    host: string;
    path: string;
    headers?: Record<string, string>;
    localAddress?: string;
    agent?: https.Agent;
    timeoutMs: number;
    maxBytes: number;
    // Names the service in "response too large" / "request timed
    // out" errors ("GitHub API", "external IP").
    label: string;
    // Names it in the HTTP status error when that wording
    // differs ("myexternalip.com returned HTTP 500").
    statusLabel?: string;
    // Test seam; production gets https.get.
    get?: typeof https.get;
}

export function httpsJson(options: HttpsJsonOptions): Promise<unknown> {
    const get = options.get ?? https.get;
    return new Promise<unknown>((resolve, rejectPromise) => {
        let settled = false;
        // eslint-disable-next-line prefer-const -- assigned after req exists; settle closures clear it
        let deadline: ReturnType<typeof setTimeout> | undefined;
        const settleResolve = (value: unknown): void => {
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
        const req = get(
            {
                protocol: "https:",
                host: options.host,
                port: 443,
                path: options.path,
                headers: options.headers,
                localAddress: options.localAddress,
                agent: options.agent,
                timeout: options.timeoutMs,
            },
            (res) => {
                if (res.statusCode !== 200) {
                    // Destroy, never drain: a slow/non-ending error
                    // body would pin the socket until the deadline
                    // for a response already judged unusable.
                    req.destroy();
                    settleReject(new Error(`${options.statusLabel ?? options.label} returned HTTP ${res.statusCode}`));
                    return;
                }
                const chunks: Buffer[] = [];
                let size = 0;
                res.on("data", (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > options.maxBytes) {
                        // Settle directly: destroy's error event is
                        // async and an "end" racing it would
                        // otherwise settle with a parse error.
                        req.destroy();
                        settleReject(new Error(`${options.label} response too large`));
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on("error", settleReject);
                res.on("end", () => {
                    try {
                        settleResolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
                    } catch (err) {
                        settleReject(err);
                    }
                });
            }
        );
        const onTimeout = (): void => {
            const err = new Error(`${options.label} request timed out`);
            req.destroy(err);
            settleReject(err);
        };
        req.on("timeout", onTimeout);
        deadline = setTimeout(onTimeout, options.timeoutMs);
        deadline.unref();
        req.on("error", settleReject);
    });
}
