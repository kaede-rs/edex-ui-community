// Grill round 5 (main/lib): terminal ack fallthrough and the
// Windows instance-lock heartbeat.
//
// Ack: a well-formed ack frame whose count exceeds the unacked
// window (genuine renderer ack landing after the ack-timeout
// reset zeroed the window) used to parse as "not an ack" and
// fall through to write(), typing "\0edex-ack:N" into the shell.
// Ack-shaped frames must be consumed with no credit instead.
//
// Heartbeat: touchHeartbeat opened the lock O_RDONLY and called
// futimesSync on that fd. On Windows futimes is SetFileTime,
// which requires FILE_WRITE_ATTRIBUTES on the handle; a
// read-only handle never has it, so the heartbeat silently
// never refreshed and a live holder read as stale/recycled
// after 120s. The open must be O_RDWR (GENERIC_WRITE carries
// FILE_WRITE_ATTRIBUTES). Linux cannot reproduce the failure,
// so the flags are captured through the fileOps seam.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { tmpDir as makeTmpDir } from "./fsHelpers.mjs";
import { waitFor } from "./waitFor.mjs";

const require = createRequire(import.meta.url);
const { parseTerminalAck, TerminalServer } = require("../../src/main/terminalServer.ts");
const { acquireInstanceLock } = require("../../src/lib/instanceLock.ts");

const TEST_TIMEOUT = { timeout: 60000 };

test("parseTerminalAck: ack-shaped excess is consumed with no credit, not input", () => {
    assert.equal(parseTerminalAck("\0edex-ack:65536", 1024 * 1024), 65536);
    // Post-timeout-reset genuine ack: window already zeroed.
    assert.equal(parseTerminalAck("\0edex-ack:1048576", 0), 0);
    // Excess over a partly-acked window: no credit, still consumed.
    assert.equal(parseTerminalAck("\0edex-ack:999999999", 1024), 0);
    // Count too large to be a safe integer is still ack-shaped.
    assert.equal(parseTerminalAck(`\0edex-ack:${"9".repeat(40)}`, 1024), 0);
    // Not ack-shaped: terminal input, unchanged.
    assert.equal(parseTerminalAck("\0edex-ack:5\nrm -rf x", 1024), null);
    assert.equal(parseTerminalAck("\0edex-ack:007", 1024), null);
    assert.equal(parseTerminalAck("\0edex-ack:0", 1024), null);
    assert.equal(parseTerminalAck("hello", 1024), null);
});

test("terminal ws: excess ack frame never reaches shell input", TEST_TIMEOUT, async () => {
    const server = new TerminalServer({
        shell: "bash",
        params: ["--norc", "-i"],
        cwd: "/tmp",
        env: { ...process.env, TERM: "xterm-256color" },
        port: 0,
        onPush: () => {},
    });
    await server.whenListening;
    // No shell spawn; capture what the message handler would
    // write to the PTY.
    server._ttyExited = true;
    const inputs = [];
    server.write = (text) => inputs.push(text);
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`, ["edex-terminal", server.token]);
    try {
        await new Promise((resolve, reject) => {
            ws.addEventListener("open", resolve);
            ws.addEventListener("error", () => reject(new Error("ws error")));
        });
        await waitFor(() => server._client, "client registered");
        server._unackedChars = 0; // ack-timeout reset already fired
        ws.send("\0edex-ack:1048576"); // genuine ack, now excess
        server._unackedChars = 1024;
        ws.send("\0edex-ack:999999999"); // excess over live window
        ws.send("hello");
        await waitFor(() => inputs.includes("hello"), "marker input delivered");
        assert.deepEqual(inputs, ["hello"], "ack frames consumed, only real input written");
        assert.equal(server._unackedChars, 1024, "excess ack granted no credit");
    } finally {
        ws.close();
        server.close();
    }
});

test("instanceLock: heartbeat opens the lock read-write so futimes works on Windows", TEST_TIMEOUT, async () => {
    const dir = makeTmpDir("edex-lock-heartbeat-flags-");
    const lockFile = path.join(dir, ".instance.lock");
    const opens = [];
    const lock = await acquireInstanceLock(dir, {
        fileOps: {
            openSync: (file, flags) => {
                opens.push({ file, flags });
                return fs.openSync(file, flags);
            },
        },
    });
    assert.ok(lock);
    try {
        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(lockFile, old, old);
        // A focus request triggers touchHeartbeat in the watcher.
        let focused;
        const focusedPromise = new Promise((resolve) => {
            focused = resolve;
        });
        lock.onFocusRequest(focused);
        fs.writeFileSync(path.join(dir, ".instance.focus"), String(Date.now()));
        await Promise.race([focusedPromise, new Promise((resolve) => setTimeout(resolve, 3000))]);
        assert.ok(fs.statSync(lockFile).mtimeMs > old.getTime(), "own lock heartbeat refreshed");
        const heartbeatOpens = opens.filter((open) => open.file === lockFile);
        assert.ok(heartbeatOpens.length > 0, "heartbeat opened the lock through the seam");
        for (const open of heartbeatOpens) {
            // Access mode is the low two bits (O_RDONLY=0,
            // O_WRONLY=1, O_RDWR=2) on POSIX and Windows CRT.
            assert.equal(open.flags & 0b11, fs.constants.O_RDWR, "heartbeat fd must carry write access");
        }
    } finally {
        lock.release();
    }
});
