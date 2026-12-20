// Terminal output backpressure: trim slack (no 4MiB copy per
// chunk while stalled) and one-shot rescue retry after a failed
// send (no stall until next output, no infinite retry loop).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createManualTimers, waitFor } from "./waitFor.mjs";

const require = createRequire(import.meta.url);
const { TerminalServer } = require("../../src/main/terminalServer.ts");
const { findFreePort } = require("../../src/lib/portProbe.ts");

const TEST_TIMEOUT = { timeout: 60000 };

async function makeServer(timers) {
    const port = await findFreePort(37000 + Math.floor(Math.random() * 2000));
    const server = new TerminalServer({
        shell: "bash",
        params: ["--norc", "-i"],
        cwd: "/tmp",
        env: { ...process.env, TERM: "xterm-256color" },
        port,
        onPush: () => {},
        now: timers.now,
        scheduleFlush: timers.scheduleFlush,
    });
    await server.whenListening;
    return server;
}

test("backpressured buffer trims only after slack, keeping the newest bytes in order", TEST_TIMEOUT, async () => {
    const timers = createManualTimers();
    const server = await makeServer(timers);
    try {
        const sent = [];
        server._client = {
            bufferedAmount: 2 * 1024 * 1024, // stalled socket
            close() {},
            send(data) {
                sent.push(data);
                return data.length;
            },
        };
        const chunk = "x".repeat(64 * 1024);
        // 80 chunks = 5MiB: past the 4MiB cap but inside slack,
        // so nothing is trimmed yet (that is the amortization).
        for (let i = 0; i < 80; i++) server._emitText(chunk);
        assert.equal(server._outBuffer.length, 5 * 1024 * 1024);
        // One more chunk crosses cap + slack: trim back to cap,
        // newest bytes kept.
        server._emitText("TAIL");
        assert.equal(server._outBuffer.length, 4 * 1024 * 1024);
        assert.ok(String(server._outBuffer).endsWith("TAIL"));
        // Socket drains: the armed 16ms retry flushes in order,
        // sliced to the 1MiB ack window; each renderer ack admits
        // the next slice until the whole backlog is delivered.
        assert.deepEqual(timers.pendingDelays(), [16], "one backpressure retry armed");
        server._client.bufferedAmount = 0;
        timers.runAll();
        assert.equal(sent.length, 1, "first ack-window slice after drain");
        assert.equal(sent[0].length, 1024 * 1024, "slice bounded by ack window");
        while (server._outBuffer.length > 0) server._onAck(1024 * 1024);
        assert.equal(
            sent.reduce((sum, frame) => sum + frame.length, 0),
            4 * 1024 * 1024
        );
        assert.ok(sent.join("").endsWith("TAIL"));
    } finally {
        server.close();
    }
});

test("failed send rescues and retries once after 16ms, then stops", TEST_TIMEOUT, async () => {
    const timers = createManualTimers();
    const server = await makeServer(timers);
    try {
        let attempts = 0;
        let fail = true;
        const sent = [];
        server._client = {
            bufferedAmount: 0,
            close() {},
            send(data) {
                attempts++;
                if (fail) return 0; // dropped
                sent.push(data);
                return data.length;
            },
        };
        server._emitText("hello");
        assert.equal(attempts, 1, "leading-edge attempt");
        // The rescue retry fires without new output...
        assert.deepEqual(timers.pendingDelays(), [16], "one rescue retry armed");
        timers.runAll();
        assert.equal(attempts, 2, "one rescue retry");
        // ...and does not loop against the still-failing socket.
        assert.equal(timers.pendingCount, 0, "no infinite retry");
        // Socket recovers; next output flushes rescued bytes first.
        fail = false;
        timers.advance(100);
        server._emitText("world");
        assert.deepEqual(sent, ["helloworld"], "rescued chunk ahead of newer output");
    } finally {
        server.close();
    }
});

test("throwing send rescues the same way and the retry delivers", TEST_TIMEOUT, async () => {
    const timers = createManualTimers();
    const server = await makeServer(timers);
    try {
        let attempts = 0;
        const sent = [];
        server._client = {
            bufferedAmount: 0,
            close() {},
            send(data) {
                attempts++;
                if (attempts === 1) throw new Error("socket gone");
                sent.push(data);
                return data.length;
            },
        };
        server._emitText("rescue-me");
        assert.equal(attempts, 1);
        assert.deepEqual(timers.pendingDelays(), [16], "one rescue retry armed");
        timers.runAll();
        assert.equal(sent.length, 1, "retry delivers rescued chunk");
        assert.deepEqual(sent, ["rescue-me"]);
    } finally {
        server.close();
    }
});

test("backpressure-held output flushes on reconnect without new output", TEST_TIMEOUT, async () => {
    const timers = createManualTimers();
    const server = await makeServer(timers);
    // No shell spawn: its prompt output would mask a stranded buffer.
    server._ttyExited = true;
    const connect = () =>
        new Promise((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${server.port}`, ["edex-terminal", server.token]);
            const chunks = [];
            ws.addEventListener("message", (e) => chunks.push(String(e.data)));
            ws.addEventListener("open", () => resolve({ ws, text: () => chunks.join("") }));
            ws.addEventListener("error", () => reject(new Error("ws error")));
        });
    try {
        const first = await connect();
        await waitFor(() => server._client, "first client registered");
        const realClient = server._client;
        // Stall the socket so output is held in _outBuffer, then
        // disconnect before it drains.
        server._client = { bufferedAmount: 2 * 1024 * 1024, close() {}, send: () => 0 };
        server._emitText("held-while-stalled");
        assert.equal(String(server._outBuffer), "held-while-stalled");
        server._client = realClient;
        first.ws.close();
        await waitFor(() => server._client === null, "disconnect registered");
        // Reconnect (fresh token after rotation): held bytes must
        // arrive on open, not wait for the next shell output.
        const second = await connect();
        await waitFor(() => second.text().includes("held-while-stalled"), "held output flushed on reconnect");
        second.ws.close();
    } finally {
        server.close();
    }
});

test("backpressure trim does not start mid-ANSI-escape", TEST_TIMEOUT, async () => {
    const timers = createManualTimers();
    const server = await makeServer(timers);
    try {
        server._client = { bufferedAmount: 2 * 1024 * 1024, close() {}, send: () => 0 };
        const cap = 4 * 1024 * 1024;
        const slack = 1024 * 1024;
        // Tail slice lands on "[31m" (escape split across the cut);
        // trim must drop through the newline, like the early buffer.
        const suffix = "[31mRED\n" + "z".repeat(cap - "[31mRED\n".length);
        server._emitText("a".repeat(slack) + "\x1b" + suffix);
        assert.ok(String(server._outBuffer).startsWith("z"), "trimmed buffer starts at a line boundary");
        assert.ok(!String(server._outBuffer).includes("[31m"), "no partial escape fragment");
        assert.ok(String(server._outBuffer).endsWith("z"));
    } finally {
        server.close();
    }
});

test("chunk-list buffers preserve order and trim across chunk boundaries", TEST_TIMEOUT, async () => {
    const timers = createManualTimers();
    const server = await makeServer(timers);
    try {
        // Early buffer: numbered lines in small chunks past the cap;
        // the retained tail is a contiguous suffix starting at a
        // line boundary, however the chunks were split.
        for (let i = 0; i < 4000; i++) server._emitText(`line-${i}\n`);
        const early = String(server._earlyBuffer);
        assert.ok(early.length <= 256 * 1024 + 64 * 1024);
        assert.match(early, /^line-\d+\n/, "starts at a line boundary");
        assert.ok(early.endsWith("line-3999\n"), "newest lines kept");
        const firstKept = Number(early.match(/^line-(\d+)\n/)[1]);
        assert.ok(early.includes(`line-${firstKept + 1}\nline-${firstKept + 2}\n`), "no gaps or reordering");

        // Out buffer: many small held chunks flush as one ordered frame.
        const sent = [];
        server._client = {
            bufferedAmount: 2 * 1024 * 1024,
            close() {},
            send(data) {
                sent.push(data);
                return data.length;
            },
        };
        server._earlyBuffer.clear();
        let expected = "";
        for (let i = 0; i < 500; i++) {
            const piece = `<${i}>`;
            expected += piece;
            server._emitText(piece);
        }
        server._client.bufferedAmount = 0;
        timers.runAll();
        assert.equal(sent.join(""), expected, "held chunks keep exact order");
    } finally {
        server.close();
    }
});

test("ack window holds output past 1MiB unacked; ack and timeout both release it", TEST_TIMEOUT, async () => {
    const timers = createManualTimers();
    const server = await makeServer(timers);
    try {
        const sent = [];
        server._client = {
            bufferedAmount: 0,
            close() {},
            send(data) {
                sent.push(data);
                return data.length;
            },
        };
        // 2MiB burst with no acks: only the first 1MiB goes out,
        // the rest stays in the (capped) out buffer, not xterm.
        server._emitText("y".repeat(2 * 1024 * 1024));
        assert.equal(
            sent.reduce((sum, frame) => sum + frame.length, 0),
            1024 * 1024
        );
        assert.equal(server._outBuffer.length, 1024 * 1024, "remainder held server-side");
        timers.runAll();
        assert.equal(sent.length, 1, "retry holds while ack window is full");
        // Renderer acks the parsed slice: the held slice flushes.
        server._onAck(1024 * 1024);
        assert.equal(
            sent.reduce((sum, frame) => sum + frame.length, 0),
            2 * 1024 * 1024
        );
        assert.equal(server._outBuffer.length, 0);
        server._onAck(1024 * 1024);
        // No ack ever again: after the timeout the window resets
        // instead of stalling output forever.
        server._emitText("z".repeat(2 * 1024 * 1024));
        assert.equal(server._outBuffer.length, 1024 * 1024, "second burst held at window");
        timers.advance(3001);
        timers.runAll();
        assert.equal(server._outBuffer.length, 0, "ack timeout released held output");
    } finally {
        server.close();
    }
});

test("ack-window slice never splits a surrogate pair", TEST_TIMEOUT, async () => {
    const timers = createManualTimers();
    const server = await makeServer(timers);
    try {
        const sent = [];
        server._client = {
            bufferedAmount: 0,
            close() {},
            send(data) {
                sent.push(data);
                return data.length;
            },
        };
        // Emoji straddles the 1MiB window edge: the high half is
        // held for the next slice, not sent as a replacement char.
        const original = "x".repeat(1024 * 1024 - 1) + "😀" + "y".repeat(1024);
        server._emitText(original);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].length, 1024 * 1024 - 1, "slice stops before the pair");
        assert.ok(!/[\uD800-\uDBFF]$/.test(sent[0]), "no lone high surrogate sent");
        server._onAck(sent[0].length);
        assert.equal(sent.join(""), original, "pair delivered intact in the next slice");
        assert.ok(!sent.join("").includes("\uFFFD"), "no replacement chars");
        server._onAck(1024 * 1024);
        // Same edge with the pair split across buffered chunks
        // (high half ends one chunk, low half starts the next).
        sent.length = 0;
        server._client.bufferedAmount = 2 * 1024 * 1024;
        server._emitText("x".repeat(1024 * 1024 - 1) + "\uD83D");
        server._emitText("\uDE00" + "y".repeat(1024));
        server._client.bufferedAmount = 0;
        timers.runAll();
        assert.equal(sent[0].length, 1024 * 1024 - 1, "chunk-boundary pair also held back");
        server._onAck(sent[0].length);
        assert.ok(sent.join("").includes("😀"), "chunk-boundary pair delivered intact");
        server._onAck(1024 * 1024);
        sent.length = 0;
        // A 1-char window left takes the whole pair instead of
        // sending an empty frame and stalling.
        sent.length = 0;
        server._unackedChars = 1024 * 1024 - 1;
        server._emitText("😀" + "z".repeat(70 * 1024));
        assert.equal(sent[0], "😀", "pair exceeds the 1-char window whole");
    } finally {
        server.close();
    }
});

test("ack-window slice over many small chunks delivers exact bytes in order", TEST_TIMEOUT, async () => {
    const timers = createManualTimers();
    const server = await makeServer(timers);
    try {
        const sent = [];
        server._client = {
            bufferedAmount: 2 * 1024 * 1024, // held while chunks pile up
            close() {},
            send(data) {
                sent.push(data);
                return data.length;
            },
        };
        // 20000 x 64B chunks: the first 1MiB takeHead walks 16384
        // parts (the old shift() loop memmoved the array per part).
        const chunks = Array.from({ length: 20000 }, (_, i) => String(i).padStart(64, "0"));
        for (const chunk of chunks) server._emitText(chunk);
        server._client.bufferedAmount = 0;
        timers.runAll();
        while (server._outBuffer.length > 0) server._onAck(1024 * 1024);
        assert.ok(sent.every((frame) => frame.length <= 1024 * 1024));
        assert.equal(sent.join(""), chunks.join(""));
    } finally {
        server.close();
    }
});
