// Runtime service regressions: matchIcons/listDir cap, instance-lock reclaim, grid.json
// minification, shellEnv shell-kind gating, terminal spawn throw, sysinfo worker fallback
// and dispose, fs capability caps, extra-terminal port overflow.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { registerAssetsBridge } from "../../src/bridge/assets.ts";
import { registerTerminalSpawn } from "../../src/bridge/terminal.ts";
import { dispatchInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { acquireInstanceLock } from "../../src/lib/instanceLock.ts";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { isPortFree, findFreePort } from "../../src/lib/portProbe.ts";
import { TerminalServer } from "../../src/main/terminalServer.ts";
import { SysinfoService } from "../../src/main/sysinfo.ts";
import { assertStays } from "./waitFor.mjs";
import { tmpDir as makeTmpDir } from "./fsHelpers.mjs";
import { minifyGridJson } from "../../tools/build-view.ts";

// fileURLToPath, not URL.pathname: on Windows the latter
// yields "/C:/..." which fs/path cannot open.
const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const tmpDir = () => makeTmpDir("edex-reliability-");

test("matchIcons accepts a full 20000-entry listing, rejects 20001", async () => {
    resetRPCRegistry();
    registerAssetsBridge({
        paths: { themesDir: "/nonexistent", kblayoutsDir: "/nonexistent", assetsDir: "/nonexistent" },
        mirrorReady: Promise.resolve(),
        requireName: (value) => value,
        readJsonFile: () => ({}),
        reject: (message) => {
            throw new Error(message);
        },
        loadFileIcons: () => ({}),
        matchIcon: () => "file",
    });
    const matchIcons = (names) => dispatchInvoke({ ns: "assets", method: "matchIcons", args: [names] });
    // listDir accepts up to 20000 entries; matching their icons
    // must not reject in the 10001-20000 range.
    assert.equal((await matchIcons(Array(10001).fill("a.txt"))).length, 10001);
    assert.equal((await matchIcons(Array(20000).fill("a.txt"))).length, 20000);
    // 20001 is rejected (ipcGuard's array cap fires first).
    await assert.rejects(matchIcons(Array(20001).fill("a.txt")), /at most 20000|array too large/);
});

test("instance lock: stale and unparseable locks reclaimed, live holder untouched", async () => {
    const dir = tmpDir();
    const lockFile = path.join(dir, ".instance.lock");
    try {
        // Dead-pid stale record.
        fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, token: "stale", startTime: null, createdAt: 1 }));
        const lock = await acquireInstanceLock(dir);
        assert.ok(lock, "stale lock reclaimed");
        lock.release();
        assert.equal(fs.existsSync(lockFile), false);

        // Unparseable past the grace window: also stale.
        fs.writeFileSync(lockFile, "not a lock record");
        const lock2 = await acquireInstanceLock(dir);
        assert.ok(lock2, "unparseable lock reclaimed");
        lock2.release();

        // Live holder: acquire bows out and leaves the record as-is.
        // Live holder process; bun itself, since Windows has no sleep(1).
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
        try {
            const record = JSON.stringify({
                pid: child.pid,
                token: "live-holder",
                startTime: null,
                createdAt: Date.now(),
            });
            fs.writeFileSync(lockFile, record);
            assert.equal(await acquireInstanceLock(dir), null);
            assert.equal(fs.readFileSync(lockFile, "utf-8"), record);
        } finally {
            child.kill();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("grid.json minification is deep-equal to the source value", () => {
    const source = read("src/assets/misc/grid.json");
    const minified = minifyGridJson(source);
    assert.deepEqual(JSON.parse(minified), JSON.parse(source));
    assert.ok(minified.length < source.length, "minified is smaller");
    assert.ok(!minified.includes("\n"), "single line");
});

test("readShellEnv: non-POSIX shells get process.env up front with a warning, never spawn", async (t) => {
    const { readShellEnv } = await import("../../src/lib/shellEnv.ts");
    // Nonexistent paths: spawning any of these would throw, so resolving proves no spawn.
    for (const shell of [
        "/nonexistent/pwsh",
        "/nonexistent/nu",
        "/nonexistent/elvish",
        "/nonexistent/cmd.exe",
        "/nonexistent/tcsh",
        "/nonexistent/xonsh",
        "/nonexistent/myshell",
        "",
    ]) {
        const warnings = [];
        const env = await readShellEnv(shell, 1000, "darwin", (message) => warnings.push(message));
        // On a Windows host the stored key is "Path" (process.env.PATH
        // only resolves through its case-insensitive lookup); the
        // plain-object copy keeps the stored spelling.
        const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path");
        assert.equal(env[pathKey], process.env.PATH, shell);
        assert.equal(warnings.length, 1, shell);
        assert.match(warnings[0], /using process environment/, shell);
    }
    if (process.platform === "win32") return t.skip("win32: fake fish probe remainder not run");
    // fish is readable: a fake fish is actually probed with -ilc.
    const dir = tmpDir();
    try {
        const fakeFish = path.join(dir, "fish");
        fs.writeFileSync(fakeFish, "#!/bin/sh\nprintf '_SHELL_ENV_DELIMITER_FOO=from-fish\\n_SHELL_ENV_DELIMITER_'\n", {
            mode: 0o755,
        });
        const env = await readShellEnv(fakeFish, 5000, "linux", () => {
            throw new Error("readable shell must not warn");
        });
        assert.equal(env.FOO, "from-fish");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("terminal spawn failure reports onclosed instead of throwing", async () => {
    const port = await findFreePort(32000 + Math.floor(Math.random() * 2000));
    const server = new TerminalServer({
        shell: "/nonexistent/edex-shell",
        params: [],
        cwd: os.tmpdir(),
        env: { ...process.env },
        port,
        onPush: () => {},
    });
    try {
        await server.whenListening;
        const closed = new Promise((resolve) => {
            server.onclosed = (code, signal) => resolve([code, signal]);
        });
        // Resize triggers the deferred spawn; it must not throw.
        server.handleRendererMessage(["Resize", "100", "030"]);
        const [code] = await Promise.race([
            closed,
            new Promise((_, reject) => setTimeout(() => reject(new Error("onclosed never fired")), 3000)),
        ]);
        assert.equal(code, 1);
        assert.equal(server._ttyExited, true);
    } finally {
        server.close();
    }
});

test("sysinfo: worker spawn throw falls back to main-process si", async () => {
    const OriginalWorker = globalThis.Worker;
    globalThis.Worker = class {
        constructor() {
            throw new Error("no worker bundle");
        }
    };
    const svc = new SysinfoService(() => {}, { log: { info() {}, warn() {}, error() {} } });
    try {
        const mem = await svc.call("mem");
        assert.ok(mem.total > 0, "fallback answered the call");
    } finally {
        svc.dispose();
        globalThis.Worker = OriginalWorker;
    }
});

test("sysinfo: dispose rejects later calls and subscribe/setActive stay dead", async () => {
    let executions = 0;
    const pushes = [];
    const svc = new SysinfoService((channel, payload) => pushes.push({ channel, payload }), {
        execute: async () => {
            executions++;
            return {};
        },
    });
    await svc.call("mem");
    assert.equal(executions, 1);
    svc.dispose();
    await assert.rejects(svc.call("mem"), /disposed/);
    svc.subscribe();
    svc.setActive(true);
    svc.setIface("eth0");
    assert.equal(svc.poller.timer, null, "no poll timer after dispose");
    await assertStays(() => executions === 1 && pushes.length === 0, "no poller revival after dispose", 350);
    assert.equal(executions, 1, "no poller revival after dispose");
    assert.equal(pushes.length, 0);
});

test("fsCapabilities: re-listing a dir replaces its entries, other dirs kept", () => {
    // Both path flavours on any host. The fake realpath must
    // canonicalize like the real one (drive + backslashes on
    // win32): an identity fake leaves "/root/a.txt" uncanonical,
    // recording judges it an escape, and nothing is granted.
    for (const [pathImpl, platform] of [
        [path.posix, "linux"],
        [path.win32, "win32"],
    ]) {
        const fakeFs = { realpathSync: (p) => pathImpl.resolve(p), statSync: () => ({ dev: 1, ino: 42 }) };
        const caps = new FsCapabilities({ fsImpl: fakeFs, pathImpl, platform, seedRoots: ["/root"] });
        caps.recordListing(
            "/root",
            [
                { path: "/root/a.txt", isFile: true },
                { path: "/root/b.txt", isFile: true },
            ],
            true
        );
        caps.recordListing("/root/sub", [{ path: "/root/sub/c.txt", isFile: true }], true);
        assert.equal(caps.canRead("/root/a.txt"), true, platform);
        // a.txt deleted since the last listing of /root.
        caps.recordListing("/root", [{ path: "/root/b.txt", isFile: true }], true);
        assert.equal(caps.canRead("/root/a.txt"), false, "stale entry capability revoked");
        assert.equal(caps.canRead("/root/b.txt"), true, platform);
        assert.equal(caps.canRead("/root/sub/c.txt"), true, "other dir's entries untouched");
    }
});

test("fsCapabilities: browsed dirs LRU-capped, eviction revokes oldest grant", () => {
    const fakeFs = { realpathSync: (p) => p, statSync: () => ({ dev: 1, ino: 42 }) };
    const mounts = Array.from({ length: 301 }, (_, i) => `/mnt${i}`);
    const caps = new FsCapabilities({ fsImpl: fakeFs, mountRoots: mounts });
    for (let i = 0; i < 300; i++) assert.equal(caps.grantMount(`/mnt${i}`, true), true);
    // Cap is 256: the oldest mounts are evicted (safe side: they
    // would need the confirmation dialog again).
    assert.equal(caps.canList("/mnt0").ok, false);
    assert.equal(caps.canList("/mnt299").grant, true);
    // Re-granting refreshes recency: /mnt44 (oldest kept) survives
    // the next eviction, /mnt45 goes instead.
    assert.equal(caps.grantMount("/mnt44", true), true);
    assert.equal(caps.grantMount("/mnt300", true), true);
    assert.equal(caps.canList("/mnt44").grant, true);
    assert.equal(caps.canList("/mnt45").ok, false);
});

test("fsCapabilities: listed entries and read records are capped", () => {
    // Both path flavours, canonicalizing fake realpath (see the
    // re-listing test above for why identity breaks win32).
    for (const [pathImpl, platform] of [
        [path.posix, "linux"],
        [path.win32, "win32"],
    ]) {
        const fakeFs = { realpathSync: (p) => pathImpl.resolve(p), statSync: () => ({ dev: 1, ino: 42 }) };
        const caps = new FsCapabilities({ fsImpl: fakeFs, pathImpl, platform, seedRoots: ["/root"] });
        // Three full listings = 60000 entries over the 50000 cap.
        for (let d = 0; d < 3; d++) {
            caps.recordListing(
                `/root/d${d}`,
                Array.from({ length: 20000 }, (_, i) => ({ path: `/root/d${d}/f${i}.txt`, isFile: true })),
                true
            );
        }
        assert.equal(caps.canRead("/root/d0/f0.txt"), false, "oldest entries evicted");
        assert.equal(caps.canRead("/root/d0/f19999.txt"), true, platform);
        assert.equal(caps.canRead("/root/d2/f19999.txt"), true, "current listing intact");

        for (let i = 0; i < 1100; i++) caps.recordRead(`/root/r${i}.txt`);
        assert.equal(caps.canWrite("/root/r0.txt"), false, "oldest read record evicted");
        assert.equal(caps.canWrite("/root/r1099.txt"), true, platform);
    }
});

test("extra terminal ports above 65535 return { ok: false }, never reject", async () => {
    for (const port of [65536, 70000, 0, -1, 3.5, Number.NaN]) {
        assert.equal(await isPortFree(port), false, `port ${port}`);
    }
    resetRPCRegistry();
    let constructed = 0;
    registerTerminalSpawn(
        {
            log: { error() {}, warn() {}, pending() {}, success() {}, complete() {} },
            fsCaps: { grantRoot() {} },
            pushToRenderer: () => false,
        },
        {
            Terminal: class {
                constructor() {
                    constructed++;
                    throw new Error("must not construct on an invalid port");
                }
            },
            settings: { shell: "bash", shellArgs: [], cwd: os.tmpdir() },
            cleanEnv: {},
            extraTtys: { 65536: null, 65537: null, 65538: null, 65539: null },
            getMainTty: () => ({ _cwd: os.tmpdir() }),
        }
    );
    const result = await dispatchInvoke({ ns: "terminal", method: "spawn", args: [] });
    assert.equal(result.ok, false);
    assert.equal(constructed, 0);
});
