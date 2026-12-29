// pollWhileVisible clears its interval while hidden, restarts with one immediate run on return, clear()
// removes timer + listener; stopChartsWhenHidden cleanup detaches. Positive waits are condition waits;
// negative ones keep their window via assertStays, where longer only strengthens the check.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { waitFor, assertStays } from "./waitFor.mjs";

const listeners = new Map();
const previousDocument = globalThis.document;
after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
});
globalThis.document = {
    hidden: false,
    addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
};
const setHidden = (hidden) => {
    document.hidden = hidden;
    for (const fn of [...(listeners.get("visibilitychange") ?? [])]) fn();
};

const { pollWhileVisible, stopChartsWhenHidden } = await import("../../src/lib/pollWhileVisible.ts");

describe("pollWhileVisible", () => {
    test("ticks while visible, stops while hidden, immediate run on return", async () => {
        let calls = 0;
        const handle = pollWhileVisible(() => calls++, 20);
        try {
            await waitFor(() => calls >= 2, "two ticks while visible");
            const visibleCalls = calls;

            setHidden(true);
            await assertStays(() => calls === visibleCalls, "no tick while hidden", 60); // three intervals

            setHidden(false);
            assert.equal(calls, visibleCalls + 1); // immediate run
            await waitFor(() => calls > visibleCalls + 1, "tick after return");

            handle.clear();
            const afterClear = calls;
            setHidden(true);
            setHidden(false);
            await assertStays(() => calls === afterClear, "no tick after clear", 60);
            assert.equal(listeners.get("visibilitychange").size, 0);
        } finally {
            handle.clear();
            document.hidden = false;
        }
    });

    test("clear() inside the visibility-return run does not revive the interval", async () => {
        document.hidden = true;
        let calls = 0;
        const handle = pollWhileVisible(() => {
            calls++;
            // Destroy-from-callback: clear() runs before the
            // visibility handler's finally restart.
            handle.clear();
        }, 20);
        try {
            setHidden(false);
            assert.equal(calls, 1, "immediate run on return");
            await assertStays(() => calls === 1, "interval stays cleared", 60); // three intervals
            assert.equal(listeners.get("visibilitychange").size, 0);
        } finally {
            handle.clear();
            document.hidden = false;
        }
    });

    test("starting hidden does not tick until visible", async () => {
        document.hidden = true;
        let calls = 0;
        const handle = pollWhileVisible(() => calls++, 20);
        try {
            await assertStays(() => calls === 0, "no tick while starting hidden", 60); // three intervals
            setHidden(false);
            assert.equal(calls, 1);
        } finally {
            handle.clear();
            document.hidden = false;
        }
    });
});

describe("stopChartsWhenHidden", () => {
    test("cleanup detaches the listener", () => {
        const events = [];
        const chart = { stop: () => events.push("stop"), start: () => events.push("start") };
        const cleanup = stopChartsWhenHidden([chart]);
        try {
            setHidden(true);
            setHidden(false);
            assert.deepEqual(events, ["stop", "start"]);
            cleanup();
            setHidden(true);
            setHidden(false);
            assert.deepEqual(events, ["stop", "start"]);
            assert.equal(listeners.get("visibilitychange").size, 0);
        } finally {
            cleanup();
            document.hidden = false;
        }
    });
});
