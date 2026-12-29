// Round 13 main/bridge/lib regressions: editor-save close failure,
// confirm cancel-cooldown key retention, cachedCall isFailure throw,
// process modal/poll enumeration sharing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { ConfirmQueue } from "../../src/lib/confirmQueue.ts";
import { createCachedCall } from "../../src/lib/cachedCall.ts";
import { registerFsBridge } from "../../src/bridge/fs.ts";
import { dispatchInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { SysinfoService } from "../../src/main/sysinfo.ts";
import { tmpDir } from "./fsHelpers.mjs";

test("editor save: handle close failure after a landed write still succeeds and records identity", async (t) => {
    const home = tmpDir("edex-close-fail-");
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const target = path.join(home, "note.txt");
    fs.writeFileSync(target, "orig");
    // Hardlink alias forces the identity-pinned handle write.
    fs.linkSync(target, path.join(home, "alias.txt"));
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordRead(target);
    const warnings = [];
    resetRPCRegistry();
    registerFsBridge({
        fsCaps: caps,
        requireAbsolutePath: (value) => value,
        reject: (message) => {
            throw new Error(message);
        },
        confirmInMain: async () => ({ allowed: true }),
        log: { warn: (message) => warnings.push(String(message)) },
        pushToRenderer: () => false,
    });
    const writeFile = (content) => dispatchInvoke({ ns: "fs", method: "writeFile", args: [target, content] });

    const originalOpen = fs.promises.open;
    fs.promises.open = async (...args) => {
        const handle = await originalOpen(...args);
        const originalClose = handle.close.bind(handle);
        handle.close = async () => {
            await originalClose();
            throw new Error("close boom");
        };
        return handle;
    };
    try {
        assert.equal(await writeFile("landed"), true, "close failure must not fail a landed write");
    } finally {
        fs.promises.open = originalOpen;
    }
    assert.equal(fs.readFileSync(target, "utf-8"), "landed");
    assert.ok(
        warnings.some((warning) => warning.includes("close boom")),
        `close failure logged, got: ${warnings}`
    );
    // Identity was recorded despite the close failure: the next
    // save matches the recorded inode instead of refusing.
    assert.equal(await writeFile("again"), true);
    assert.equal(fs.readFileSync(target, "utf-8"), "again");
});

test("confirm queue: cancel cooldown retains only a hash and prunes on enqueue", async () => {
    let now = 0;
    const queue = new ConfirmQueue(async () => false, { now: () => now, cancelCooldownMs: 2000 });
    const detail = "secret-bearing detail ".repeat(100);
    assert.deepEqual(await queue.confirmDetailed("Title", detail), { allowed: false, reason: "cancelled" });
    const retained = [...queue.recentCancels.keys()];
    assert.equal(retained.length, 1);
    assert.match(retained[0], /^[0-9a-f]{64}$/, "cooldown key is a hash, not the detail");
    assert.ok(!retained[0].includes("secret"), "detail text not retained");
    // Within cooldown the identical request still auto-cancels.
    assert.deepEqual(await queue.confirmDetailed("Title", detail), { allowed: false, reason: "cancel-cooldown" });
    // After expiry, an unrelated enqueue prunes the stale entry
    // instead of retaining it until the next cancel.
    now = 5000;
    await queue.confirmDetailed("Other", "unrelated");
    assert.ok(![...queue.recentCancels.keys()].includes(retained[0]), "expired entry pruned on enqueue");
});

test("cachedCall: isFailure throwing returns the value uncached instead of caching a rejection", async () => {
    let calls = 0;
    const call = createCachedCall(async () => ++calls, {
        successTtlMs: 60_000,
        failureCooldownMs: 60_000,
        isFailure: () => {
            throw new Error("classifier boom");
        },
    });
    assert.equal(await call(), 1, "fetched value is returned, not lost to the classifier throw");
    assert.equal(await call(), 2, "unclassifiable result is not cached as success or failure");
});

test("sysinfo: process modal full list and poll views share one processes() execution", async () => {
    const executed = [];
    const raw = {
        all: 2,
        list: [
            { pid: 1, name: "a", user: "u", cpu: 5, mem: 1, state: "running", started: "now", command: "secret" },
            { pid: 2, name: "b", user: "u", cpu: 1, mem: 2, state: "sleeping", started: "now", command: "secret" },
        ],
    };
    const svc = new SysinfoService(() => {}, {
        log: { info: () => {}, warn: () => {}, error: () => {} },
        execute: async (type) => {
            executed.push(type);
            return raw;
        },
    });
    try {
        const full = await svc.call("processes");
        assert.equal(full.list.length, 2);
        assert.equal(full.list[0].command, undefined, "full view stays trimmed");
        const top = await svc.call("processesTop");
        assert.equal(top.list[0].name, "a");
        const count = await svc.call("processesCount");
        assert.equal(count.all, 2);
        assert.equal(executed.length, 1, `one enumeration serves modal + views, got: ${executed}`);
    } finally {
        svc.dispose();
    }
});

test("sysinfo: views requested while the modal enumeration is in flight share it", async () => {
    const executed = [];
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    const raw = { all: 1, list: [{ pid: 1, name: "a", user: "u", cpu: 5, mem: 1, state: "running", started: "now" }] };
    const svc = new SysinfoService(() => {}, {
        log: { info: () => {}, warn: () => {}, error: () => {} },
        execute: async (type) => {
            executed.push(type);
            await gate;
            return raw;
        },
    });
    try {
        const modal = svc.call("processes");
        const top = svc.call("processesTop");
        release();
        assert.equal((await modal).list.length, 1);
        assert.equal((await top).list[0].name, "a");
        assert.equal(executed.length, 1, `in-flight enumeration shared, got: ${executed}`);
    } finally {
        svc.dispose();
    }
});
