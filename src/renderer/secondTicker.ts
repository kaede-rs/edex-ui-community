// Shared 1s ticker: every 1s panel poll (clock, conninfo, cpu
// load, filesystem refresh) rides one pollWhileVisible interval
// instead of four timers + four visibility listeners waking at
// four phases. Semantics match pollWhileVisible: no ticks while
// hidden, one immediate run for every subscriber on return, and
// the interval/listener die with the last subscriber.
import { pollWhileVisible, type PollHandle } from "../lib/pollWhileVisible.js";

// One wrapper per subscribe call: the same function subscribed
// twice is two subscriptions, and clearing one must not remove
// the other (a Set<fn> aliased them into one).
const subscribers = new Set<{ fn: () => void }>();
let ticker: PollHandle | null = null;

function runSubscribers(): void {
    // A throwing subscriber must not starve the rest of this
    // tick; the first error still propagates (as it did from a
    // private interval) after everyone ran.
    let firstError: unknown;
    let threw = false;
    for (const sub of [...subscribers]) {
        try {
            sub.fn();
        } catch (err) {
            if (!threw) {
                threw = true;
                firstError = err;
            }
        }
    }
    if (threw) throw firstError;
}

export function subscribeSecondTicker(fn: () => void): PollHandle {
    const sub = { fn };
    subscribers.add(sub);
    ticker ??= pollWhileVisible(runSubscribers, 1000);
    let cleared = false;
    return {
        clear: () => {
            if (cleared) return;
            cleared = true;
            subscribers.delete(sub);
            if (subscribers.size === 0) {
                ticker?.clear();
                ticker = null;
            }
        },
    };
}
