// Main/bridge/lib env + spawn: env denylist internal git spellings,
// updateCheck main-side gate, sensitive-path tails, settings.json mode,
// shell spawn fallback + win32 shell/cwd spelling guards, mount probe
// latch cap, Unicode-normalized case folding.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeniedSettingsEnvKey, normalizeEnv } from "../../src/lib/settingsNormalize.ts";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { resolveExecutable } from "../../src/lib/resolveExecutable.ts";
import { registerUpdateBridge } from "../../src/bridge/update.ts";
import { createMountRootRefresher } from "../../src/bridge/fs.ts";
import { TerminalServer, terminalSpawnAttempts, terminalSpawnCwd } from "../../src/main/terminalServer.ts";
import { dispatchInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { makeBridgeCtx } from "./bridgeHelpers.mjs";
import { installFakeTimers } from "./fakeTimers.mjs";
import { waitFor } from "./waitFor.mjs";

function readSource(rel) {
    return fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
}

test("env denylist: GIT_CONFIG_PARAMETERS and git internal spellings denied", () => {
    for (const key of [
        "GIT_CONFIG_PARAMETERS",
        "git_config_parameters",
        "GIT_CONFIG_NOSYSTEM",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
        "GIT_TRACE",
        "GIT_TRACE_PACKET",
        "GIT_TRACE2_EVENT",
    ]) {
        assert.equal(isDeniedSettingsEnvKey(key), true, key);
    }
    const dropped = [];
    const env = normalizeEnv({ GIT_CONFIG_PARAMETERS: "'core.sshCommand=evil'", KEEP_ME: "1" }, (k) => dropped.push(k));
    assert.deepEqual(env, { KEEP_ME: "1" });
    assert.deepEqual(dropped, ["GIT_CONFIG_PARAMETERS"]);
    // Neighbours that inject nothing stay settable.
    for (const key of ["GIT_AUTHOR_NAME", "GIT_COMMITTER_EMAIL", "GIT_TERMINAL_PROMPT"]) {
        assert.equal(isDeniedSettingsEnvKey(key), false, key);
    }
});

test("update bridge: updateCheck=false rejects in main before any fetch/cache", async () => {
    resetRPCRegistry();
    registerUpdateBridge(makeBridgeCtx({ readSettingsSync: () => ({ updateCheck: false }) }));
    await assert.rejects(dispatchInvoke({ ns: "update", method: "checkForUpdate", args: [] }), /updateCheck|disabled/);
});

test("sensitive paths: Claude Desktop profile denied, neighbours readable; shell rc write-confirm", () => {
    const caps = new FsCapabilities();
    const sensitive = (p) => caps.isSensitive(p);
    assert.equal(sensitive("/home/u/.config/Claude/Local Storage/leveldb/x"), true);
    assert.equal(sensitive("/Users/u/Library/Application Support/Claude/config.json"), true);
    assert.equal(sensitive("/home/u/project/claude/notes.md"), false);
    assert.equal(sensitive("/home/u/.config/solana/cli/config.yml"), false, "solana neighbour pin stays readable");
    const winCaps = new FsCapabilities({ pathImpl: path.win32, platform: "win32" });
    assert.equal(winCaps.isSensitive("C:\\Users\\u\\AppData\\Roaming\\Claude\\config.json"), true);
    assert.equal(winCaps.isSensitive("C:\\Users\\u\\project\\claude\\notes.md"), false);
    // Shell rc files stay readable (capabilityConfirmation pin:
    // .bashrc readable after listing) but writing one confirms,
    // fish_variables included even outside a dot segment.
    for (const rc of ["/home/u/.zshrc", "/home/u/.bashrc", "/home/u/.zshenv", "/home/u/fish_variables"]) {
        assert.equal(sensitive(rc), false, `${rc} readable pin`);
        assert.equal(caps.requiresWriteConfirmation(rc), true, `${rc} write confirms`);
    }
});

test("boot: existing settings.json tightened to 0o600 at boot (POSIX, best-effort)", () => {
    const boot = readSource("src/main/boot.ts");
    const seedAt = boot.indexOf("migrateAndSeedUserData(paths);");
    const chmodAt = boot.indexOf("fs.chmodSync(paths.settingsFile, 0o600)");
    assert.ok(seedAt >= 0 && chmodAt > seedAt, "chmod after migrate/seed, before handlers");
    assert.match(boot.slice(seedAt, chmodAt), /process\.platform !== "win32"/);
});

test("resolveExecutable win32: .ps1 and extensionless shells rejected", () => {
    const deps = {
        platform: "win32",
        accessSync: () => {},
        statSync: () => ({ isFile: () => true }),
    };
    assert.equal(resolveExecutable("myshell", { ...deps, which: () => "C:\\tools\\myshell.ps1" }), null);
    assert.equal(resolveExecutable("myshell", { ...deps, which: () => "C:\\tools\\myshell.PS1 " }), null);
    assert.equal(resolveExecutable("myshell", { ...deps, which: () => "C:\\tools\\myshell" }), null);
    assert.equal(resolveExecutable("myshell", { ...deps, which: () => "C:\\tools.d\\myshell" }), null);
    assert.equal(resolveExecutable("myshell", { ...deps, which: () => "C:\\tools\\myshell." }), null);
    assert.equal(
        resolveExecutable("pwsh", { ...deps, which: () => "C:\\Program Files\\PowerShell\\7\\pwsh.exe" }),
        "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
    );
});

test("terminalSpawnCwd win32: device paths and server-only UNC fall back home, share kept", () => {
    const home = "C:\\Users\\test";
    for (const bad of [
        "\\\\.\\pipe\\edex",
        "\\\\?\\C:\\Work",
        "\\\\?\\UNC\\server\\share",
        "\\\\server",
        "\\\\server\\",
        "\\Device\\Mup\\server\\share",
        "C:Work",
    ]) {
        assert.equal(terminalSpawnCwd(bad, "win32", undefined, home), home, bad);
    }
    assert.equal(terminalSpawnCwd("\\\\server\\share", "win32", undefined, home), "\\\\server\\share");
    assert.equal(terminalSpawnCwd("\\\\server\\share\\dir", "win32", undefined, home), "\\\\server\\share\\dir");
    assert.equal(terminalSpawnCwd("D:\\Work", "win32", undefined, home), "D:\\Work");
});

test("terminalSpawnAttempts: configured, then absolute stock candidates, then stock+home", () => {
    assert.deepEqual(terminalSpawnAttempts("/opt/fish", ["--login"], "linux", "/work", "/home/u"), [
        { cmd: ["/opt/fish", "--login"], cwd: "/work" },
        { cmd: ["/usr/bin/bash", "--login"], cwd: "/work" },
        { cmd: ["/bin/bash", "--login"], cwd: "/work" },
        { cmd: ["/bin/sh", "-l"], cwd: "/work" },
        { cmd: ["/usr/bin/bash", "--login"], cwd: "/home/u" },
    ]);
    // Bare stock name in home (old settings.json): PATH may be
    // empty, so the absolute candidates still follow.
    assert.deepEqual(terminalSpawnAttempts("bash", [], "linux", "/home/u", "/home/u"), [
        { cmd: ["bash", "--login"], cwd: "/home/u" },
        { cmd: ["/usr/bin/bash", "--login"], cwd: "/home/u" },
        { cmd: ["/bin/bash", "--login"], cwd: "/home/u" },
        { cmd: ["/bin/sh", "-l"], cwd: "/home/u" },
    ]);
    // Bare PowerShell, dead cwd: System32 candidate, then home rescue.
    const systemPowerShell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    assert.deepEqual(terminalSpawnAttempts("powershell.exe", [], "win32", "\\\\dead\\share", "C:\\Users\\u", {}), [
        { cmd: ["powershell.exe"], cwd: "\\\\dead\\share" },
        { cmd: [systemPowerShell], cwd: "\\\\dead\\share" },
        { cmd: [systemPowerShell], cwd: "C:\\Users\\u" },
    ]);
});

const posixOnly = { skip: process.platform === "win32" ? "win32: real bash PTY is POSIX only" : false };

test("terminal spawn failure falls back to the stock shell instead of exiting", posixOnly, async () => {
    const server = new TerminalServer({
        shell: "/nonexistent/edex-shell",
        params: ["--bogus-flag-for-fallback"],
        cwd: os.tmpdir(),
        env: { ...process.env, TERM: "xterm-256color" },
        port: 0,
        onPush: () => {},
    });
    let closed = null;
    server.onclosed = (code) => (closed = code);
    try {
        await server.whenListening;
        const chunks = [];
        const ws = new WebSocket(`ws://127.0.0.1:${server.port}`, ["edex-terminal", server.token]);
        ws.addEventListener("message", (e) => chunks.push(String(e.data)));
        await new Promise((resolve, reject) => {
            ws.addEventListener("open", resolve);
            ws.addEventListener("error", reject);
        });
        server.handleRendererMessage(["Resize", "80", "24"]);
        assert.ok(server.pid > 0, "fallback shell spawned");
        assert.equal(closed, null, "no terminal exit on spawn failure");
        ws.send("echo fallback-shell-ok\n");
        await waitFor(() => chunks.join("").includes("fallback-shell-ok"), "fallback shell echo");
        ws.close();
    } finally {
        server.close();
    }
});

test("mount probe latch: a never-settling probe stops blocking refresh after the cap", async () => {
    let roots = ["/"];
    let probes = 0;
    const refresh = createMountRootRefresher({
        probe: () => {
            probes++;
            // First probe hangs forever (dead drive stat); the
            // retry after the latch cap answers.
            return probes === 1 ? new Promise(() => {}) : Promise.resolve(["/", "/mnt/data"]);
        },
        apply: (next) => (roots = next),
        onError: () => {},
        timeoutMs: 50,
        ttlMs: 100,
        latchMs: 1000,
    });
    const timers = installFakeTimers();
    try {
        const pending = refresh();
        await timers.advance(50);
        await pending;
        assert.equal(probes, 1);
        // Past TTL but inside the latch cap: still no re-probe
        // (hung stats must not pile up).
        await timers.advance(200);
        await refresh();
        assert.equal(probes, 1, "latch holds inside the cap");
        // Past the cap the latch releases and refresh retries.
        await timers.advance(1000);
        await refresh();
        assert.equal(probes, 2, "latch released after the cap");
        assert.deepEqual(roots, ["/", "/mnt/data"]);
    } finally {
        timers.restore();
    }
});

test("case fold: NFD spelling matches NFC protected/sensitive verdicts (darwin)", () => {
    const identityFs = { realpathSync: (p) => p, statSync: () => ({ dev: 1, ino: 1 }) };
    const nfcDir = "/Users/caf\u00e9";
    const nfdDir = "/Users/cafe\u0301";
    const caps = new FsCapabilities({
        platform: "darwin",
        fsImpl: identityFs,
        protectedFiles: [`${nfcDir}/settings.json`],
        seedRoots: [nfcDir],
    });
    assert.equal(caps.isProtected(`${nfdDir}/settings.json`), true, "NFD spelling of protected file");
    assert.equal(caps.isProtected(`${nfcDir}/SETTINGS.JSON`), true, "case fold still applies");
    assert.equal(caps.canList(nfdDir).grant, true, "NFD spelling of a granted root lists");
    // Linux stays byte-exact: NFC/NFD are distinct files there.
    const linuxCaps = new FsCapabilities({
        platform: "linux",
        fsImpl: identityFs,
        protectedFiles: [`${nfcDir}/settings.json`],
    });
    assert.equal(linuxCaps.isProtected(`${nfdDir}/settings.json`), false);
});
