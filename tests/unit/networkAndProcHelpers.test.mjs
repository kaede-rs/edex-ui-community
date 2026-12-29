// httpsJson/cached-call/external-IP cache and the Linux /proc
// foreground-process probe (2026-12-27 review round).
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { httpsJson } from "../../src/lib/httpsJson.ts";
import { createCachedCall } from "../../src/lib/cachedCall.ts";
import { createExternalIpLookup } from "../../src/bridge/net.ts";
import { foregroundProcessName, parseProcStat } from "../../src/main/terminalServer.ts";

// Minimal https.get stand-in: req/res are event emitters with the
// surface httpsJson uses (destroy, resume, statusCode, data/end).
function fakeGet({ status = 200, body = "{}", hang = false } = {}) {
    return (options, onResponse) => {
        const req = new EventEmitter();
        req.destroy = (err) => {
            if (err) queueMicrotask(() => req.emit("error", err));
        };
        if (!hang) {
            queueMicrotask(() => {
                const res = new EventEmitter();
                res.statusCode = status;
                res.resume = () => {};
                onResponse(res);
                if (status === 200) {
                    res.emit("data", Buffer.from(body));
                    res.emit("end");
                }
            });
        }
        return req;
    };
}

const baseOptions = {
    host: "example.com",
    path: "/json",
    timeoutMs: 1000,
    maxBytes: 1024,
    label: "example API",
};

test("httpsJson: parses a 200 JSON body and passes request options through", async () => {
    let seen;
    const get = (options, onResponse) => {
        seen = options;
        return fakeGet({ body: '{"ip":"203.0.113.1"}' })(options, onResponse);
    };
    const value = await httpsJson({ ...baseOptions, localAddress: "192.168.1.2", get });
    assert.deepEqual(value, { ip: "203.0.113.1" });
    assert.equal(seen.host, "example.com");
    assert.equal(seen.localAddress, "192.168.1.2");
    assert.equal(seen.timeout, 1000);
});

test("httpsJson: non-200, oversized body, bad JSON and deadline all reject", async () => {
    await assert.rejects(
        httpsJson({ ...baseOptions, statusLabel: "example.com", get: fakeGet({ status: 500 }) }),
        /example\.com returned HTTP 500/
    );
    await assert.rejects(
        httpsJson({ ...baseOptions, maxBytes: 4, get: fakeGet({ body: '{"too":"large"}' }) }),
        /example API response too large/
    );
    await assert.rejects(httpsJson({ ...baseOptions, get: fakeGet({ body: "not json" }) }), SyntaxError);
    await assert.rejects(
        httpsJson({ ...baseOptions, timeoutMs: 20, get: fakeGet({ hang: true }) }),
        /example API request timed out/
    );
});

test("createCachedCall: concurrent dedupe, success TTL, rejection cooldown", async () => {
    let now = 0;
    let calls = 0;
    let fail = false;
    const cached = createCachedCall(
        async () => {
            calls++;
            if (fail) throw new Error("boom");
            return calls;
        },
        { successTtlMs: 1000, failureCooldownMs: 500, now: () => now }
    );
    const [a, b] = await Promise.all([cached(), cached()]);
    assert.equal(a, b);
    assert.equal(calls, 1, "concurrent calls share one fetch");
    now += 999;
    assert.equal(await cached(), 1, "within success TTL");
    now += 2;
    fail = true;
    await assert.rejects(cached(), /boom/);
    assert.equal(calls, 2, "refetch after TTL");
    now += 499;
    await assert.rejects(cached(), /boom/);
    assert.equal(calls, 2, "rejection served from cooldown, no refetch");
    now += 2;
    fail = false;
    assert.equal(await cached(), 3, "retry after cooldown");
});

test("createCachedCall: value-shaped failures use the failure cooldown", async () => {
    let now = 0;
    let calls = 0;
    const cached = createCachedCall(
        async () => {
            calls++;
            return { status: "failed" };
        },
        {
            successTtlMs: 60_000,
            failureCooldownMs: 5_000,
            isFailure: (value) => value.status === "failed",
            now: () => now,
        }
    );
    await cached();
    now += 4_999;
    await cached();
    assert.equal(calls, 1, "failed value cached for the cooldown, not the success TTL");
    now += 2;
    await cached();
    assert.equal(calls, 2);
});

test("external IP lookup: cached per local address, failures cool down", async () => {
    let now = 0;
    const calls = [];
    let fail = false;
    const lookup = createExternalIpLookup(
        async (local) => {
            calls.push(local);
            if (fail) throw new Error("offline");
            return `203.0.113.${calls.length}`;
        },
        () => now
    );
    assert.equal(await lookup("192.168.1.2"), "203.0.113.1");
    assert.equal(await lookup("192.168.1.2"), "203.0.113.1", "same interface served from cache");
    assert.equal(await lookup("10.0.0.2"), "203.0.113.2", "different interface, different external IP");
    assert.deepEqual(calls, ["192.168.1.2", "10.0.0.2"]);
    now += 11 * 60 * 1000;
    fail = true;
    await assert.rejects(lookup("192.168.1.2"), /offline/);
    const callsAfterFailure = calls.length;
    await assert.rejects(lookup("192.168.1.2"), /offline/);
    assert.equal(calls.length, callsAfterFailure, "failure cooldown: no immediate refetch");
});

// /proc/<pid>/stat: pid (comm) state ppid pgrp session tty_nr tpgid ...
function statLine(pid, comm, pgrp, session, tpgid) {
    return `${pid} (${comm}) S 1 ${pgrp} ${session} 34816 ${tpgid} 4194304 100 0 0 0 0 0 0 0 20 0 1 0 12345`;
}

function fakeProc(entries) {
    const files = new Map(Object.entries(entries).map(([pid, line]) => [`/proc/${pid}/stat`, line]));
    return {
        readdir: async () => [...Object.keys(entries), "self", "meminfo"],
        readFile: async (file) => {
            const line = files.get(file);
            if (line === undefined) {
                const err = new Error("gone");
                err.code = "ENOENT";
                throw err;
            }
            return line;
        },
    };
}

test("parseProcStat: comm with spaces/parens, pgrp/session/tpgid fields", () => {
    const parsed = parseProcStat(statLine(42, "my (odd) proc", 42, 40, 43));
    assert.deepEqual(parsed, { pid: 42, comm: "my (odd) proc", pgrp: 42, session: 40, tpgid: 43 });
    assert.equal(parseProcStat("garbage"), null);
});

test("foregroundProcessName: pipeline leader named, background job ignored", async () => {
    // Shell 100 (session leader), foreground pipeline 110|111,
    // background job 120 started later (higher pid, own pgrp):
    // ps -g <session> last-line would name the background job.
    // The tpgid-leader fast path names sleep (first pipeline
    // command), not cat: the pinned accuracy tradeoff for
    // skipping the /proc scan (see mainBridgeSecurityAndLockTails).
    const io = fakeProc({
        100: statLine(100, "bash", 100, 100, 110),
        110: statLine(110, "sleep", 110, 100, 110),
        111: statLine(111, "cat", 110, 100, 110),
        120: statLine(120, "vim", 120, 100, -1),
        999: statLine(999, "unrelated", 999, 999, 999),
    });
    assert.equal(await foregroundProcessName(100, io), "sleep");
});

test("foregroundProcessName: idle shell, no controlling terminal, dead leader", async () => {
    const idle = fakeProc({ 100: statLine(100, "zsh", 100, 100, 100) });
    assert.equal(await foregroundProcessName(100, idle), "zsh");
    // tpgid -1 (no controlling terminal, e.g. the test runner):
    // fall back to the shell's own comm like the ps -p fallback.
    const noTty = fakeProc({ 100: statLine(100, "bash", 100, 100, -1) });
    assert.equal(await foregroundProcessName(100, noTty), "bash");
    // Foreground leader exited, member remains in the group.
    const orphan = fakeProc({
        100: statLine(100, "bash", 100, 100, 110),
        111: statLine(111, "cat", 110, 100, 110),
    });
    assert.equal(await foregroundProcessName(100, orphan), "cat");
    await assert.rejects(foregroundProcessName(4242, idle), /gone/, "dead shell rejects like ps failure");
});

test(
    "foregroundProcessName: real /proc returns a non-empty name for this process",
    { skip: process.platform !== "linux" ? "Linux /proc only" : false },
    async () => {
        const name = await foregroundProcessName(process.pid);
        assert.equal(typeof name, "string");
        assert.ok(name.length > 0);
    }
);
