// Shared condition waits: fixed sleeps flake under load, so positive waits poll to a deadline and negative
// ones poll through their window, failing the moment the condition breaks.

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Default wait budget. A test registering with node:test must
// give itself a { timeout } covering the sum of its sequential
// waits (the runner default is far below one waitFor), or the
// runner kills it mid-wait and the label never prints.
export const DEFAULT_WAIT_TIMEOUT_MS = 10000;

export async function waitFor(condition, label, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    let lastError;
    for (;;) {
        try {
            if (await condition()) return;
            lastError = undefined;
        } catch (err) {
            lastError = err;
        }
        if (Date.now() >= deadline) {
            throw new Error(`waitFor timed out after ${timeoutMs}ms: ${label}`, { cause: lastError });
        }
        await sleep(5);
    }
}

// Negative assertion: `condition` must hold for the whole window
// (e.g. no tick fires while hidden). The window is the check, so
// it stays; polling only makes a violation fail fast and loud.
export async function assertStays(condition, label, windowMs) {
    const deadline = Date.now() + windowMs;
    for (;;) {
        if (!condition()) throw new Error(`${label}: violated within the ${windowMs}ms window`);
        if (Date.now() >= deadline) return;
        await sleep(5);
    }
}

// Manual clock + flush scheduler for TerminalServer's injected
// now/scheduleFlush: coalesce/retry timing is driven by runAll(),
// never by wall-clock timers that load can preempt past a window.
export function createManualTimers(startMs = 1000) {
    let now = startMs;
    let nextId = 1;
    const pending = new Map();
    return {
        now: () => now,
        advance(ms) {
            now += ms;
        },
        scheduleFlush(fn, ms) {
            const id = nextId++;
            pending.set(id, { fn, ms });
            return () => pending.delete(id);
        },
        get pendingCount() {
            return pending.size;
        },
        pendingDelays() {
            return [...pending.values()].map((timer) => timer.ms);
        },
        // Fire everything pending at entry; timers armed by those
        // callbacks stay pending so tests can assert on re-arming.
        runAll() {
            const due = [...pending.values()];
            pending.clear();
            for (const timer of due) timer.fn();
        },
    };
}
