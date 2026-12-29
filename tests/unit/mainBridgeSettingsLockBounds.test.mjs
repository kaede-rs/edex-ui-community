// Twelfth review round, main/bridge/lib: saveSettings mutex,
// instanceLock release, pending-bytes cap, embedded-IPv4
// classification, trusted release-page shape, openPath file
// types, override confirm sanitizing, ipcGuard early abort,
// worker-side process views, safeLog levels.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fakeCtx, invoke } from "./bridgeHelpers.mjs";

const require = createRequire(import.meta.url);
const { registerSettingsBridge, registerSettingsOverrides } = require("../../src/bridge/settings.ts");
const { registerShellBridge } = require("../../src/bridge/shell.ts");
const { acquireInstanceLock } = require("../../src/lib/instanceLock.ts");
const { registerFileBytes } = require("../../src/main/fileBytesServer.ts");
const { isPublicIp } = require("../../src/lib/ipAddress.ts");
const { assertPayload } = require("../../src/lib/ipcGuard.ts");
const { safeLog } = require("../../src/lib/safeLog.ts");
const { SysinfoService } = require("../../src/main/sysinfo.ts");

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("saveSettings: concurrent saves serialize, second cannot land during first confirm", async () => {
    let stored = { theme: "stored" };
    const writes = [];
    let releaseFirst;
    let confirms = 0;
    const ctx = fakeCtx({
        readJsonFile: () => stored,
        writeFileAtomicSync: (_file, text) => {
            writes.push(JSON.parse(text).theme);
            stored = JSON.parse(text);
        },
        confirmInMain: async () => {
            confirms++;
            if (confirms === 1) await new Promise((resolve) => (releaseFirst = resolve));
            return { allowed: true };
        },
    });
    registerSettingsBridge(ctx);
    const first = invoke("settings", "saveSettings", [{ theme: "first" }]);
    await tick();
    const second = invoke("settings", "saveSettings", [{ theme: "second" }]);
    await tick();
    await tick();
    assert.deepEqual(writes, [], "second save wrote while first confirm was still open");
    releaseFirst();
    await Promise.all([first, second]);
    assert.deepEqual(writes, ["first", "second"], "writes land in invocation order, no lost update");
    assert.equal(stored.theme, "second");
});

test("saveSettings: queue is capped behind an open confirm", async () => {
    let stored = { theme: "stored" };
    let releaseFirst;
    let confirms = 0;
    const ctx = fakeCtx({
        readJsonFile: () => stored,
        writeFileAtomicSync: (_file, text) => {
            stored = JSON.parse(text);
        },
        confirmInMain: async () => {
            confirms++;
            if (confirms === 1) await new Promise((resolve) => (releaseFirst = resolve));
            return { allowed: true };
        },
    });
    registerSettingsBridge(ctx);
    const queued = [];
    for (let i = 0; i < 8; i++) queued.push(invoke("settings", "saveSettings", [{ theme: `t${i}` }]));
    await tick();
    await assert.rejects(invoke("settings", "saveSettings", [{ theme: "overflow" }]), /too many saves/);
    releaseFirst();
    await Promise.all(queued);
    assert.equal(stored.theme, "t7");
});

test("instanceLock release: unreadable successor lock is restored, not deleted", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edex-lock-release-"));
    try {
        const lock = await acquireInstanceLock(dir);
        assert.ok(lock);
        // Successor took the slot; its record is too large to read
        // back (non-ENOENT read failure), so release cannot prove
        // the moved file is ours and must put it back.
        const successor = "x".repeat(70 * 1024);
        fs.writeFileSync(path.join(dir, ".instance.lock"), successor);
        lock.release();
        assert.equal(fs.readFileSync(path.join(dir, ".instance.lock"), "utf-8"), successor);
        assert.deepEqual(
            fs.readdirSync(dir).filter((name) => name.includes(".release-")),
            [],
            "no displaced copy left behind"
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("fileBytes pending map is capped with soonest-expiring eviction", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edex-pending-"));
    try {
        const file = path.join(dir, "doc.pdf");
        fs.writeFileSync(file, "pdf-bytes");
        const stat = fs.statSync(file);
        const identity = { dev: stat.dev, ino: stat.ino, nlink: stat.nlink };
        const markers = [];
        for (let i = 0; i < 300; i++) markers.push(registerFileBytes(file, stat.size, 1024, identity));
        const oldest = await fetch(markers[0].__edexBytesUrl);
        assert.equal(oldest.status, 410, "oldest pending entry evicted past the cap");
        const newest = await fetch(markers.at(-1).__edexBytesUrl);
        assert.equal(newest.status, 200, "newest pending entry still serves");
        assert.equal(await newest.text(), "pdf-bytes");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("isPublicIp: IPv4-compatible, NAT64-embedded and site-local are not public", () => {
    for (const ip of [
        "::127.0.0.1",
        "::7f00:1",
        "::10.0.0.1",
        "::192.168.0.1",
        "64:ff9b::a00:1", // NAT64 well-known prefix embedding 10.0.0.1
        "64:ff9b::c0a8:101",
        "64:ff9b:1::1", // local-use NAT64
        "fec0::1", // site-local fec0::/10
        "feff::1",
    ]) {
        assert.equal(isPublicIp(ip), false, ip);
    }
    assert.equal(isPublicIp("::8.8.8.8"), true, "compatible form of a public IPv4 stays public");
    assert.equal(isPublicIp("64:ff9b::808:808"), true, "NAT64 embedding 8.8.8.8 stays public");
});

test("openExternal: only the release page shape is trusted, download assets confirm", async () => {
    const opened = [];
    let confirms = 0;
    const ctx = fakeCtx({
        confirmInMain: async () => {
            confirms++;
            return { allowed: true };
        },
        openExternal: (url) => {
            opened.push(url);
            return true;
        },
    });
    registerShellBridge(ctx);
    await invoke("shell", "openExternal", ["https://github.com/kaede-rs/edex-ui-community/releases/tag/v4.0.0"]);
    await invoke("shell", "openExternal", ["https://github.com/kaede-rs/edex-ui-community/releases/latest"]);
    assert.equal(confirms, 0, "release pages open without a dialog");
    await invoke("shell", "openExternal", [
        "https://github.com/kaede-rs/edex-ui-community/releases/download/v4.0.0/linux-x64-eDEX-UICommunity-Setup.tar.gz",
    ]);
    assert.equal(confirms, 1, "download asset confirms before the OS opener");
    await invoke("shell", "openExternal", ["https://github.com/kaede-rs/edex-ui-community/releases/tag/v4.0.0?x=1"]);
    assert.equal(confirms, 2, "query string leaves the trusted shape");
    assert.equal(opened.length, 4);
});

test("openPath: FIFO and other non-regular, non-directory targets are denied", async (t) => {
    if (process.platform === "win32") return t.skip("no mkfifo on win32");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edex-openpath-"));
    try {
        const fifo = path.join(dir, "pipe.txt");
        const { execFileSync } = await import("node:child_process");
        execFileSync("mkfifo", [fifo]);
        let opened = 0;
        const ctx = fakeCtx({
            fsCaps: { canOpen: () => true, isProtected: () => false },
            openPath: () => {
                opened++;
                return true;
            },
        });
        registerShellBridge(ctx);
        await assert.rejects(invoke("shell", "openPath", [fifo]), /openPath denied/);
        assert.equal(opened, 0, "FIFO never reaches the OS opener");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("settings override confirm detail sanitizes the stored effective value", async () => {
    let detail = "";
    const ctx = fakeCtx({
        readJsonFile: () => ({ theme: "tron\n[info] forged\u202e" }),
        requireName: (value) => value,
        confirmInMain: async (_title, text) => {
            detail = text;
            return { allowed: true };
        },
    });
    registerSettingsOverrides(ctx);
    await invoke("settings", "setThemeOverride", ["other"]);
    assert.ok(!detail.includes("\n[info] forged"), `stored newline forged a dialog line: ${JSON.stringify(detail)}`);
    assert.ok(detail.includes("\u240a"), "newline shown as the visible marker");
});

test("ipcGuard aborts as soon as the running estimate passes the cap", () => {
    let touched = 0;
    const payload = {};
    // 8 MiB of string estimate in the first key alone is under
    // the 12 MiB cap; the second pushes past it, so the third
    // getter must never run.
    Object.defineProperty(payload, "a", { enumerable: true, get: () => "x".repeat(4 * 1024 * 1024) });
    Object.defineProperty(payload, "b", { enumerable: true, get: () => "x".repeat(4 * 1024 * 1024) });
    Object.defineProperty(payload, "c", {
        enumerable: true,
        get: () => {
            touched++;
            return "x";
        },
    });
    assert.throws(() => assertPayload([payload]), /IPC payload too large/);
    assert.equal(touched, 0, "estimate kept walking after the cap was already exceeded");
});

test("sysinfo process views dispatch as one worker-side bundle request", async () => {
    const seen = [];
    const rows = Array.from({ length: 40 }, (_, i) => ({
        pid: i + 1,
        name: i % 2 ? "dup" : `proc${i}`,
        cpu: i,
        mem: i / 10,
        command: "secret-argv",
    }));
    const svc = new SysinfoService(() => {}, {
        execute: async (type) => {
            seen.push(type);
            return { all: 40, running: 1, list: rows };
        },
    });
    try {
        const [top, agg, count] = await Promise.all([
            svc.call("processesTop"),
            svc.call("processesAggTop"),
            svc.call("processesCount"),
        ]);
        assert.deepEqual(seen, ["processesViews"], "one dispatch for all three views");
        assert.equal(top.list.length, 25);
        assert.equal(top.list[0].cpu, 39);
        assert.deepEqual(count, { all: 40 });
        const dup = agg.list.find((row) => row.name === "dup");
        assert.equal(
            dup.cpu,
            rows.filter((r) => r.name === "dup").reduce((sum, r) => sum + r.cpu, 0)
        );
        assert.ok(!JSON.stringify(top).includes("secret-argv"));
    } finally {
        svc.dispose();
    }
});

test("safeLog.level writes any boot level through the same sanitizer", () => {
    const lines = [];
    const original = console.log;
    console.log = (...args) => lines.push(args.join(" "));
    try {
        safeLog.level("success", "done\n[info] forged");
    } finally {
        console.log = original;
    }
    assert.deepEqual(lines, ["[success] done\u240a[info] forged"]);
});
