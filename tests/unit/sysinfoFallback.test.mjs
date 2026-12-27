// SysinfoService main-process fallback: when the worker pool is
// in crash backoff, dispatch imports systeminformation in main.
// A rejected import must not stay cached, or every later fallback
// call re-throws the same load error for the whole session.
// (mock.module("systeminformation") does not intercept the dynamic
// import inside sysinfo.ts under Bun 1.5, so the rejected import
// is injected as the cached fallback promise instead; the retry
// then performs the real import.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { SysinfoService } from "../../src/main/sysinfo.ts";

test("sysinfo: a rejected si fallback import is retried, not cached forever", async () => {
    const svc = new SysinfoService(() => {}, { log: { info() {}, warn() {}, error() {} } });
    try {
        // Force the fallback path deterministically: five rapid
        // worker exits put the backoff into its 60s cooldown, so
        // dispatch runs si in main instead of spawning a worker.
        for (let i = 0; i < 5; i++) {
            svc.backoff.noteExit({ now: Date.now(), uptimeMs: 0, intentional: false });
        }
        assert.equal(svc.backoff.canFork(Date.now()), false, "fallback cooldown active");
        svc.siFallback = Promise.reject(new Error("si load failed"));
        await assert.rejects(svc.call("cpu"), /si load failed/);
        assert.equal(svc.siFallback, null, "rejected import dropped from cache");
        // Next call re-imports for real and answers; had the
        // rejection stayed cached it would re-throw instead.
        const cpu = await svc.call("cpu");
        assert.equal(typeof cpu.manufacturer, "string");
    } finally {
        svc.dispose();
    }
});

test("sysinfo: fallback powershell release waits for in-flight calls; dispose awaits it", async () => {
    const svc = new SysinfoService(() => {}, {
        platform: "win32",
        log: { info() {}, warn() {}, error() {} },
    });
    for (let i = 0; i < 5; i++) {
        svc.backoff.noteExit({ now: Date.now(), uptimeMs: 0, intentional: false });
    }
    let releaseGate;
    const gate = new Promise((resolve) => {
        releaseGate = resolve;
    });
    let started = 0;
    let released = 0;
    svc.siFallback = Promise.resolve({
        powerShellStart: () => started++,
        powerShellRelease: () => released++,
        cpu: async () => {
            await gate;
            return { manufacturer: "fake" };
        },
    });
    const call = svc.call("cpu");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(started, 1);
    // Worker respawn / dispose during the call must not release
    // the shell under it.
    svc.releaseFallbackPowerShell();
    assert.equal(released, 0, "release deferred while a fallback call is in flight");
    const disposed = svc.dispose();
    // Dispose rejects the pending caller instead of leaving it
    // hanging; the underlying call still drains before release.
    await assert.rejects(call, /disposed/);
    releaseGate();
    await disposed;
    assert.equal(released, 1, "released once the last fallback call drained");
});
