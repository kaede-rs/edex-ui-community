// Round-4 main/bridge/lib fixes: sysinfo fallback dispose +
// postMessage cleanup + networkConnections trim, env denylist and
// sensitive-path gaps, source write-confirm, quit/relaunch
// cooldown, shell-kind shellArgs splitting, diskMount separator
// normalization, resolveExecutable win32 guards.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { SysinfoService } from "../../src/main/sysinfo.ts";
import { registerAppBridge } from "../../src/bridge/app.ts";
import { dispatchSend, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { isDeniedSettingsEnvKey, normalizeShellArgs } from "../../src/lib/settingsNormalize.ts";
import { hasWriteConfirmExtension } from "../../src/lib/openPathPolicy.ts";
import { isAbsoluteMountPath, longestMountMatch } from "../../src/lib/diskMount.ts";
import { resolveExecutable } from "../../src/lib/resolveExecutable.ts";
import { makeBridgeCtx } from "./bridgeHelpers.mjs";

const quietLog = { info() {}, warn() {}, error() {} };

test("sysinfo: networkConnections trimmed to peeraddress+state", async () => {
    const svc = new SysinfoService(() => {}, {
        log: quietLog,
        execute: async () => [
            { peeraddress: "203.0.113.9", state: "ESTABLISHED", localaddress: "10.0.0.2", pid: 42, protocol: "tcp" },
            null,
            { peeraddress: "198.51.100.1", state: "TIME_WAIT", localport: "443" },
        ],
    });
    try {
        assert.deepEqual(await svc.call("networkConnections"), [
            { peeraddress: "203.0.113.9", state: "ESTABLISHED" },
            { peeraddress: "198.51.100.1", state: "TIME_WAIT" },
        ]);
    } finally {
        await svc.dispose();
    }
});

test("sysinfo: dispose rejects a pending fallback call", async () => {
    const svc = new SysinfoService(() => {}, { log: quietLog });
    for (let i = 0; i < 5; i++) svc.backoff.noteExit({ now: Date.now(), uptimeMs: 0, intentional: false });
    let releaseGate;
    const gate = new Promise((resolve) => {
        releaseGate = resolve;
    });
    svc.siFallback = Promise.resolve({
        cpu: async () => {
            await gate;
            return { manufacturer: "fake" };
        },
    });
    const call = svc.call("cpu");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const disposed = svc.dispose();
    await assert.rejects(call, /disposed/);
    releaseGate();
    await disposed;
});

test("sysinfo: worker postMessage throw cleans queue/pending", async () => {
    const svc = new SysinfoService(() => {}, { log: quietLog });
    const entry = {
        id: 1,
        worker: {
            postMessage() {
                throw new Error("worker gone");
            },
            terminate() {},
        },
        pending: new Set(),
        startedAt: Date.now(),
        intentionalStop: false,
        stopping: false,
        exited: false,
        firstResponseLogged: true,
        lastPendingAt: Date.now(),
        busySince: 0,
        consecutiveTimeouts: 0,
    };
    svc.workers.set(1, entry);
    try {
        await assert.rejects(svc.call("cpu"), /worker gone/);
        assert.equal(svc.queue.size, 0);
        assert.equal(entry.pending.size, 0);
    } finally {
        entry.stopping = true;
        await svc.dispose();
    }
});

test("env denylist: prompt/less/mailcap/php/GPU/Electron/Deno gaps denied", () => {
    for (const key of [
        "PS0",
        "PS2",
        "RPS1",
        "SPROMPT",
        "LESSKEY",
        "MAILCAPS",
        "PHPRC",
        "OCL_ICD_FILENAMES",
        "LIBGL_DRIVERS_PATH",
        "ELECTRON_NO_ASAR",
        "DENO_CERT",
        "lesskey",
    ]) {
        assert.equal(isDeniedSettingsEnvKey(key), true, key);
    }
    assert.equal(isDeniedSettingsEnvKey("MY_APP_FLAG"), false);
});

test("sensitive paths: shell histories, gemini, keepassxc, beta browsers, near-credentials", () => {
    const fakeFs = { realpathSync: (p) => p, statSync: () => ({ dev: 1, ino: 1 }) };
    const linux = new FsCapabilities({ fsImpl: fakeFs, pathImpl: path.posix, platform: "linux" });
    for (const p of [
        "/home/x/.bash_history",
        "/home/x/.zsh_history",
        "/home/x/.local/share/fish/fish_history",
        "/home/x/.gemini/oauth_creds.json",
        "/home/x/.config/keepassxc/keepassxc.ini",
        "/home/x/.config/google-chrome-beta/Default/Cookies",
        "/home/x/.config/microsoft-edge-beta/Default/Cookies",
        "/home/x/.near-credentials/mainnet/account.json",
    ]) {
        assert.equal(linux.isSensitive(p), true, p);
    }
    const win = new FsCapabilities({ fsImpl: fakeFs, pathImpl: path.win32, platform: "win32" });
    assert.equal(
        win.isSensitive("C:\\Users\\x\\AppData\\Local\\Google\\Chrome Beta\\User Data\\Default\\Cookies"),
        true
    );
    assert.equal(
        win.isSensitive("C:\\Users\\x\\AppData\\Local\\Microsoft\\Edge Beta\\User Data\\Default\\Cookies"),
        true
    );
    assert.equal(linux.isSensitive("/home/x/project/history-notes.txt"), false);
});

test("write-confirm: ordinary source and build-adjacent config prompt, documents do not", () => {
    const caps = new FsCapabilities({});
    for (const name of [
        "index.ts",
        "main.rs",
        "app.py",
        "index.js",
        "page.html",
        "icon.svg",
        "data.json",
        "config.toml",
        "settings.yaml",
        "Component.svelte",
        "main.go",
        "Program.cs",
    ]) {
        assert.equal(caps.requiresWriteConfirmation(`/home/u/project/${name}`), true, name);
        assert.equal(hasWriteConfirmExtension(name), true, name);
    }
    for (const name of ["notes.md", "note.txt", "photo.png"]) {
        assert.equal(caps.requiresWriteConfirmation(`/home/u/project/${name}`), false, name);
    }
});

test("app bridge: quit/relaunch share a 1s cooldown, first call passes", () => {
    resetRPCRegistry();
    let quits = 0;
    let relaunches = 0;
    registerAppBridge(
        makeBridgeCtx({
            quit: () => quits++,
            relaunch: () => relaunches++,
        })
    );
    dispatchSend({ ns: "app", method: "relaunch", args: [] });
    dispatchSend({ ns: "app", method: "relaunch", args: [] });
    dispatchSend({ ns: "app", method: "quit", args: [] });
    assert.equal(relaunches, 1);
    assert.equal(quits, 0, "trailing quit after relaunch is the same action");
});

test("normalizeShellArgs: shell kind decides escapes and single quotes", () => {
    // Git-Bash on Windows: backslash escapes, single quotes group.
    assert.deepEqual(normalizeShellArgs("-c echo\\ hi", "win32", "C:\\Program Files\\Git\\bin\\bash.exe"), [
        "-c",
        "echo hi",
    ]);
    assert.deepEqual(normalizeShellArgs("-c 'echo hi'", "win32", "bash.exe"), ["-c", "echo hi"]);
    // cmd: single quotes are literal, backslash is a separator.
    assert.deepEqual(normalizeShellArgs("/c 'echo hi'", "win32", "cmd.exe"), ["/c", "'echo", "hi'"]);
    assert.deepEqual(normalizeShellArgs("-c C:\\tools\\run.bat", "win32", "cmd.exe"), ["-c", "C:\\tools\\run.bat"]);
    // PowerShell: backslash literal, single quotes group.
    assert.deepEqual(normalizeShellArgs("-Command 'echo hi'", "win32", "pwsh.exe"), ["-Command", "echo hi"]);
    // Unknown shell keeps the platform default.
    assert.deepEqual(normalizeShellArgs("-c C:\\tools\\run.bat", "win32", "nu.exe"), ["-c", "C:\\tools\\run.bat"]);
    assert.deepEqual(normalizeShellArgs("-c echo\\ hi", "linux", "nu"), ["-c", "echo hi"]);
});

test("diskMount: separator spellings match across mount and target", () => {
    const blocks = [{ mount: "C:\\" }, { mount: "D:/Data" }, { mount: "\\\\server\\share" }];
    assert.equal(longestMountMatch("C:/Users/u/file", blocks, "win32").mount, "C:\\");
    assert.equal(longestMountMatch("d:\\data\\x", blocks, "win32").mount, "D:/Data");
    assert.equal(longestMountMatch("//server/share/dir/file", blocks, "win32").mount, "\\\\server\\share");
    assert.equal(
        longestMountMatch("\\\\server\\share\\dir", [{ mount: "//server/share" }], "win32").mount,
        "//server/share"
    );
    assert.equal(longestMountMatch("C:foo", blocks, "win32"), null, "drive-relative target is not on C:\\");
    assert.equal(isAbsoluteMountPath("//server/share", "win32"), true);
});

test("resolveExecutable win32: bat/cmd, UNC and drive-relative rejected", () => {
    const deps = {
        platform: "win32",
        accessSync: () => {},
        statSync: () => ({ isFile: () => true }),
    };
    assert.equal(resolveExecutable("myshell", { ...deps, which: () => "C:\\tools\\myshell.bat" }), null);
    assert.equal(resolveExecutable("myshell", { ...deps, which: () => "C:\\tools\\myshell.CMD" }), null);
    assert.equal(resolveExecutable("myshell", { ...deps, which: () => "\\\\server\\share\\bash.exe" }), null);
    assert.equal(resolveExecutable("C:foo\\bash.exe", { ...deps, which: () => null }), null);
    assert.equal(
        resolveExecutable("bash", { ...deps, which: () => "C:\\Program Files\\Git\\bin\\bash.exe" }),
        "C:\\Program Files\\Git\\bin\\bash.exe"
    );
});
