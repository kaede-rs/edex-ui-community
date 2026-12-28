// Deterministic time for tests whose subject waits out a real
// delay (warm-up 1500ms, poller 1s grid, lock grace 500ms):
// wall-clock waits made those tests the slowest in the suite
// and flaky under load. Two shapes, by how much of the clock
// the subject reads:
//
// installFakeTimers: Date.now + setTimeout/setInterval are
// manual; advance(ms) fires due timers in order, flushing
// microtasks between them so promise chains settle as they
// would between real macrotasks. waitFor must not run while
// installed (it polls on the patched clock).
//
// clampLongTimers: one-shot delays at/over a threshold run
// immediately (recorded, so the scheduled delay stays
// asserted); shorter timers and intervals stay real, so
// waitFor and pollers keep working. For subjects that only
// sleep once before acting (globe build/retry).
//
// clampLongIntervals: the interval twin — a long-period
// interval (the terminal servers' shared 1s ticker) runs at a
// short period instead, recorded likewise. Only the period
// shrinks; the callback and its own time gates stay real.

export function installFakeTimers(startMs = Date.now()) {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const realDateNow = Date.now;
    let now = startMs;
    let nextId = 1;
    const pending = new Map();

    const schedule = (fn, delay, args, intervalMs) => {
        const id = nextId++;
        pending.set(id, { fn, due: now + Math.max(0, delay || 0), args, intervalMs });
        // Subjects call .unref() on the handle and pass it back
        // to clearTimeout; truthiness is the only other use.
        return {
            id,
            unref() {
                return this;
            },
            ref() {
                return this;
            },
            hasRef: () => true,
        };
    };
    const cancel = (handle) => {
        if (handle && typeof handle === "object") pending.delete(handle.id);
        else pending.delete(handle);
    };

    globalThis.setTimeout = (fn, delay, ...args) => schedule(fn, delay, args, 0);
    globalThis.clearTimeout = cancel;
    globalThis.setInterval = (fn, delay, ...args) => schedule(fn, delay, args, Math.max(1, delay || 0));
    globalThis.clearInterval = cancel;
    Date.now = () => now;

    const flush = () => new Promise((resolve) => realSetTimeout(resolve, 0));

    return {
        now: () => now,
        pendingDelays: () => [...pending.values()].map((timer) => timer.due - now).sort((a, b) => a - b),
        async advance(ms) {
            // Work already queued at the current time settles
            // there first; jumping straight to the next timer
            // would timestamp it at the timer's due time.
            await flush();
            const target = now + ms;
            for (;;) {
                let earliest = null;
                for (const [id, timer] of pending) {
                    if (timer.due <= target && (earliest === null || timer.due < earliest.timer.due)) {
                        earliest = { id, timer };
                    }
                }
                if (earliest === null) break;
                now = earliest.timer.due;
                if (earliest.timer.intervalMs > 0) earliest.timer.due = now + earliest.timer.intervalMs;
                else pending.delete(earliest.id);
                earliest.timer.fn(...earliest.timer.args);
                await flush();
            }
            now = target;
            await flush();
        },
        restore() {
            globalThis.setTimeout = realSetTimeout;
            globalThis.clearTimeout = realClearTimeout;
            globalThis.setInterval = realSetInterval;
            globalThis.clearInterval = realClearInterval;
            Date.now = realDateNow;
        },
    };
}

// Advance fake time until `promise` settles (subjects whose
// total wait is an internal retry loop, e.g. lock grace):
// timer order and interleaving match real time, only faster.
export async function advanceUntilSettled(timers, promise, maxMs = 10000) {
    let settled = false;
    const tracked = promise.then(
        (value) => {
            settled = true;
            return value;
        },
        (err) => {
            settled = true;
            throw err;
        }
    );
    for (let elapsed = 0; !settled && elapsed < maxMs; elapsed += 50) await timers.advance(50);
    if (!settled) throw new Error(`advanceUntilSettled: not settled after ${maxMs}ms of fake time`);
    return tracked;
}

export function clampLongTimers(thresholdMs, maxMs = Infinity) {
    const realSetTimeout = globalThis.setTimeout;
    const clamped = [];
    globalThis.setTimeout = (fn, delay, ...args) => {
        // maxMs keeps unrelated long timers (script-load
        // timeouts) real: clamping those fires them at once.
        if (typeof delay === "number" && delay >= thresholdMs && delay <= maxMs) {
            clamped.push(delay);
            return realSetTimeout(fn, 0, ...args);
        }
        return realSetTimeout(fn, delay, ...args);
    };
    return {
        clamped,
        restore() {
            globalThis.setTimeout = realSetTimeout;
        },
    };
}

export function clampLongIntervals(thresholdMs, maxMs = Infinity, clampedMs = 10) {
    const realSetInterval = globalThis.setInterval;
    const clamped = [];
    globalThis.setInterval = (fn, delay, ...args) => {
        if (typeof delay === "number" && delay >= thresholdMs && delay <= maxMs) {
            clamped.push(delay);
            return realSetInterval(fn, clampedMs, ...args);
        }
        return realSetInterval(fn, delay, ...args);
    };
    return {
        clamped,
        restore() {
            globalThis.setInterval = realSetInterval;
        },
    };
}
