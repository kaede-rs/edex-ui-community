// boot.ts/bun/index.ts import electrobun/main (unloadable under
// plain Bun), so their fixes are pinned by source assertions,
// matching the existing boot.ts test pattern.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createMainRPC, pushToRenderer, resetRPCRegistry, setPushHandler } = require("../../src/main/rpcRegistry.ts");
const { TerminalServer, psPath } = require("../../src/main/terminalServer.ts");
const { registerMediaFile } = require("../../src/main/fileBytesServer.ts");
const { SysinfoService } = require("../../src/main/sysinfo.ts");

const source = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf-8");

test("rpc push: a throwing push handler is a no-op, not an exception", () => {
    resetRPCRegistry();
    setPushHandler(() => {
        throw new Error("window gone");
    });
    assert.equal(pushToRenderer("chan", 1), false);
    resetRPCRegistry();
});

test("rpc push: a rejecting edexPush does not become an unhandled rejection", async () => {
    resetRPCRegistry();
    let unhandled = null;
    const onUnhandled = (err) => {
        unhandled = err;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
        createMainRPC(() => ({
            send: { edexPush: () => Promise.reject(new Error("renderer gone")) },
        }));
        assert.equal(pushToRenderer("chan", 1), true);
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(unhandled, null);
    } finally {
        process.off("unhandledRejection", onUnhandled);
        resetRPCRegistry();
    }
});

test("terminal port 0 binds an ephemeral port and reports it", async () => {
    const make = () =>
        new TerminalServer({
            shell: process.platform === "win32" ? "powershell.exe" : "bash",
            params: [],
            cwd: os.tmpdir(),
            env: { ...process.env },
            port: 0,
            onPush: () => {},
        });
    const a = make();
    const b = make();
    try {
        await Promise.all([a.whenListening, b.whenListening]);
        assert.ok(a.port > 0, `ephemeral port reported, got ${a.port}`);
        assert.ok(b.port > 0 && b.port !== a.port, "two port-0 servers get distinct ports");
    } finally {
        a.close();
        b.close();
    }
});

test("psPath prefers a stock absolute ps, falls back to PATH lookup", () => {
    assert.equal(
        psPath((p) => p === "/usr/bin/ps"),
        "/usr/bin/ps"
    );
    assert.equal(
        psPath((p) => p === "/bin/ps"),
        "/bin/ps"
    );
    assert.equal(
        psPath(() => false),
        "ps"
    );
});

test("file bytes token: multibyte candidate of token char-length is rejected, not thrown", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edex-bytes-"));
    const file = path.join(dir, "clip.mp4");
    fs.writeFileSync(file, "x");
    const stat = fs.statSync(file);
    const url = registerMediaFile(file, "video/mp4", { dev: stat.dev, ino: stat.ino, nlink: stat.nlink });
    // 64 chars like the hex token, 128 bytes: timingSafeEqual threw on this.
    const forged = url.replace(/t=[0-9a-f]+/, `t=${"é".repeat(64)}`);
    const res = await fetch(forged);
    assert.equal(res.status, 404);
    fs.rmSync(dir, { recursive: true, force: true });
});

test("sysinfo: a poll tick resolving after dispose does not push", async () => {
    const pushes = [];
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    const svc = new SysinfoService((channel, payload) => pushes.push({ channel, payload }), {
        execute: async (type) => {
            await gate;
            return type === "processes" ? { all: 0, list: [] } : { type };
        },
    });
    svc.subscribe();
    svc.setActive(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    svc.dispose();
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(pushes, []);
});

test("sysinfo: win32 poller never executes cpuTemperature (renderer discards it there)", async () => {
    const executed = [];
    const svc = new SysinfoService(() => {}, {
        platform: "win32",
        execute: async (type) => {
            executed.push(type);
            return type === "processes" ? { all: 0, list: [] } : { type };
        },
    });
    try {
        svc.subscribe();
        svc.setActive(true);
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.ok(executed.length > 0, "poller ran");
        assert.ok(!executed.includes("cpuTemperature"), `cpuTemperature polled on win32: ${executed}`);
    } finally {
        svc.dispose();
    }
});

test("boot: broken settings fall through to normalization instead of returning raw defaults", () => {
    const boot = source("src/main/boot.ts");
    // Raw defaults carry shellArgs as a string and no env record; the early
    // returns skipped normalizeEnv/normalizeShellArgs and crashed later.
    assert.doesNotMatch(boot, /return defaults as unknown as BootSettings/);
});

test("boot: resolveExecutable rejects directories", () => {
    const boot = source("src/main/boot.ts");
    const fn = boot.slice(
        boot.indexOf("function resolveExecutable"),
        boot.indexOf("async function validateSettingsSemantics")
    );
    assert.match(fn, /isFile\(\)/);
});

test("boot: version history never overwrites a corrupt file and logs write failures", () => {
    const boot = source("src/main/boot.ts");
    const fn = boot.slice(boot.indexOf("function recordVersionHistory"), boot.indexOf("export const NAVIGATION_RULES"));
    assert.doesNotMatch(fn, /\.catch\(\(\) => \{\}\)/);
    assert.match(fn, /ENOENT/);
});

test("boot: init-failure dialog races a timeout like the fatal dialog", () => {
    const boot = source("src/main/boot.ts");
    assert.match(boot, /showMessageBoxWithTimeout/);
});

test("boot: openExternal is rate-limited in main", () => {
    const boot = source("src/main/boot.ts");
    assert.match(boot, /lastOpenExternalAt/);
});

test("bun: extra terminal slots never exceed port 65535", () => {
    const index = source("src/bun/index.ts");
    assert.match(index, /basePort \+ i <= 65535/);
});

test("terminal probes: timeout, in-flight guard, no callbacks after close", () => {
    const server = source("src/main/terminalServer.ts");
    assert.match(server, /timeout: PROBE_TIMEOUT_MS/);
    assert.match(server, /_cwdProbeInFlight/);
    assert.match(server, /_processProbeInFlight/);
    const tick = server.slice(server.indexOf("private _tick()"), server.indexOf("private _getTtyCWD"));
    assert.match(tick, /if \(this\._tornDown\) return;/);
});

test("sysinfo: a rejected si fallback import is not cached forever", () => {
    const sysinfo = source("src/main/sysinfo.ts");
    assert.match(sysinfo, /this\.siFallback = null/);
});

test("sysinfo worker: win32 uses persistent PowerShell and releases it on stop", () => {
    const worker = source("src/main/siWorker.ts");
    assert.match(worker, /powerShellStart/);
    assert.match(worker, /powerShellRelease/);
    const sysinfo = source("src/main/sysinfo.ts");
    assert.match(sysinfo, /__edexReleasePowerShell/);
});
