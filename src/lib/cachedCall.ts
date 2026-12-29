// Cache + cooldown wrapper for renderer-triggered network
// fetches (update check, external-IP lookup): concurrent calls
// share one fetch, success is cached for successTtlMs, failure
// (rejection, or a value isFailure recognizes, e.g. an update
// result with status "failed") cools down for
// failureCooldownMs before retrying, so a renderer loop cannot
// burn a third-party rate limit.
import { safeLog } from "./safeLog.js";

interface CachedCallOptions<T> {
    successTtlMs: number;
    failureCooldownMs: number;
    isFailure?: (value: T) => boolean;
    now?: () => number;
}

export function createCachedCall<T>(fetchValue: () => Promise<T>, options: CachedCallOptions<T>): () => Promise<T> {
    const now = options.now ?? Date.now;
    let cached: { at: number; ttlMs: number; value?: T; error?: unknown; rejected: boolean } | null = null;
    let inFlight: Promise<T> | null = null;
    return () => {
        if (cached && now() - cached.at < cached.ttlMs) {
            // Fresh rejection each time: returning one stored
            // rejected promise would surface as unhandled for
            // callers that attach handlers late.
            return cached.rejected ? Promise.reject(cached.error) : Promise.resolve(cached.value as T);
        }
        if (inFlight) return inFlight;
        // Deferred call: a synchronous throw from fetchValue must
        // land in the rejection/cooldown path below, not escape
        // the wrapper as a throw the caller never promised to catch.
        inFlight = Promise.resolve()
            .then(fetchValue)
            .then((value) => {
                let failed: boolean;
                try {
                    failed = options.isFailure?.(value) ?? false;
                } catch (err) {
                    // A throwing classifier must not lose the
                    // fetched value or cache it under either TTL:
                    // return it uncached and let the next call retry.
                    safeLog.warn(
                        `cachedCall isFailure threw, returning value uncached: ${err instanceof Error ? err.message : String(err)}`
                    );
                    return value;
                }
                cached = {
                    at: now(),
                    ttlMs: failed ? options.failureCooldownMs : options.successTtlMs,
                    value,
                    rejected: false,
                };
                return value;
            })
            .catch((err: unknown) => {
                cached = { at: now(), ttlMs: options.failureCooldownMs, error: err, rejected: true };
                throw err;
            })
            .finally(() => {
                inFlight = null;
            });
        return inFlight;
    };
}
