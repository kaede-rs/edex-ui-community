// Main side of envelope RPC (shared/rpcSchema.ts): bridge handlers register by namespace/method,
// createMainRPC wires into Electrobun's typed RPC. Renderer is untrusted (shell-equivalent):
// every envelope gets ipcGuard's payload caps; unknown pairs rejected, never dispatched.
import type { BrowserView } from "electrobun/main";
import { assertPayload } from "../lib/ipcGuard.js";
import { safeLog } from "../lib/safeLog.js";
import type { AppRPC, EdexEnvelope } from "../shared/rpcSchema.js";

type InvokeHandler = (...args: unknown[]) => unknown;
type SendHandler = (...args: unknown[]) => void;
// A push handler may settle asynchronously (Electrobun's send
// returns a promise): the boolean/promise result is how a failed
// delivery reaches callers that resend (sysinfo diff push).
type PushHandler = (channel: string, args: unknown[]) => boolean | Promise<boolean> | void;

const invokeHandlers = new Map<string, InvokeHandler>();
const sendHandlers = new Map<string, SendHandler>();

function key(ns: string, method: string): string {
    return `${ns}:${method}`;
}

export function registerInvoke(ns: string, method: string, handler: InvokeHandler): void {
    const k = key(ns, method);
    if (invokeHandlers.has(k)) throw new Error(`RPC invoke handler already registered: ${k}`);
    invokeHandlers.set(k, handler);
}

export function registerSend(ns: string, method: string, handler: SendHandler): void {
    const k = key(ns, method);
    if (sendHandlers.has(k)) throw new Error(`RPC send handler already registered: ${k}`);
    sendHandlers.set(k, handler);
}

// Test seam: production registers once at boot, never resets.
export function resetRPCRegistry(): void {
    invokeHandlers.clear();
    sendHandlers.clear();
    pushHandler = null;
    inflightInvokes = 0;
    invokeBuckets.clear();
    sendBuckets.clear();
    lastSendDropWarnAt = 0;
}

// ns/method are renderer-supplied and land in log lines: bound
// the length and strip controls so a hostile envelope cannot
// forge log entries. Registered names are short identifiers.
const MAX_NAME_LENGTH = 64;
export function sanitizeRpcName(value: unknown): string {
    return (
        String(value)
            // eslint-disable-next-line no-control-regex -- matching controls is the point
            .replace(/[\u0000-\u001f\u007f]/g, "?")
            .slice(0, MAX_NAME_LENGTH)
    );
}

function validateEnvelope(envelope: EdexEnvelope): void {
    if (
        !envelope ||
        typeof envelope.ns !== "string" ||
        typeof envelope.method !== "string" ||
        envelope.ns.length === 0 ||
        envelope.method.length === 0 ||
        envelope.ns.length > MAX_NAME_LENGTH ||
        envelope.method.length > MAX_NAME_LENGTH ||
        !Array.isArray(envelope.args)
    ) {
        throw new Error("RPC rejected: malformed envelope");
    }
    assertPayload(envelope.args);
}

interface TokenBucket {
    tokens: number;
    updatedAt: number;
}

interface BucketSpec {
    bucketKey: string;
    ratePerSec: number;
    capacity?: number;
}

// Take one token from every bucket, or none: checking the overall
// bucket first would let per-method-rejected floods drain it and
// starve unrelated methods (and vice versa).
function takeTokens(buckets: Map<string, TokenBucket>, specs: BucketSpec[], now: number): boolean {
    const taken = specs.map(({ bucketKey, ratePerSec, capacity = ratePerSec }) => {
        let bucket = buckets.get(bucketKey);
        if (!bucket) {
            bucket = { tokens: capacity, updatedAt: now };
            buckets.set(bucketKey, bucket);
        }
        // Clock rollback (NTP/manual) must not drive tokens
        // negative and turn the rate limit into a long ban:
        // elapsed floors at 0, tokens floor at 0, and updatedAt
        // never moves backwards.
        const elapsedMs = Math.max(0, now - bucket.updatedAt);
        bucket.tokens = Math.max(0, Math.min(capacity, bucket.tokens + (elapsedMs / 1000) * ratePerSec));
        bucket.updatedAt = Math.max(bucket.updatedAt, now);
        return bucket;
    });
    if (taken.some((bucket) => bucket.tokens < 1)) return false;
    for (const bucket of taken) bucket.tokens -= 1;
    return true;
}

// Bound concurrent invokes: maxRequestTime is Infinity (confirm dialogs), so uncapped renderer
// script piles up pending bridge work. 64 is far above the boot burst (~10). Rate also bounded
// (fast handlers flood sequentially): token buckets 200/s overall, 60/s per method, 120 burst
// (above the 64 in-flight cap, so legitimate bursts are never rate-rejected; only floods are).
const MAX_INFLIGHT_INVOKES = 64;
const INVOKE_RATE_PER_SEC = 200;
const INVOKE_METHOD_RATE_PER_SEC = 60;
const INVOKE_METHOD_BURST = 120;
let inflightInvokes = 0;
const invokeBuckets = new Map<string, TokenBucket>();

export async function dispatchInvoke(envelope: EdexEnvelope): Promise<unknown> {
    validateEnvelope(envelope);
    const handler = invokeHandlers.get(key(envelope.ns, envelope.method));
    if (!handler) {
        throw new Error(
            `RPC rejected: unknown method ${sanitizeRpcName(envelope.ns)}:${sanitizeRpcName(envelope.method)}`
        );
    }
    if (inflightInvokes >= MAX_INFLIGHT_INVOKES) {
        throw new Error("RPC rejected: too many in-flight invokes");
    }
    const now = Date.now();
    const withinRate = takeTokens(
        invokeBuckets,
        [
            { bucketKey: "*", ratePerSec: INVOKE_RATE_PER_SEC },
            {
                bucketKey: key(envelope.ns, envelope.method),
                ratePerSec: INVOKE_METHOD_RATE_PER_SEC,
                capacity: INVOKE_METHOD_BURST,
            },
        ],
        now
    );
    if (!withinRate) {
        throw new Error("RPC rejected: invoke rate limit exceeded");
    }
    inflightInvokes++;
    try {
        return await handler(...envelope.args);
    } finally {
        inflightInvokes--;
    }
}

// Send rate bound: log spam/subscribe churn could flood main CPU/log. Token buckets 200/s
// overall (Resize drags/boot bursts well under), 50/s log namespace. Excess dropped, never
// queued; warn suppressed to one per 5s so the drop path cannot flood the log.
const SEND_RATE_PER_SEC = 200;
const LOG_SEND_RATE_PER_SEC = 50;
const sendBuckets = new Map<string, TokenBucket>();
let lastSendDropWarnAt = 0;

export function dispatchSend(envelope: EdexEnvelope): boolean {
    validateEnvelope(envelope);
    const handler = sendHandlers.get(key(envelope.ns, envelope.method));
    if (!handler) {
        throw new Error(
            `RPC rejected: unknown method ${sanitizeRpcName(envelope.ns)}:${sanitizeRpcName(envelope.method)}`
        );
    }
    const now = Date.now();
    const withinRate = takeTokens(
        sendBuckets,
        [
            { bucketKey: "*", ratePerSec: SEND_RATE_PER_SEC },
            ...(envelope.ns === "log" ? [{ bucketKey: "log", ratePerSec: LOG_SEND_RATE_PER_SEC }] : []),
        ],
        now
    );
    if (!withinRate) {
        if (now - lastSendDropWarnAt >= 5000) {
            lastSendDropWarnAt = now;
            safeLog.warn(
                `Bridge validation: send rate limit exceeded, dropping ${sanitizeRpcName(envelope.ns)}:${sanitizeRpcName(envelope.method)}`
            );
        }
        return false;
    }
    handler(...envelope.args);
    return true;
}

// Set once the window exists (createMainRPC does this); pushes
// before that are dropped (no-op for callers).
let pushHandler: PushHandler | null = null;

export function setPushHandler(handler: PushHandler | null): void {
    pushHandler = handler;
}

// True/false when delivery settles synchronously; a promise
// resolving false when the handler settles asynchronously and
// fails. The promise never rejects, so fire-and-forget callers
// ignoring the result cannot produce an unhandled rejection,
// while callers that resend (sysinfo) can await the verdict.
export function pushToRenderer(channel: string, ...args: unknown[]): boolean | Promise<boolean> {
    if (!pushHandler) return false;
    let result: boolean | Promise<boolean> | void;
    try {
        result = pushHandler(channel, args);
    } catch {
        // Window/RPC died mid-push: callers already treat false as
        // a no-op, and a throw here escapes into pollers/timers.
        return false;
    }
    if (result && typeof (result as Promise<boolean>).then === "function") {
        return Promise.resolve(result).then(
            (delivered) => delivered !== false,
            () => false
        );
    }
    return result !== false;
}

// defineRPC is injected by boot (the only electrobun/main
// importer on this path) so this module stays loadable under
// plain Bun for unit tests.
export function createMainRPC(defineRPC: typeof BrowserView.defineRPC) {
    const rpc = defineRPC<AppRPC>({
        // Bridge calls can wait on confirmation dialogs and disk
        // I/O; Electrobun's 1s default would kill them.
        maxRequestTime: Infinity,
        handlers: {
            requests: {
                edexInvoke: (envelope) => dispatchInvoke(envelope),
            },
            messages: {
                edexSend: (envelope) => {
                    try {
                        dispatchSend(envelope);
                    } catch (err) {
                        safeLog.warn(
                            `Bridge validation: ${(err as Error).message} ` +
                                `(${sanitizeRpcName(envelope?.ns)}:${sanitizeRpcName(envelope?.method)})`
                        );
                    }
                },
            },
        },
    });
    setPushHandler((channel, args) =>
        // Surface the async verdict: a rejected push (renderer
        // gone) resolves false for resending callers instead of
        // being swallowed as success. pushToRenderer maps the
        // rejection, so it never reaches unhandledRejection.
        Promise.resolve(rpc.send.edexPush({ channel, args })).then(() => true)
    );
    return rpc;
}
