// Main/bridge recovery + gates: terminal rescue retention,
// extra-terminal slot release/reap, instanceLock watcher
// defence, GeoIP-gated networkConnections polling, stock-shell
// absolute candidates, getIcons sanitising, clipboard read gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { invoke, makeBridgeCtx } from "./bridgeHelpers.mjs";
import { tmpDir } from "./fsHelpers.mjs";
import { sleep, waitFor } from "./waitFor.mjs";

const require = createRequire(import.meta.url);
const { TerminalServer, terminalSpawnAttempts, terminalFallbackShell } = require("../../src/main/terminalServer.ts");
const { registerTerminalSpawn, terminalRegistry } = require("../../src/bridge/terminal.ts");
const { registerAssetsBridge } = require("../../src/bridge/assets.ts");
const { resetRPCRegistry } = require("../../src/main/rpcRegistry.ts");
const { acquireInstanceLock } = require("../../src/lib/instanceLock.ts");
const { defaultShell, stockShellCandidates } = require("../../src/lib/bootDefaults.ts");
const { SI_POLL_SCHEDULE, duePollEntries } = require("../../src/lib/siPollSchedule.ts");
const { SysinfoService } = require("../../src/main/sysinfo.ts");
const { createClipboardReadGate } = require("../../src/lib/clipboardGate.ts");

test("rescue: a failed 1MiB send is retained whole, not trimmed to the early cap", async () => {
    const server = new TerminalServer({
        shell: "/bin/sh",
        params: [],
        cwd: os.tmpdir(),
        env: { ...process.env },
        port: 0,
        onPush: () => {},
    });
    try {
        await server.whenListening;
        server._client = {
            bufferedAmount: 0,
            close() {},
            send() {
                return 0;
            },
        };
        const chunk = "H" + "x".repeat(1024 * 1024 - 2) + "T";
        server._emitText(chunk);
        server._flushOutput();
        // Out-buffer-cap retention: the whole rescued chunk stays,
        // head included (the old early-cap trim kept only ~256KiB).
        assert.equal(server._earlyBuffer.length, chunk.length);
        assert.ok(String(server._earlyBuffer).startsWith("H"));
        assert.ok(String(server._earlyBuffer).endsWith("T"));
        // Socket then drops: newer pre-connect output must not
        // mass-trim the rescued bytes either.
        server._client = null;
        server._emitText("tail");
        assert.equal(server._earlyBuffer.length, chunk.length + 4);
        assert.ok(String(server._earlyBuffer).startsWith("H"));
    } finally {
        server.close();
    }
});

function fakeSpawnCtx() {
    resetRPCRegistry();
    const ctx = makeBridgeCtx({ fsCaps: { grantRoot() {} } });
    ctx.log = { warn() {}, error() {}, pending() {}, success() {}, complete() {}, info() {} };
    return ctx;
}

class FakeExtraTerminal {
    constructor(opts) {
        this.port = opts.port;
        this.token = "t";
        this._ttyExited = false;
        this.closed = false;
        this.onclosed = () => {};
        this.onopened = () => {};
        this.onresized = () => {};
        this.ondisconnected = () => {};
        this.whenListening = Promise.resolve();
        FakeExtraTerminal.instances.push(this);
    }
    close() {
        this.closed = true;
    }
    handleRendererMessage() {}
}
FakeExtraTerminal.instances = [];

test("extra terminal: unconnected terminal is reaped and its slot freed", async () => {
    FakeExtraTerminal.instances = [];
    const extraTtys = { 39210: null, 39211: null, 39212: null };
    registerTerminalSpawn(fakeSpawnCtx(), {
        Terminal: FakeExtraTerminal,
        settings: { shell: "/bin/sh", shellArgs: [], cwd: "/tmp" },
        cleanEnv: {},
        extraTtys,
        getMainTty: () => ({ _cwd: "/tmp" }),
        connectTimeoutMs: 40,
    });
    // Mount failed after spawn: no client ever connects, so the
    // server terminal is reaped and the slot returns instead of
    // leaking one of four.
    const first = await invoke("terminal", "spawn");
    assert.equal(first.ok, true);
    assert.ok(extraTtys[first.port]);
    await waitFor(() => extraTtys[first.port] === null, "unconnected extra terminal reaped");
    assert.equal(terminalRegistry.has(first.port), false);
    assert.equal(FakeExtraTerminal.instances[0].closed, true);

    // A terminal whose client connected is never reaped.
    const second = await invoke("terminal", "spawn");
    assert.equal(second.ok, true);
    const connected = FakeExtraTerminal.instances.at(-1);
    connected.onopened(1234);
    await sleep(90);
    assert.ok(extraTtys[second.port], "connected terminal keeps its slot");
    connected.ondisconnected(1000, "test done");
    assert.equal(extraTtys[second.port], null);
});

test("instanceLock: a throwing focus callback does not kill the watcher", async () => {
    const dir = tmpDir("edex-lock-watcher-");
    const lock = await acquireInstanceLock(dir);
    assert.ok(lock);
    let calls = 0;
    try {
        lock.onFocusRequest(() => {
            calls++;
            throw new Error("focus handler boom");
        });
        fs.writeFileSync(path.join(dir, ".instance.focus"), "1");
        await waitFor(() => calls >= 1, "first focus callback");
        await sleep(20);
        fs.writeFileSync(path.join(dir, ".instance.focus"), "2");
        await waitFor(() => calls >= 2, "watcher survives a throwing callback");
    } finally {
        lock.release();
    }
});

test("networkConnections polls only when GeoIP lookup is enabled", async () => {
    const off = duePollEntries(SI_POLL_SCHEDULE, new Map(), Date.now(), true, "linux", undefined, false);
    assert.ok(!off.some((e) => e.type === "networkConnections"), "geo off: no networkConnections poll");
    assert.ok(
        off.some((e) => e.type === "currentLoad"),
        "other entries still poll"
    );
    const on = duePollEntries(SI_POLL_SCHEDULE, new Map(), Date.now(), true, "linux", undefined, true);
    assert.ok(
        on.some((e) => e.type === "networkConnections"),
        "geo on: networkConnections polls"
    );

    // Service level: the flag reaches the poller.
    for (const [enabled, expectPolled] of [
        [false, false],
        [true, true],
    ]) {
        const executed = [];
        const svc = new SysinfoService(() => {}, {
            execute: async (type) => {
                executed.push(type);
                if (type === "processesViews") return { all: 0, list: [] };
                if (type === "networkConnections") return [];
                return {};
            },
            geoIpLookupEnabled: () => enabled,
        });
        try {
            svc.subscribe();
            svc.setActive(true);
            await waitFor(() => executed.includes("currentLoad"), "first poll tick");
            await sleep(50);
            assert.equal(executed.includes("networkConnections"), expectPolled, `geo=${enabled}`);
            // Direct calls (renderer proxy fallback when no value is
            // pushed) must not exec either while GeoIP is off.
            executed.length = 0;
            assert.deepEqual(await svc.call("networkConnections"), []);
            // Geo on may answer from the poll's cache entry; geo
            // off must not exec at all.
            if (!enabled) assert.ok(!executed.includes("networkConnections"), "call geo=off execs nothing");
        } finally {
            svc.dispose();
        }
    }
});

test("stock shell: absolute candidates, PATH not consulted", () => {
    assert.deepEqual(stockShellCandidates("linux"), ["/usr/bin/bash", "/bin/bash", "/bin/sh"]);
    assert.equal(stockShellCandidates("darwin")[0], "/bin/zsh");
    assert.deepEqual(stockShellCandidates("win32", { SystemRoot: "D:\\WinNT" }), [
        "D:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ]);
    assert.deepEqual(stockShellCandidates("win32", {}), [
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ]);
    // PATH empty / nothing executable: still an absolute stock
    // path, never a bare name a planted PATH entry could win.
    const none = () => false;
    assert.equal(defaultShell("linux", null, none), "/usr/bin/bash");
    assert.equal(
        defaultShell("win32", null, none, { SystemRoot: "D:\\WinNT" }),
        stockShellCandidates("win32", { SystemRoot: "D:\\WinNT" })[0]
    );
    // First existing candidate wins.
    const onlyBinSh = (candidate) => candidate === "/bin/sh";
    assert.equal(defaultShell("linux", null, onlyBinSh), "/bin/sh");
    const onlyBinBash = (candidate) => candidate === "/bin/bash";
    assert.equal(defaultShell("linux", null, onlyBinBash), "/bin/bash");
    // Spawn fallback attempts walk the candidate list in order.
    const attempts = terminalSpawnAttempts("bash", [], "linux", "/tmp", "/home/u");
    assert.deepEqual(
        attempts.map((a) => a.cmd[0]),
        ["bash", "/usr/bin/bash", "/bin/bash", "/bin/sh", "/usr/bin/bash"]
    );
    assert.deepEqual(attempts[3].cmd, ["/bin/sh", "-l"]);
    assert.equal(terminalFallbackShell("linux"), "/usr/bin/bash");
    assert.equal(terminalFallbackShell("darwin"), "/bin/zsh");
    assert.match(terminalFallbackShell("win32"), /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
});

test("getIcons: dimensions coerced to numbers, unsafe svg entries dropped", async () => {
    resetRPCRegistry();
    registerAssetsBridge({
        paths: { themesDir: "/nonexistent", kblayoutsDir: "/nonexistent", assetsDir: "/nonexistent" },
        mirrorReady: Promise.resolve(),
        requireName: (value) => value,
        reject: (message) => {
            throw new Error(message);
        },
        loadFileIcons: () => ({
            good: { width: 24, height: 24, svg: "<path d='M0 0'/>" },
            stringDims: { width: "64", height: "32", svg: "<path/>" },
            nullDims: { width: null, height: null, svg: "<path/>" },
            injectedDims: { width: '24" onload="alert(1)', height: 24, svg: "<path/>" },
            scriptSvg: { width: 24, height: 24, svg: "<script>alert(1)</script>" },
            handlerSvg: { width: 24, height: 24, svg: "<path onload=alert(1)/>" },
            handlerSvg2: { width: 24, height: 24, svg: '<path ONCLICK = "alert(1)"/>' },
            notObject: "nope",
        }),
        matchIcon: () => undefined,
    });
    const icons = await invoke("assets", "getIcons", [
        ["good", "stringDims", "nullDims", "injectedDims", "scriptSvg", "handlerSvg", "handlerSvg2", "notObject"],
    ]);
    assert.deepEqual(Object.keys(icons).sort(), ["good", "stringDims"]);
    assert.deepEqual(icons.stringDims, { width: 64, height: 32, svg: "<path/>" });
    assert.equal(typeof icons.good.width, "number");
});

test("clipboard read gate: burst allowed, polling throttled, refill restores", () => {
    let now = 0;
    const gate = createClipboardReadGate(() => now);
    for (let i = 0; i < 8; i++) assert.equal(gate.tryAcquire(), true, `burst read ${i}`);
    assert.equal(gate.tryAcquire(), false, "9th immediate read throttled");
    now += 1000;
    assert.equal(gate.tryAcquire(), true, "one token refills per second");
    assert.equal(gate.tryAcquire(), false);
    now += 60_000;
    for (let i = 0; i < 8; i++) assert.equal(gate.tryAcquire(), true, "bucket refills to burst cap");
    assert.equal(gate.tryAcquire(), false);
});
