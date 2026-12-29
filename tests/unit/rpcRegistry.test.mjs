import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
// rpcRegistry takes defineRPC by injection (boot passes
// BrowserView.defineRPC), so it loads under plain Bun; the fake
// below captures the config createMainRPC wires up.
let lastConfig = null;
const sentPushes = [];
function fakeDefineRPC(config) {
    lastConfig = config;
    return {
        send: {
            edexPush: (payload) => {
                sentPushes.push(payload);
            },
        },
    };
}

const {
    registerInvoke,
    registerSend,
    dispatchInvoke,
    dispatchSend,
    createMainRPC,
    pushToRenderer,
    setPushHandler,
} = require("../../src/main/rpcRegistry.ts");

test("dispatchInvoke routes by namespace and method with args", async () => {
    registerInvoke("test", "add", (a, b) => a + b);
    assert.equal(await dispatchInvoke({ ns: "test", method: "add", args: [2, 3] }), 5);
});

test("dispatchInvoke awaits async handlers", async () => {
    registerInvoke("test", "later", async (value) => value * 2);
    assert.equal(await dispatchInvoke({ ns: "test", method: "later", args: [21] }), 42);
});

test("dispatchSend routes fire-and-forget handlers", () => {
    const seen = [];
    registerSend("test", "note", (value) => seen.push(value));
    dispatchSend({ ns: "test", method: "note", args: ["hello"] });
    assert.deepEqual(seen, ["hello"]);
});

test("unknown namespace/method is rejected, not dispatched", async () => {
    await assert.rejects(dispatchInvoke({ ns: "nope", method: "add", args: [] }), /unknown method/);
    await assert.rejects(dispatchInvoke({ ns: "test", method: "nope", args: [] }), /unknown method/);
    assert.throws(() => dispatchSend({ ns: "test", method: "add", args: [] }), /unknown method/);
});

test("malformed envelopes are rejected", async () => {
    await assert.rejects(dispatchInvoke(null), /malformed envelope/);
    await assert.rejects(dispatchInvoke({ ns: "test", method: "add", args: "nope" }), /malformed envelope/);
    assert.throws(() => dispatchSend({ ns: 1, method: "note", args: [] }), /malformed envelope/);
});

test("payload caps from ipcGuard apply to envelope args", async () => {
    registerInvoke("test", "echo", (value) => value);
    // args cap: 8
    await assert.rejects(
        dispatchInvoke({ ns: "test", method: "echo", args: [1, 2, 3, 4, 5, 6, 7, 8, 9] }),
        /too many arguments/
    );
    // depth cap: 8
    const deep = {};
    let cursor = deep;
    for (let i = 0; i < 12; i++) {
        cursor.next = {};
        cursor = cursor.next;
    }
    await assert.rejects(dispatchInvoke({ ns: "test", method: "echo", args: [deep] }), /too deeply nested/);
    // array cap: 20000 (matches listDir/matchIcons, see ipcGuard)
    await assert.rejects(
        dispatchInvoke({ ns: "test", method: "echo", args: [new Array(20001).fill(0)] }),
        /array too large/
    );
    // object keys cap: 1000
    const wide = {};
    for (let i = 0; i < 1001; i++) wide[`k${i}`] = i;
    await assert.rejects(dispatchInvoke({ ns: "test", method: "echo", args: [wide] }), /object too large/);
    // string cap: 10MiB
    await assert.rejects(
        dispatchInvoke({ ns: "test", method: "echo", args: ["x".repeat(10 * 1024 * 1024 + 1)] }),
        /string too large/
    );
});

test("duplicate registration throws", () => {
    assert.throws(() => registerInvoke("test", "add", () => 0), /already registered/);
    assert.throws(() => registerSend("test", "note", () => {}), /already registered/);
});

test("createMainRPC wires envelopes and pushToRenderer", async () => {
    setPushHandler(null);
    assert.equal(pushToRenderer("edex:window:resize", [800, 600]), false);

    createMainRPC(fakeDefineRPC);
    assert.equal(lastConfig.maxRequestTime, Infinity);
    assert.equal(await lastConfig.handlers.requests.edexInvoke({ ns: "test", method: "add", args: [1, 2] }), 3);
    // send-side validation failures are swallowed with a warning,
    // matching the old ipcGuard `on` behavior
    lastConfig.handlers.messages.edexSend({ ns: "nope", method: "nope", args: [] });

    // Electrobun's send settles asynchronously; the verdict is a
    // promise resolving true on delivery.
    assert.equal(await pushToRenderer("terminal_channel-3000", "New cwd", "/home"), true);
    assert.deepEqual(sentPushes, [{ channel: "terminal_channel-3000", args: ["New cwd", "/home"] }]);
});
