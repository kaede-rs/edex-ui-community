import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";

const require = createRequire(import.meta.url);
const { dispatchInvoke, dispatchSend, registerSend, resetRPCRegistry } = require("../../src/main/rpcRegistry.ts");
const { registerShellBridge } = require("../../src/bridge/shell.ts");
const { registerShortcutsBridge } = require("../../src/bridge/shortcuts.ts");
const { registerWindowBridge } = require("../../src/bridge/window.ts");
const { writeFileAtomicSync, copyFileAtomic } = require("../../src/lib/atomicWrite.ts");
const { acquireInstanceLock } = require("../../src/lib/instanceLock.ts");
const { sanitizeTerminalEnv } = require("../../src/lib/terminalEnv.ts");
import { tmpDir as makeTmpDir } from "./fsHelpers.mjs";
import { advanceUntilSettled, installFakeTimers } from "./fakeTimers.mjs";

const invoke = (ns, method, args = []) => dispatchInvoke({ ns, method, args });
const tmpDir = () => makeTmpDir("edex-race-");

function fakeCtx(overrides = {}) {
    resetRPCRegistry();
    return {
        paths: { shortcutsFile: "shortcuts.json", lastWindowStateFile: "lastWindowState.json" },
        readJsonFile: () => [],
        writeFileAtomicSync: () => {},
        confirmInMain: async () => ({ allowed: true }),
        reject: (message) => {
            throw new Error(message);
        },
        requireAbsolutePath: (value) => value,
        registerGlobalShortcut: () => true,
        unregisterAllGlobalShortcuts() {},
        pushToRenderer: () => false,
        openExternal: () => true,
        openPath: () => true,
        log: { warn() {}, note() {}, debug() {}, info() {} },
        ...overrides,
    };
}

test(
    "openPath: file swapped during confirm is not opened",
    { skip: process.platform === "win32" ? "win32: symlink creation needs privilege/developer mode" : false },
    async () => {
        const dir = tmpDir();
        try {
            const target = path.join(dir, "note.xyz123"); // unknown type -> confirm
            const evil = path.join(dir, "evil.sh");
            fs.writeFileSync(target, "hello");
            fs.writeFileSync(evil, "#!/bin/sh\n");
            let opened = null;
            registerShellBridge(
                fakeCtx({
                    fsCaps: { canOpen: () => true, isProtected: () => false },
                    // Swap the listed file for a symlink to a script
                    // while the confirm dialog is "open".
                    confirmInMain: async () => {
                        fs.unlinkSync(target);
                        fs.symlinkSync(evil, target, "file");
                        return { allowed: true };
                    },
                    openPath: (p) => {
                        opened = p;
                        return true;
                    },
                })
            );
            await assert.rejects(invoke("shell", "openPath", [target]), /changed while confirming|denied/);
            assert.equal(opened, null);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test("openPath: unchanged file opens after confirm; chmod +x during confirm denied", async () => {
    const dir = tmpDir();
    try {
        const target = path.join(dir, "note.xyz123");
        fs.writeFileSync(target, "hello");
        let opened = null;
        registerShellBridge(
            fakeCtx({
                fsCaps: { canOpen: () => true, isProtected: () => false },
                openPath: (p) => {
                    opened = p;
                    return true;
                },
            })
        );
        assert.equal(await invoke("shell", "openPath", [target]), "");
        assert.equal(opened, target);

        if (process.platform !== "win32") {
            opened = null;
            registerShellBridge(
                fakeCtx({
                    fsCaps: { canOpen: () => true, isProtected: () => false },
                    confirmInMain: async () => {
                        fs.chmodSync(target, 0o755);
                        return { allowed: true };
                    },
                    openPath: (p) => {
                        opened = p;
                        return true;
                    },
                })
            );
            await assert.rejects(invoke("shell", "openPath", [target]), /denied/);
            assert.equal(opened, null);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("rpc send rate limit: log bucket 50/s, overall 200/s, drops not throws", () => {
    // Freeze the clock the token buckets refill from: exact accepted counts
    // must not depend on the loops finishing inside one refill window,
    // which parallel-suite load can stretch past a second.
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
        resetRPCRegistry();
        let logCount = 0;
        registerSend("log", "log", () => logCount++);
        let accepted = 0;
        for (let i = 0; i < 80; i++) {
            if (dispatchSend({ ns: "log", method: "log", args: ["info", "x"] })) accepted++;
        }
        assert.equal(accepted, 50);
        assert.equal(logCount, 50);

        resetRPCRegistry();
        let noteCount = 0;
        registerSend("test", "note", () => noteCount++);
        accepted = 0;
        for (let i = 0; i < 300; i++) {
            if (dispatchSend({ ns: "test", method: "note", args: [i] })) accepted++;
        }
        assert.equal(accepted, 200);
        assert.equal(noteCount, 200);
    } finally {
        Date.now = realNow;
    }
});

test("atomic write: no temp leftovers, mode pinned, copy works", async () => {
    const dir = tmpDir();
    try {
        const file = path.join(dir, "settings.json");
        writeFileAtomicSync(file, "{}", undefined, { mode: 0o600 });
        writeFileAtomicSync(file, '{"a":1}', undefined, { mode: 0o600 });
        assert.equal(fs.readFileSync(file, "utf-8"), '{"a":1}');
        if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        const copy = path.join(dir, "copy.json");
        await copyFileAtomic(file, copy);
        assert.equal(fs.readFileSync(copy, "utf-8"), '{"a":1}');
        assert.deepEqual(fs.readdirSync(dir).sort(), ["copy.json", "settings.json"]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("instance lock: empty lockfile filled during grace is respected, not stolen", async () => {
    const dir = tmpDir();
    const timers = installFakeTimers();
    try {
        const lockFile = path.join(dir, ".instance.lock");
        fs.writeFileSync(lockFile, ""); // starter created, record not yet written
        const fill = setTimeout(() => {
            fs.writeFileSync(
                lockFile,
                JSON.stringify({ pid: process.ppid, token: "holder", startTime: null, createdAt: Date.now() })
            );
        }, 100);
        const lock = await advanceUntilSettled(timers, acquireInstanceLock(dir));
        clearTimeout(fill);
        assert.equal(lock, null); // live holder: focus + bow out
        assert.match(fs.readFileSync(lockFile, "utf-8"), /holder/); // not renamed away
    } finally {
        timers.restore();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("instance lock: empty lockfile never filled is stale after grace", async () => {
    const dir = tmpDir();
    const timers = installFakeTimers();
    try {
        fs.writeFileSync(path.join(dir, ".instance.lock"), "");
        const lock = await advanceUntilSettled(timers, acquireInstanceLock(dir));
        assert.ok(lock);
        const record = JSON.parse(fs.readFileSync(path.join(dir, ".instance.lock"), "utf-8"));
        assert.equal(record.pid, process.pid);
        assert.ok(record.token.length >= 16);
        lock.release();
        assert.equal(fs.existsSync(path.join(dir, ".instance.lock")), false);
        lock.release(); // idempotent
    } finally {
        timers.restore();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("instance lock: fresh unparseable lock is not cleared on matching unparseable reads alone", async () => {
    const dir = tmpDir();
    const timers = installFakeTimers();
    try {
        const lockFile = path.join(dir, ".instance.lock");
        // Starter is slow to write its record: past the 500ms grace, still unparseable, but mtime is fresh, so it
        // must be put back and re-read, not deleted; the record landing at 700ms is then a live holder.
        fs.writeFileSync(lockFile, "");
        const fill = setTimeout(() => {
            fs.writeFileSync(
                lockFile,
                JSON.stringify({ pid: process.ppid, token: "slow-holder", startTime: null, createdAt: Date.now() })
            );
        }, 700);
        const lock = await advanceUntilSettled(timers, acquireInstanceLock(dir));
        clearTimeout(fill);
        assert.equal(lock, null, "slow starter's lock respected, not stolen");
        assert.match(fs.readFileSync(lockFile, "utf-8"), /slow-holder/);
    } finally {
        timers.restore();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("instance lock: old unparseable lock is reclaimed", async () => {
    const dir = tmpDir();
    const timers = installFakeTimers();
    try {
        const lockFile = path.join(dir, ".instance.lock");
        fs.writeFileSync(lockFile, "not a lock record");
        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(lockFile, old, old);
        const lock = await advanceUntilSettled(timers, acquireInstanceLock(dir));
        assert.ok(lock, "mtime past the clear age: stale");
        lock.release();
    } finally {
        timers.restore();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("instance lock: waitMs waits for the relaunch parent to release", async () => {
    const dir = tmpDir();
    const timers = installFakeTimers();
    try {
        const lockFile = path.join(dir, ".instance.lock");
        fs.writeFileSync(
            lockFile,
            JSON.stringify({ pid: process.ppid, token: "parent", startTime: null, createdAt: Date.now() })
        );
        const release = setTimeout(() => fs.unlinkSync(lockFile), 200);
        const lock = await advanceUntilSettled(timers, acquireInstanceLock(dir, { waitMs: 5000 }));
        clearTimeout(release);
        assert.ok(lock);
        lock.release();
    } finally {
        timers.restore();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("shortcut duplicates are case-insensitive within a batch", async () => {
    // Pin non-darwin: on darwin the Cmd twin would also register.
    registerShortcutsBridge(fakeCtx({ platform: "linux" }));
    const result = await invoke("shortcuts", "registerAll", [
        [
            { type: "app", trigger: "Ctrl+Shift+C", action: "COPY", enabled: true },
            { type: "app", trigger: "ctrl+shift+c", action: "PASTE", enabled: true },
        ],
    ]);
    assert.deepEqual(result.registered, ["Ctrl+Shift+C"]);
    assert.deepEqual(result.failed, ["ctrl+shift+c"]);
});

test("setFullscreen persist=false does not write window state", async () => {
    const writes = [];
    let fullscreen = false;
    registerWindowBridge(
        fakeCtx({
            getWin: () => ({
                isFullScreen: () => fullscreen,
                setFullScreen: (on) => {
                    fullscreen = on;
                },
            }),
            writeFileAtomicSync: (file, data) => writes.push([file, data]),
        })
    );
    assert.equal(await invoke("window", "setFullscreen", [true, false]), true);
    assert.equal(fullscreen, true);
    assert.deepEqual(writes, []);
    // Default (and JSON-null optional) still persists.
    assert.equal(await invoke("window", "setFullscreen", [false, null]), false);
    assert.equal(writes.length, 1);
    assert.match(writes[0][1], /"useFullscreen": false/);
});

test("terminal env strips the relaunch handoff flag", () => {
    const env = sanitizeTerminalEnv({ EDEX_RELAUNCH_WAIT: "1", PATH: "/usr/bin" });
    assert.deepEqual(env, { PATH: "/usr/bin" });
});

test("extra terminal exiting during whenListening frees its slot", async () => {
    const { registerTerminalSpawn, terminalRegistry } = require("../../src/bridge/terminal.ts");
    // Shell exits in the bind gap: onclosed fires before
    // whenListening resolves. The slot must come back and no
    // dead terminal may stay registered.
    class FakeTerminal {
        constructor(opts) {
            this.port = opts.port;
            this.token = "t";
            this._ttyExited = false;
            this.onclosed = () => {};
            this.onopened = () => {};
            this.onresized = () => {};
            this.ondisconnected = () => {};
            this.whenListening = new Promise((resolve) =>
                setTimeout(() => {
                    this._ttyExited = true;
                    this.onclosed(0);
                    resolve();
                }, 10)
            );
        }
        close() {}
        handleRendererMessage() {}
    }
    const extraTtys = { 39102: null, 39103: null };
    const ctx = fakeCtx({ fsCaps: { grantRoot() {} } });
    ctx.log = { warn() {}, error() {}, pending() {}, success() {}, complete() {} };
    registerTerminalSpawn(ctx, {
        Terminal: FakeTerminal,
        settings: { shell: "/bin/sh", shellArgs: [], cwd: "/tmp" },
        cleanEnv: {},
        extraTtys,
        getMainTty: () => ({ _cwd: "/tmp" }),
    });
    const result = await invoke("terminal", "spawn");
    assert.equal(result.ok, false);
    assert.deepEqual(extraTtys, { 39102: null, 39103: null });
    assert.equal(terminalRegistry.has(39102), false);
});
