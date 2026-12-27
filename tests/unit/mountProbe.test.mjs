// Mount-root probe failures: a hung stat (disconnected network drive, stuck /Volumes entry) must not wedge
// grant/list/exists callers, and a synchronously throwing probe must take the same error path instead of
// latching probePending; the probe is injected, so the hang is a stat fake that never settles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createMountRootRefresher } from "../../src/bridge/fs.ts";

import { sleep } from "./waitFor.mjs";
import { installFakeTimers } from "./fakeTimers.mjs";

// Fake timers throughout: the refresher reads Date.now and
// setTimeout directly, and wall-clock TTL/timeout waits were a
// parallel-run flake source (load preempts past the windows).
// advance() drives the same interleaving deterministically.

test("hung stat: refresh times out, previous roots kept, late result discarded", async () => {
    let roots = ["/", "/Volumes/Previous"];
    const errors = [];
    let releaseHungStat;
    let probes = 0;
    // Win32-shaped probe: stat every drive letter; Z: hangs on
    // the first probe only (the drive comes back for the retry).
    let hangOnce = true;
    const fakeStat = (drive) => {
        if (drive === "Z:\\" && hangOnce) {
            hangOnce = false;
            return new Promise((resolve) => (releaseHungStat = resolve));
        }
        return Promise.resolve();
    };
    const probe = async () => {
        probes++;
        const letters = ["C:\\", "D:\\", "Z:\\"];
        const present = await Promise.all(
            letters.map(async (drive) => {
                try {
                    await fakeStat(drive);
                    return drive;
                } catch {
                    return null;
                }
            })
        );
        return present.filter((drive) => drive !== null);
    };
    const refresh = createMountRootRefresher({
        probe,
        apply: (next) => (roots = next),
        onError: (err) => errors.push(err),
        timeoutMs: 50,
        ttlMs: 120,
    });

    const timers = installFakeTimers();
    try {
        const pending = refresh();
        await timers.advance(50);
        await pending;
        assert.deepEqual(roots, ["/", "/Volumes/Previous"], "previous roots maintained on timeout");
        assert.equal(errors.length, 1);
        assert.match(errors[0].message, /timed out after 50ms/);

        // The hung stat finally answers: its stale result must
        // not be applied over the roots kept at timeout.
        releaseHungStat();
        await timers.advance(50);
        assert.deepEqual(roots, ["/", "/Volumes/Previous"], "late probe result discarded");

        // Within the TTL no re-probe (a hung drive is not
        // stat-ed on every call); past it, the next call retries.
        // refreshedAt is the timeout instant (fake t=50), so the
        // TTL boundary is t=170.
        await refresh();
        assert.equal(probes, 1, "TTL gates re-probe after a timeout");
        await timers.advance(69);
        await refresh();
        assert.equal(probes, 1, "still inside the 120ms TTL");
        await timers.advance(1);
        await refresh();
        assert.equal(probes, 2, "retry after the TTL");
        assert.deepEqual(roots, ["C:\\", "D:\\", "Z:\\"], "healthy retry applies fresh roots");
    } finally {
        timers.restore();
    }
});

test("concurrent callers share one in-flight probe; failure keeps previous roots", async () => {
    let roots = ["/"];
    const errors = [];
    let probes = 0;
    const refresh = createMountRootRefresher({
        probe: async () => {
            probes++;
            await sleep(30);
            throw new Error("probe exploded");
        },
        apply: (next) => (roots = next),
        onError: (err) => errors.push(err),
        timeoutMs: 1000,
        ttlMs: 3000,
    });
    const timers = installFakeTimers();
    try {
        const pending = Promise.all([refresh(), refresh(), refresh()]);
        await timers.advance(30);
        await pending;
    } finally {
        timers.restore();
    }
    assert.equal(probes, 1, "one shared probe");
    assert.deepEqual(roots, ["/"], "failed probe keeps previous roots");
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /probe exploded/);
});

test("sync-throwing probe: error path taken, next refresh retries", async () => {
    let roots = ["/"];
    const errors = [];
    let probes = 0;
    const refresh = createMountRootRefresher({
        probe: () => {
            probes++;
            if (probes === 1) throw new Error("sync probe boom");
            return Promise.resolve(["/", "/mnt/data"]);
        },
        apply: (next) => (roots = next),
        onError: (err) => errors.push(err),
        ttlMs: 0,
    });
    await refresh();
    assert.deepEqual(roots, ["/"], "previous roots kept after sync throw");
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /sync probe boom/);
    await refresh();
    assert.equal(probes, 2, "probePending did not latch; refresh probed again");
    assert.deepEqual(roots, ["/", "/mnt/data"], "retry result applied");
});
