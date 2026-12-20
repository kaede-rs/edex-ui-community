// Window-resize fit throttling: a drag-resize fires onresize per
// pixel and fit() measures layout + may SIGWINCH the PTY each
// time. Coalesce to one fit per frame; the fit reads the size at
// fire time, so the final size is always the one sent. A timer
// fallback covers rAF pausing in a hidden window, so the PTY
// cannot be left at a stale size until the next resize.
export interface WindowSize {
    width: number;
    height: number;
    dpr: number;
}

export function windowSizeSnapshot(win: {
    innerWidth: number;
    innerHeight: number;
    devicePixelRatio: number;
}): WindowSize {
    return { width: win.innerWidth, height: win.innerHeight, dpr: win.devicePixelRatio };
}

export function sameWindowSize(a: WindowSize | null, b: WindowSize | null): boolean {
    return a !== null && b !== null && a.width === b.width && a.height === b.height && a.dpr === b.dpr;
}

export interface FrameThrottlerDeps {
    requestFrame: (callback: () => void) => number;
    cancelFrame: (id: number) => void;
    setTimer: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimer: (id: ReturnType<typeof setTimeout>) => void;
    fallbackMs?: number;
}

export function createFrameThrottler(
    run: () => void,
    deps: FrameThrottlerDeps = {
        requestFrame: (callback) => requestAnimationFrame(callback),
        cancelFrame: (id) => cancelAnimationFrame(id),
        setTimer: (callback, ms) => setTimeout(callback, ms),
        clearTimer: (id) => clearTimeout(id),
    }
): { request: () => void; cancel: () => void } {
    let frameId: number | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const fire = (): void => {
        if (frameId !== null) deps.cancelFrame(frameId);
        if (timerId !== null) deps.clearTimer(timerId);
        frameId = null;
        timerId = null;
        run();
    };
    return {
        request: () => {
            if (frameId !== null || timerId !== null) return;
            frameId = deps.requestFrame(fire);
            timerId = deps.setTimer(fire, deps.fallbackMs ?? 100);
        },
        cancel: () => {
            if (frameId !== null) deps.cancelFrame(frameId);
            if (timerId !== null) deps.clearTimer(timerId);
            frameId = null;
            timerId = null;
        },
    };
}
