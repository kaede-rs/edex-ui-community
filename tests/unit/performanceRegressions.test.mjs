// Performance/robustness regressions: terminal leading-edge
// flush + queued-input cap, lsof/ps probes, fileBytes handle
// identity, file-icons loader separation, sysinfo view memo,
// electrobun config minify/postBuild gating.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createManualTimers } from "./waitFor.mjs";
import { trySymlink, tmpDir } from "./fsHelpers.mjs";

const require = createRequire(import.meta.url);
const { TerminalServer, lsofPath } = require("../../src/main/terminalServer.ts");
const { findFreePort } = require("../../src/lib/portProbe.ts");
const { registerFileBytes, registerMediaFile, fontsBaseUrl } = require("../../src/main/fileBytesServer.ts");
const { createFileIconsLoader } = require("../../src/lib/fileIconsLoader.ts");
const { SysinfoService } = require("../../src/main/sysinfo.ts");

async function makeServer(timers) {
    const port = await findFreePort(37000 + Math.floor(Math.random() * 2000));
    const server = new TerminalServer({
        // Stock shell per platform: bash may not exist on Windows.
        shell: process.platform === "win32" ? "powershell.exe" : "bash",
        params: process.platform === "win32" ? ["-NoLogo"] : ["--norc", "-i"],
        cwd: os.tmpdir(),
        env: { ...process.env, TERM: "xterm-256color" },
        port,
        onPush: () => {},
        ...(timers ? { now: timers.now, scheduleFlush: timers.scheduleFlush } : {}),
    });
    await server.whenListening;
    return server;
}

function fakeClient(server) {
    const sent = [];
    server._client = {
        bufferedAmount: 0,
        close() {},
        send(data) {
            sent.push(data);
            return data.length;
        },
    };
    return sent;
}

test(
    "terminal flush is leading-edge: isolated echo sends at once, burst coalesces in order",
    { timeout: 60000 },
    async () => {
        const timers = createManualTimers();
        const server = await makeServer(timers);
        try {
            const sent = fakeClient(server);
            server._emitText("echo");
            assert.deepEqual(sent, ["echo"], "isolated chunk must not wait out the 8ms window");
            // Inside the window (manual clock frozen): coalesced
            // into one later frame, however long the host stalls.
            server._emitText("a");
            server._emitText("b");
            server._emitText("c");
            assert.deepEqual(sent, ["echo"], "burst inside the window is held");
            assert.deepEqual(timers.pendingDelays(), [8], "coalesce timer armed for the window remainder");
            timers.runAll();
            assert.deepEqual(sent, ["echo", "abc"], "order preserved");
            // After the window, the next chunk is leading-edge again.
            timers.advance(100);
            server._emitText("again");
            assert.deepEqual(sent, ["echo", "abc", "again"]);
            // 64KiB still flushes immediately even inside the window.
            server._emitText("x".repeat(64 * 1024));
            assert.equal(sent.length, 4);
            assert.equal(sent[3].length, 64 * 1024);
        } finally {
            server.close();
        }
    }
);

test("terminal pre-spawn queued input is capped drop-oldest", async () => {
    const server = await makeServer();
    try {
        server.write("a".repeat(200 * 1024));
        server.write("b".repeat(200 * 1024));
        assert.ok(server._queuedInput.length <= 256 * 1024, `queue bounded, got ${server._queuedInput.length}`);
        assert.ok(String(server._queuedInput).endsWith("b".repeat(1024)), "newest input kept");
        // One oversized frame alone cannot exceed the cap, and a
        // split surrogate pair at the cut is dropped, not fed.
        server.write("😀".repeat(200 * 1024));
        assert.ok(server._queuedInput.length <= 256 * 1024);
        assert.ok(!/^[\uDC00-\uDFFF]/.test(String(server._queuedInput)), "no orphaned low surrogate");
    } finally {
        server.close();
    }
});

test("terminal early buffer stays bounded under pre-connect flood", async () => {
    const server = await makeServer();
    try {
        const chunk = "e".repeat(8192) + "\n";
        for (let i = 0; i < 200; i++) server._emitText(chunk);
        // Cap + trim slack + one chunk is the bound.
        assert.ok(server._earlyBuffer.length <= 256 * 1024 + 64 * 1024 + chunk.length);
        assert.ok(String(server._earlyBuffer).endsWith(chunk), "tail preserved");
    } finally {
        server.close();
    }
});

test("lsofPath prefers the stock absolute path, falls back to PATH lookup", () => {
    assert.equal(
        lsofPath(() => true),
        "/usr/sbin/lsof"
    );
    assert.equal(
        lsofPath(() => false),
        "lsof"
    );
});

test(
    "tty process probe returns a name via ps -g or the -p fallback",
    { skip: process.platform !== "linux" && process.platform !== "darwin" ? "needs ps (linux/darwin only)" : false },
    async () => {
        const server = await makeServer();
        try {
            // Our own pid is not a process-group leader in the test
            // runner, so this exercises the empty/-g fallback path on
            // at least one of the two ps dialects.
            server._proc = { pid: process.pid };
            const proc = await server._getTtyProcess();
            assert.equal(typeof proc, "string");
            assert.ok(proc.length > 0, "process name resolved");
        } finally {
            server._proc = null;
            server.close();
        }
    }
);

test("fileBytes serves the checked inode: swap after register is refused, range is exact", async (t) => {
    const dir = tmpDir("edex-perf-bytes-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "doc.bin");
    const data = crypto.randomBytes(600 * 1024);
    fs.writeFileSync(file, data);
    const stat = fs.statSync(file);
    const identity = { dev: stat.dev, ino: stat.ino, nlink: stat.nlink };

    // Whole file streams byte-identical across chunk boundaries.
    const marker = registerFileBytes(file, stat.size, 1024 * 1024, identity);
    const res = await fetch(marker.__edexBytesUrl);
    assert.equal(res.status, 200);
    const got = Buffer.from(await res.arrayBuffer());
    assert.equal(
        crypto.createHash("sha256").update(got).digest("hex"),
        crypto.createHash("sha256").update(data).digest("hex")
    );

    // Media range + suffix range read the same handle slice.
    const media = registerMediaFile(file, "video/mp4", identity);
    const ranged = await fetch(media, { headers: { range: "bytes=1000-1999" } });
    assert.equal(ranged.status, 206);
    assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), data.subarray(1000, 2000));
    const suffix = await fetch(media, { headers: { range: "bytes=-500" } });
    assert.equal(suffix.status, 206);
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), data.subarray(data.length - 500));
    const bad = await fetch(media, { headers: { range: `bytes=${data.length + 10}-` } });
    assert.equal(bad.status, 416);
    await bad.text();

    // Swap the path for a different inode after registration:
    // identity is checked on the opened handle, so this is 410,
    // never the swapped bytes.
    const other = path.join(dir, "other.bin");
    fs.writeFileSync(other, "swapped");
    fs.renameSync(other, file);
    const swappedMarker = registerFileBytes(file, stat.size, 1024 * 1024, identity);
    assert.equal((await fetch(swappedMarker.__edexBytesUrl)).status, 410);
    assert.equal((await fetch(media)).status, 410);
});

test("fileBytes fonts route serves the font and refuses a symlink escape", async (t) => {
    const dir = tmpDir("edex-perf-fonts-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, "test.woff2"), "font-bytes");
    const outside = path.join(os.tmpdir(), `edex-perf-outside-${process.pid}.woff2`);
    fs.writeFileSync(outside, "outside");
    t.after(() => fs.rmSync(outside, { force: true }));
    const base = fontsBaseUrl(dir);
    const ok = await fetch(`${base}/test.woff2`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "font-bytes");
    // Symlink creation needs privilege on Windows without
    // Developer Mode; the escape assertion only runs where the
    // link could actually be created.
    if (!trySymlink(outside, path.join(dir, "escape.woff2")))
        return t.skip("symlink creation needs privilege; escape assertion not run");
    assert.equal((await fetch(`${base}/escape.woff2`)).status, 404);
});

test("file-icons loader: getIcons half never loads the matcher, and vice versa", async (t) => {
    const dir = tmpDir("edex-perf-icons-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "misc"));
    fs.mkdirSync(path.join(dir, "icons"));
    fs.writeFileSync(
        path.join(dir, "icons", "file-icons.json"),
        JSON.stringify({ "file-text": { width: 10, height: 10, svg: "<path/>" } })
    );
    // No matcher file at all: icons still load, matcher untouched.
    const loader = createFileIconsLoader(dir);
    assert.ok(loader.loadFileIcons()["file-text"]);
    assert.equal(loader.matchIcon, null, "matcher not loaded by the icons half");
    assert.throws(() => loader.loadMatchIcon(), /Cannot find module|MODULE_NOT_FOUND/);
    assert.equal(loader.matchIcon, null, "failed matcher load does not latch");
    fs.writeFileSync(
        path.join(dir, "misc", "file-icons-match.js"),
        "module.exports = (name) => (name.endsWith('.txt') ? 'file-text' : undefined);\n"
    );
    assert.equal(loader.loadMatchIcon()("a.txt"), "file-text");
});

test("sysinfo process views are memoized per cached value", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
        pid: i + 1,
        name: `proc${i % 10}`,
        cpu: i % 50,
        mem: i % 20,
        user: "u",
        state: "running",
        started: "2026-01-01",
        command: "secret-argv",
    }));
    const svc = new SysinfoService(() => {}, { execute: async () => ({ all: rows.length, list: rows }) });
    try {
        const top1 = await svc.call("processesTop");
        const top2 = await svc.call("processesTop");
        assert.equal(top1, top2, "cache hit returns the memoized view, no re-sort");
        const agg1 = await svc.call("processesAggTop");
        const agg2 = await svc.call("processesAggTop");
        assert.equal(agg1, agg2);
        assert.equal(top1.list.length, 25);
        assert.ok(!("command" in top1.list[0]), "argv still dropped");
        // Aggregation sums same-name rows.
        const proc0 = agg1.list.find((row) => row.name === "proc0");
        const expectedCpu = rows.filter((row) => row.name === "proc0").reduce((sum, row) => sum + row.cpu, 0);
        assert.equal(proc0.cpu, expectedCpu);
    } finally {
        svc.dispose();
    }
});

test("electrobun config: minify explicit, postBuild only on Linux hosts", async () => {
    const config = (await import("../../electrobun.config.ts")).default;
    assert.equal(config.build.bun.minify, true);
    if (process.platform === "linux") {
        assert.equal(config.scripts.postBuild, "tools/prune-cef-duplicates.ts");
    } else {
        assert.equal(config.scripts.postBuild, undefined);
    }
});
