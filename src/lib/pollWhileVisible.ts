// Shared polling: run fn on an interval, never while the document is hidden (panels/charts/
// globe stop when minimized/other workspace). One guard copy instead of one per panel.

export interface StoppableChart {
    stop: () => void;
    start: () => void;
}

export interface PollHandle {
    clear: () => void;
}

// Interval cleared while hidden (no wakeups) and restarted on return with one immediate run,
// so panels are fresh when seen again instead of up to `ms` stale. Visible cadence unchanged.
export function pollWhileVisible(fn: () => void, ms: number): PollHandle {
    let timer: ReturnType<typeof setInterval> | undefined;
    // clear() is terminal: fn may clear its own handle during
    // the visibility-return run, whose finally restart (or a
    // stale listener in the same dispatch) must not revive the
    // interval with nobody left to clear it.
    let cleared = false;
    const start = (): void => {
        if (!cleared) timer ??= setInterval(fn, ms);
    };
    const stop = (): void => {
        if (timer !== undefined) {
            clearInterval(timer);
            timer = undefined;
        }
    };
    const onVisibilityChange = (): void => {
        if (cleared) return;
        if (document.hidden) {
            stop();
        } else {
            // A throwing fn must not leave the interval stopped:
            // restart in finally, the throw still propagates.
            try {
                fn();
            } finally {
                start();
            }
        }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    if (!document.hidden) start();
    return {
        clear: () => {
            cleared = true;
            document.removeEventListener("visibilitychange", onVisibilityChange);
            stop();
        },
    };
}

// Returns the cleanup: callers must invoke it on destroy, or the
// listener (and the charts it closes over) outlive the panel.
export function stopChartsWhenHidden(charts: ReadonlyArray<StoppableChart>): () => void {
    const onVisibilityChange = (): void => {
        charts.forEach((chart) => (document.hidden ? chart.stop() : chart.start()));
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
}
