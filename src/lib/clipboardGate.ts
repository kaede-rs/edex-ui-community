// Clipboard-read rate gate. Main cannot tie a readText RPC to a
// paste gesture, so a compromised renderer could poll the
// clipboard and catch passwords as they are copied. A token
// bucket keeps human paste untouched (burst of 8, then one read
// per second — faster than anyone pastes) while capping polling
// exfiltration to a slow, audit-logged trickle. It does not make
// clipboard read safe; it bounds the residual risk recorded in
// SECURITY.md.

export interface ClipboardReadGate {
    tryAcquire: () => boolean;
}

const BURST = 8;
const REFILL_MS = 1000;

export function createClipboardReadGate(now: () => number = Date.now): ClipboardReadGate {
    let tokens = BURST;
    let lastRefill = now();
    return {
        tryAcquire(): boolean {
            const current = now();
            const refill = Math.floor((current - lastRefill) / REFILL_MS);
            if (refill > 0) {
                tokens = Math.min(BURST, tokens + refill);
                lastRefill += refill * REFILL_MS;
            }
            if (tokens <= 0) return false;
            tokens--;
            return true;
        },
    };
}
