import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import os from "node:os";

const require = createRequire(import.meta.url);
const { TerminalServer } = require("../../src/main/terminalServer.ts");
import { waitFor } from "./waitFor.mjs";

// Real-PTY proof for the two platforms terminalServerBun.test.mjs
// cannot cover: it drives bash and skips win32 entirely, so a
// green Windows CI leg never proved a terminal actually opens
// there, and the macOS zsh login path was never spawned at all.
// Each test runs only on its own OS (skipped elsewhere, Linux
// included) and goes through TerminalServer with the app's
// default shape: empty params, so win32 gets no login flag and
// darwin zsh gets the server's --login. Neither test has run on
// real Windows/macOS hardware yet; first execution is the CI
// windows-2025 / macos-26 legs. All waits are condition polls
// (waitFor), never fixed sleeps: shell startup on a loaded
// runner is exactly what flakes.

async function makeServer(shell) {
    const pushes = [];
    const server = new TerminalServer({
        shell,
        params: [],
        cwd: os.tmpdir(),
        env: { ...process.env, TERM: "xterm-256color" },
        port: 0,
        onPush: (channel, ...args) => pushes.push([channel, ...args]),
    });
    await server.whenListening;
    return { server, pushes };
}

function connect(server) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${server.port}`, ["edex-terminal", server.token]);
        const chunks = [];
        ws.addEventListener("message", (e) => chunks.push(String(e.data)));
        ws.addEventListener("open", () => resolve({ ws, text: () => chunks.join("") }));
        ws.addEventListener("error", () => reject(new Error("ws error")));
    });
}

// Re-send the size query until the shell reports the new size:
// the resize reaches the PTY synchronously, but the shell only
// observes it when it next reads the console/tty size, and a
// single early query would report the old size forever.
async function waitForSize(ws, text, query, pattern, label) {
    const deadline = Date.now() + 30000;
    for (;;) {
        ws.send(query);
        try {
            await waitFor(() => pattern.test(text()), label, 2000);
            return;
        } catch (err) {
            if (Date.now() >= deadline) throw err;
        }
    }
}

test(
    "win32: powershell.exe PTY echo roundtrip, resize, kill",
    {
        skip: process.platform !== "win32" ? "win32 only: real ConPTY + powershell.exe" : false,
        // Covers the three sequential 30s waits below (echo,
        // resize, kill) plus shell startup: the runner default
        // would kill the test inside the first wait.
        timeout: 120000,
    },
    async () => {
        const { server } = await makeServer("powershell.exe");
        try {
            const { ws, text } = await connect(server);
            // Shell spawns on first Resize (prompt prints once, at size).
            server.handleRendererMessage(["Resize", "100", "030"]);
            assert.ok(server.pid > 0);
            // Computed marker: the contiguous string never appears
            // in the echoed input line, only in the output.
            ws.send("Write-Output ('hello-' + 'win-pty')\r");
            await waitFor(() => text().includes("hello-win-pty"), "powershell echo", 30000);
            server.handleRendererMessage(["Resize", "120", "040"]);
            await waitForSize(
                ws,
                text,
                'Write-Output "WIN=$($Host.UI.RawUI.WindowSize.Width)x$($Host.UI.RawUI.WindowSize.Height) ' +
                    'BUF=$($Host.UI.RawUI.BufferSize.Width)x$($Host.UI.RawUI.BufferSize.Height)"\r',
                /(WIN|BUF)=120x40/,
                "powershell resize"
            );
            let closed = null;
            server.onclosed = (code, signal) => {
                closed = [code, signal];
            };
            server.kill();
            await waitFor(() => closed !== null, "powershell kill onclosed", 30000);
            assert.equal(typeof closed[0], "number");
            ws.close();
        } finally {
            server.close();
        }
    }
);

test(
    "darwin: zsh login PTY echo roundtrip, resize, kill",
    {
        skip: process.platform !== "darwin" ? "darwin only: real PTY + /bin/zsh --login" : false,
        timeout: 120000,
    },
    async () => {
        const { server } = await makeServer("/bin/zsh");
        try {
            const { ws, text } = await connect(server);
            // Shell spawns on first Resize; empty params make the
            // server add --login for zsh, the app's default path.
            server.handleRendererMessage(["Resize", "100", "030"]);
            assert.ok(server.pid > 0);
            ws.send("echo hello-$((6*7))-zsh\n");
            await waitFor(() => text().includes("hello-42-zsh"), "zsh echo", 30000);
            server.handleRendererMessage(["Resize", "120", "040"]);
            await waitForSize(ws, text, "stty size\n", /40 120/, "zsh resize");
            let closed = null;
            server.onclosed = (code, signal) => {
                closed = [code, signal];
            };
            server.kill();
            await waitFor(() => closed !== null, "zsh kill onclosed", 30000);
            assert.equal(typeof closed[0], "number");
            ws.close();
        } finally {
            server.close();
        }
    }
);
