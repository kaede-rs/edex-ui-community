// Resize fit throttling (one fit per frame, final size always
// delivered via timer fallback) and the ligatures font gate
// (known no-ligature fonts skip the addon, unknown fonts load it).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFrameThrottler, sameWindowSize, windowSizeSnapshot } from "../../src/lib/resizeThrottle.ts";
import { shouldLoadLigatures } from "../../src/lib/terminalLigatures.ts";

function fakeDeps() {
    const frames = new Map();
    const timers = new Map();
    let nextId = 1;
    return {
        frames,
        timers,
        deps: {
            requestFrame: (cb) => {
                const id = nextId++;
                frames.set(id, cb);
                return id;
            },
            cancelFrame: (id) => frames.delete(id),
            setTimer: (cb, ms) => {
                const id = nextId++;
                timers.set(id, { cb, ms });
                return id;
            },
            clearTimer: (id) => timers.delete(id),
        },
        fireFrames() {
            const cbs = [...frames.values()];
            frames.clear();
            for (const cb of cbs) cb();
        },
        fireTimers() {
            const entries = [...timers.values()];
            timers.clear();
            for (const { cb } of entries) cb();
        },
    };
}

test("frame throttler coalesces a resize burst into one run at fire time", () => {
    const fake = fakeDeps();
    let size = 100;
    const fitted = [];
    const throttler = createFrameThrottler(() => fitted.push(size), fake.deps);
    for (let i = 0; i < 50; i++) {
        size = 100 + i;
        throttler.request();
    }
    assert.deepEqual(fitted, [], "nothing runs before the frame");
    fake.fireFrames();
    assert.deepEqual(fitted, [149], "single fit with the final size");
    assert.equal(fake.timers.size, 0, "fallback timer cancelled after frame");
});

test("timer fallback delivers the fit when rAF never fires (hidden window)", () => {
    const fake = fakeDeps();
    let runs = 0;
    const throttler = createFrameThrottler(() => runs++, fake.deps);
    throttler.request();
    throttler.request();
    fake.fireTimers();
    assert.equal(runs, 1, "final size fitted via fallback, not left stale");
    assert.equal(fake.frames.size, 0, "pending frame cancelled after fallback");
    // Next resize can schedule again.
    throttler.request();
    fake.fireFrames();
    assert.equal(runs, 2);
});

test("cancel drops a pending fit", () => {
    const fake = fakeDeps();
    let runs = 0;
    const throttler = createFrameThrottler(() => runs++, fake.deps);
    throttler.request();
    throttler.cancel();
    fake.fireFrames();
    fake.fireTimers();
    assert.equal(runs, 0);
});

test("window size snapshot/compare covers width, height and DPR", () => {
    const a = windowSizeSnapshot({ innerWidth: 1200, innerHeight: 800, devicePixelRatio: 1.5 });
    assert.deepEqual(a, { width: 1200, height: 800, dpr: 1.5 });
    assert.equal(sameWindowSize(a, { ...a }), true);
    assert.equal(sameWindowSize(a, { ...a, dpr: 2 }), false, "DPR change refits");
    assert.equal(sameWindowSize(a, { ...a, width: 1201 }), false);
    assert.equal(sameWindowSize(a, null), false);
    assert.equal(sameWindowSize(null, null), false);
});

test("ligatures gate: known no-ligature fonts skip, ligature/unknown fonts load", () => {
    assert.equal(shouldLoadLigatures("Fira Mono"), false);
    assert.equal(shouldLoadLigatures('"Fira Mono", monospace'), false);
    assert.equal(shouldLoadLigatures("Menlo"), false);
    assert.equal(shouldLoadLigatures("Consolas"), false);
    assert.equal(shouldLoadLigatures("Fira Code"), true);
    assert.equal(shouldLoadLigatures("JetBrains Mono"), true);
    assert.equal(shouldLoadLigatures("My Custom Font"), true, "unknown fonts take the safe side");
    assert.equal(shouldLoadLigatures(undefined), true);
    assert.equal(shouldLoadLigatures(""), true);
});
