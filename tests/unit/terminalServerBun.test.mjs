import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import os from "node:os";

const require = createRequire(import.meta.url);
const { TerminalServer } = require("../../src/main/terminalServer.ts");
const { findFreePort } = require("../../src/lib/portProbe.ts");
import { waitFor } from "./waitFor.mjs";

// These drive a real bash PTY (stty, SIGHUP): POSIX only. The
// win32 terminal branches are covered in crossPlatformRuntime.test.mjs.
const posixOnly = { skip: process.platform === "win32" ? "win32: real bash PTY (stty, SIGHUP) is POSIX only" : false };

async function makeServer() {
    const port = await findFreePort(31000 + Math.floor(Math.random() * 2000));
    const pushes = [];
    const server = new TerminalServer({
        shell: process.platform === "win32" ? "powershell.exe" : "bash",
        params: ["--norc", "-i"],
        cwd: os.tmpdir(),
        env: { ...process.env, TERM: "xterm-256color", PS1: "PROMPT> " },
        port,
        onPush: (channel, ...args) => pushes.push([channel, ...args]),
    });
    await server.whenListening;
    return { server, pushes };
}

function connect(server, token = server.token) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${server.port}`, ["edex-terminal", token]);
        const chunks = [];
        ws.addEventListener("message", (e) => chunks.push(String(e.data)));
        ws.addEventListener("open", () => resolve({ ws, text: () => chunks.join("") }));
        ws.addEventListener("error", () => reject(new Error("ws error")));
    });
}

test("echo roundtrip over Bun.Terminal + ws", posixOnly, async () => {
    const { server } = await makeServer();
    try {
        const { ws, text } = await connect(server);
        // Shell spawns on first Resize (prompt prints once, at size).
        server.handleRendererMessage(["Resize", "100", "030"]);
        assert.ok(server.pid > 0);
        ws.send("echo hello-bun-pty\n");
        await waitFor(() => text().includes("hello-bun-pty"), "pty echo");
        ws.close();
    } finally {
        server.close();
    }
});

test("wrong token is rejected", posixOnly, async () => {
    const { server } = await makeServer();
    try {
        await assert.rejects(connect(server, "0".repeat(64)));
    } finally {
        server.close();
    }
});

test("resize reaches the shell", posixOnly, async () => {
    const { server } = await makeServer();
    try {
        const { ws, text } = await connect(server);
        server.handleRendererMessage(["Renderer startup"]);
        server.handleRendererMessage(["Resize", "100", "030"]);
        ws.send("stty size\n");
        await waitFor(() => text().includes("30 100"), "pty resize");
        ws.close();
    } finally {
        server.close();
    }
});

test("kill fires onclosed and close is idempotent", posixOnly, async () => {
    const { server } = await makeServer();
    const closed = new Promise((resolve) => {
        server.onclosed = (code, signal) => resolve([code, signal]);
    });
    const { ws } = await connect(server);
    server.kill();
    const [code, signal] = await closed;
    assert.equal(typeof code, "number");
    assert.equal(signal, 1); // SIGHUP
    ws.close();
    server.close();
    server.close();
});

test("chunk rescued by a failed send is resent in order on the next flush", async () => {
    // A send returning 0/throwing while connected parks the chunk in _earlyBuffer; it must ride the next flush
    // ahead of newer output, not wait for a reconnect or invert against later rescued chunks.
    for (const failMode of ["zero", "throw"]) {
        const { server } = await makeServer();
        try {
            const sent = [];
            let failing = true;
            server._client = {
                bufferedAmount: 0,
                close() {},
                send(data) {
                    if (failing) {
                        if (failMode === "throw") throw new Error("socket closing");
                        return 0;
                    }
                    sent.push(data);
                    return data.length;
                },
            };
            server._emitText("first-");
            server._flushOutput();
            assert.deepEqual(sent, []);
            assert.equal(String(server._earlyBuffer), "first-");
            // A second failed flush must keep first before second.
            server._emitText("second-");
            server._flushOutput();
            assert.deepEqual(sent, []);
            failing = false;
            server._emitText("third");
            server._flushOutput();
            assert.deepEqual(sent, ["first-second-third"]);
            assert.equal(String(server._earlyBuffer), "");
        } finally {
            server.close();
        }
    }
});

test("bind conflict rejects whenListening with EADDRINUSE", posixOnly, async () => {
    const { server } = await makeServer();
    const dup = new TerminalServer({
        shell: "bash",
        params: ["--norc", "-i"],
        cwd: os.tmpdir(),
        env: { ...process.env },
        port: server.port,
        onPush: () => {},
    });
    try {
        await assert.rejects(dup.whenListening, (err) => err.code === "EADDRINUSE");
    } finally {
        dup.close();
        server.close();
    }
});
