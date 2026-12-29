// Main-process behaviour pins. The boot.ts/bun/index.ts entries
// that stay source assertions below say why inline: their targets
// are module-private and reachable only through boot(), which
// installs fatal process handlers and exits on failure paths, so
// it cannot run inside the suite (see mainBoot.test.mjs, which
// behaviour-tests boot's exported surface with electrobun mocked).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { sleep, waitFor } from "./waitFor.mjs";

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
        // Async failure resolves false for resending callers; the
        // promise never rejects, so ignoring it stays safe too.
        assert.equal(await pushToRenderer("chan", 1), false);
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
            return type === "processesViews" ? { all: 0, list: [] } : { type };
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
            return type === "processesViews" ? { all: 0, list: [] } : { type };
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

// Source assertions from here: each target is module-private
// (loadSettings/resolveExecutable/recordVersionHistory/
// buildBootContext/showMessageBoxWithTimeout) and reachable only
// via boot(), which installs fatal handlers, binds the terminal
// port and process.exit()s on failure — running it in-suite would
// poison every later file. Exporting the helpers for tests is a
// src change; until then these pins guard the exact regressions.
test("boot: broken settings fall through to normalization instead of returning raw defaults", () => {
    const boot = source("src/main/boot.ts");
    // Raw defaults carry shellArgs as a string and no env record; the early
    // returns skipped normalizeEnv/normalizeShellArgs and crashed later.
    assert.doesNotMatch(boot, /return defaults as unknown as BootSettings/);
});

test("boot: resolveExecutable rejects directories", () => {
    const fn = source("src/lib/resolveExecutable.ts");
    assert.match(fn, /isFile\(\)/);
    assert.match(source("src/main/boot.ts"), /from "..\/lib\/resolveExecutable\.js"/);
});

test("boot: version history never overwrites a corrupt file and logs write failures", () => {
    const boot = source("src/main/boot.ts");
    const fn = boot.slice(boot.indexOf("function recordVersionHistory"), boot.indexOf("export const NAVIGATION_RULES"));
    assert.doesNotMatch(fn, /\.catch\(\(\) => \{\}\)/);
    assert.match(fn, /ENOENT/);
    // Capped read: oversized/FIFO versions log cannot wedge main.
    assert.match(fn, /readFileCapped\(versionHistoryPath, MAX_JSON_FILE_BYTES\)/);
    assert.doesNotMatch(fn, /fs\.promises\.readFile/);
});

test("boot: readVersion reads capped and drops the cwd candidate when packaged", () => {
    const boot = source("src/main/boot.ts");
    const fn = boot.slice(boot.indexOf("function readVersion"), boot.indexOf("const APP_VERSION"));
    assert.match(fn, /readFileCappedSync\(candidate, 64 \* 1024\)/);
    assert.doesNotMatch(fn, /fs\.readFileSync/);
    // cwd is launch-dir controlled in a packaged build; the
    // cwd-relative candidate may only be added when not packaged.
    assert.match(
        fn,
        /if \(!BuildConfig\.getSync\(\)\.isPackaged\) \{\s*candidates\.push\(path\.join\(process\.cwd\(\)/
    );
});

test("boot: settings cache keys on ctimeMs and copies nested env/shellArgs", () => {
    const boot = source("src/main/boot.ts");
    const fn = boot.slice(boot.indexOf("const copySettings"), boot.indexOf("const reject"));
    assert.match(fn, /stat\.ctimeMs/);
    assert.match(fn, /env: \{ \.\.\.settings\.env \}/);
    assert.match(fn, /shellArgs: \[\.\.\.settings\.shellArgs\]/);
    assert.match(fn, /return copySettings\(settingsCache\.settings\)/);
    assert.match(fn, /return copySettings\(settings\)/);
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
    // src/bun/index.ts boots the app at module top level; importing
    // it in a test would start boot(). The slot loop is inline in
    // startTerminal, not an exported helper.
    const index = source("src/bun/index.ts");
    assert.match(index, /basePort \+ i <= 65535/);
});

test(
    "terminal probes: in-flight guard holds, no callbacks after close",
    { skip: process.platform === "win32" ? "win32: cwd/process probes are disabled" : false },
    async () => {
        const pushes = [];
        const cwdChanges = [];
        const server = new TerminalServer({
            shell: "bash",
            params: [],
            cwd: os.tmpdir(),
            env: { ...process.env },
            port: 0,
            platform: process.platform,
            onCwdChange: (cwd) => cwdChanges.push(cwd),
            onPush: (channel, ...args) => pushes.push([channel, ...args]),
        });
        try {
            await server.whenListening;
            server.handleRendererMessage(["Resize", "80", "24"]);
            await waitFor(() => server.pid > 0, "shell spawned", 5000);
            // Arm both probes and tick synchronously: both go in
            // flight before either async probe can resolve.
            server._rendererReady = true;
            server._nextTickUpdateTtyCWD = true;
            server._nextTickUpdateProcess = true;
            server._lastCwdProbe = 0;
            server._lastProcessProbe = 0;
            server._processProbeWanted = true;
            server._tick();
            assert.equal(server._cwdProbeInFlight, true, "cwd probe in flight");
            assert.equal(server._processProbeInFlight, true, "process probe in flight");
            // Re-arming while in flight must not start a second
            // probe: the request stays pending, probe time unmoved.
            const lastCwdProbe = server._lastCwdProbe;
            const lastProcessProbe = server._lastProcessProbe;
            server._nextTickUpdateTtyCWD = true;
            server._nextTickUpdateProcess = true;
            server._tick();
            assert.equal(server._nextTickUpdateTtyCWD, true, "cwd probe not restarted while in flight");
            assert.equal(server._nextTickUpdateProcess, true, "process probe not restarted while in flight");
            assert.equal(server._lastCwdProbe, lastCwdProbe);
            assert.equal(server._lastProcessProbe, lastProcessProbe);
            // Close before the probes resolve: their callbacks must
            // not push to the renderer or grant the cwd root.
            server.close();
            await sleep(300);
            assert.deepEqual(pushes, [], "no probe push after close");
            assert.deepEqual(cwdChanges, [], "no cwd grant after close");
        } finally {
            server.close();
        }
    }
);

test("terminal probes: execFile timeout stays wired", () => {
    // Behaviour-pinning the 5s timeout needs a hanging lsof/ps;
    // psPath prefers the stock absolute path, so a PATH fake is
    // ignored on any machine that has /usr/bin/ps. Source pin only
    // for the timeout option; guard/close behaviour is above.
    const server = source("src/main/terminalServer.ts");
    assert.match(server, /timeout: PROBE_TIMEOUT_MS/);
});

test("sysinfo worker: win32 uses persistent PowerShell and releases it on stop", () => {
    // siWorker.ts is a Worker entry: its top level reads
    // process.platform and self.onmessage, and the PowerShell path
    // only runs on win32. Importing it here would install a worker
    // handler in the test process and still not exercise win32.
    const worker = source("src/main/siWorker.ts");
    assert.match(worker, /powerShellStart/);
    assert.match(worker, /powerShellRelease/);
    const sysinfo = source("src/main/sysinfo.ts");
    assert.match(sysinfo, /__edexReleasePowerShell/);
});
