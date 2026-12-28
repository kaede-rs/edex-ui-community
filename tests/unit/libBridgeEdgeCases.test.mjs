import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import * as zlib from "node:zlib";
import { tmpDir } from "./fsHelpers.mjs";
import { installFakeTimers, advanceUntilSettled } from "./fakeTimers.mjs";

const require = createRequire(import.meta.url);
const { isAuthorizedTerminalClient, generateTerminalToken } = require("../../src/lib/terminalAuth.ts");
const { migrateUserData } = require("../../src/lib/migrateUserData.ts");
const { mirrorAssetsAsync } = require("../../src/lib/assetMirror.ts");
const { ensureGeoDb, sha256Hex } = require("../../src/lib/geoDbDownload.ts");
const { acquireInstanceLock } = require("../../src/lib/instanceLock.ts");
const { FsCapabilities } = require("../../src/lib/fsCapabilities.ts");
const { SI_POLL_SCHEDULE, duePollEntries } = require("../../src/lib/siPollSchedule.ts");
const { dispatchInvoke, resetRPCRegistry } = require("../../src/main/rpcRegistry.ts");
const { registerSettingsBridge } = require("../../src/bridge/settings.ts");
const { MAXMIND_UNCHANGED } = require("../../src/shared/settingsSecrets.ts");

test("terminalAuth: multibyte token of equal char length rejects, never throws", () => {
    const token = generateTerminalToken();
    const presented = "é".repeat(token.length);
    assert.equal(
        isAuthorizedTerminalClient({ remoteAddress: "127.0.0.1", protocols: `edex-terminal, ${presented}` }, token),
        false
    );
    assert.equal(
        isAuthorizedTerminalClient({ remoteAddress: "127.0.0.1", protocols: `edex-terminal, ${token}` }, token),
        true
    );
});

test("migrateUserData: a partial migration resumes on the next boot instead of stranding items", () => {
    const oldDir = tmpDir("edex-libbridge-");
    const newDir = tmpDir("edex-libbridge-");
    fs.writeFileSync(path.join(oldDir, "settings.json"), "{}");
    fs.mkdirSync(path.join(oldDir, "themes"));
    fs.writeFileSync(path.join(oldDir, "themes", "a.json"), "{}");
    const big = path.join(oldDir, "themes", "big.json");
    fs.writeFileSync(big, "");
    fs.truncateSync(big, 65 * 1024 * 1024);
    migrateUserData(newDir, oldDir, () => {});
    assert.equal(fs.existsSync(path.join(newDir, "themes", "a.json")), true);
    assert.equal(fs.existsSync(path.join(newDir, "settings.json")), true);
    assert.equal(fs.existsSync(path.join(newDir, "themes", "big.json")), false);
    fs.writeFileSync(big, "{}");
    migrateUserData(newDir, oldDir, () => {});
    assert.equal(fs.existsSync(path.join(newDir, "themes", "big.json")), true);
    assert.equal(fs.existsSync(path.join(newDir, ".edex-migration-pending")), false);
});

test("mirrorAssetsAsync: one failing file neither rejects the mirror nor blocks the rest", async () => {
    const src = tmpDir("edex-libbridge-");
    const dest = tmpDir("edex-libbridge-");
    fs.writeFileSync(path.join(src, "good.json"), "good");
    fs.writeFileSync(path.join(src, "blocked.json"), "blocked");
    fs.mkdirSync(path.join(dest, "blocked.json"));
    await mirrorAssetsAsync(src, dest);
    assert.equal(fs.readFileSync(path.join(dest, "good.json"), "utf-8"), "good");
    assert.equal(fs.existsSync(path.join(dest, ".edex-mirror-manifest")), true);
});

test("mirrorAssetsAsync: oversized dest is preserved without buffering it whole", async () => {
    const src = tmpDir("edex-libbridge-");
    const dest = tmpDir("edex-libbridge-");
    fs.writeFileSync(path.join(src, "theme.json"), "{}");
    const bigDest = path.join(dest, "theme.json");
    fs.writeFileSync(bigDest, "");
    fs.truncateSync(bigDest, 32 * 1024 * 1024);
    await mirrorAssetsAsync(src, dest);
    assert.equal(fs.statSync(bigDest).size, 32 * 1024 * 1024);
});

function tarGzWith(name, content) {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "utf8");
    header.write(content.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    header[156] = "0".charCodeAt(0);
    const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512);
    content.copy(padded);
    return zlib.gzipSync(Buffer.concat([header, padded, Buffer.alloc(1024)]));
}

const GEO_NOW = 1_800_000_000_000;
const GEO_CREDS = { accountId: "123456", licenseKey: "secret-key" };

test("ensureGeoDb: unchanged checksum skips the tarball download", async () => {
    const dir = tmpDir("edex-libbridge-");
    const tarball = tarGzWith("GeoLite2-City.mmdb", Buffer.from("db-bytes"));
    const checksum = sha256Hex(tarball);
    let calls = 0;
    const fetchImpl = async (url) => {
        calls++;
        if (String(url).includes("sha256")) return new Response(`${checksum}  GeoLite2-City.tar.gz`);
        return new Response(tarball);
    };
    await ensureGeoDb(dir, { ...GEO_CREDS, fetchImpl, now: GEO_NOW });
    assert.equal(calls, 2);
    // Next day: checksum endpoint says the same release; no 30MB re-download.
    await ensureGeoDb(dir, { ...GEO_CREDS, fetchImpl, now: GEO_NOW + 25 * 60 * 60 * 1000 });
    assert.equal(calls, 3);
});

test("ensureGeoDb: Authorization is stripped on cross-origin redirect", async () => {
    const dir = tmpDir("edex-libbridge-");
    const tarball = tarGzWith("GeoLite2-City.mmdb", Buffer.from("db-bytes"));
    const checksum = sha256Hex(tarball);
    const seen = [];
    const fetchImpl = async (url, opts = {}) => {
        seen.push({ url: String(url), auth: opts.headers?.Authorization ?? null });
        if (String(url).startsWith("https://download.maxmind.com")) {
            return new Response(null, {
                status: 302,
                headers: { location: `https://cdn.example.test${new URL(String(url)).search}` },
            });
        }
        if (String(url).includes("sha256")) return new Response(`${checksum}  GeoLite2-City.tar.gz`);
        return new Response(tarball);
    };
    await ensureGeoDb(dir, { ...GEO_CREDS, fetchImpl, now: GEO_NOW });
    const crossOrigin = seen.filter((call) => call.url.startsWith("https://cdn.example.test"));
    assert.ok(crossOrigin.length >= 2);
    assert.ok(crossOrigin.every((call) => call.auth === null));
});

test("instanceLock: a lockfile with a non-positive pid is stale, not a live holder", async () => {
    const dir = tmpDir("edex-libbridge-");
    fs.writeFileSync(
        path.join(dir, ".instance.lock"),
        JSON.stringify({ pid: -1, token: "x", startTime: null, createdAt: Date.now() })
    );
    // Fake time: the unparseable-record grace (500ms) and
    // clear age (1s) are waited out on the manual clock.
    const timers = installFakeTimers();
    try {
        const lock = await advanceUntilSettled(timers, acquireInstanceLock(dir));
        assert.ok(lock);
        lock.release();
    } finally {
        timers.restore();
    }
});

test("instanceLock: re-registering onFocusRequest does not leak the old watcher", async () => {
    const dir = tmpDir("edex-libbridge-");
    const lock = await acquireInstanceLock(dir);
    assert.ok(lock);
    let first = 0;
    let second = 0;
    lock.onFocusRequest(() => first++);
    lock.onFocusRequest(() => second++);
    lock.release();
    fs.writeFileSync(path.join(dir, ".instance.focus"), String(Date.now()));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(first, 0);
    assert.equal(second, 0);
});

test("write confirmation: scripts, *.config.* and executable files prompt", () => {
    // Fake fs + POSIX path/platform: the exec-bit verdict must not
    // depend on the host (Windows stat has no exec bit, chmod is a
    // no-op there), only on the mode the judgement reads.
    const modes = new Map([["/home/u/project/note.txt", 0o755]]);
    const caps = new FsCapabilities({
        platform: "linux",
        pathImpl: path.posix,
        fsImpl: {
            realpathSync: (p) => p,
            statSync: (p) => {
                if (!modes.has(p)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
                return { mode: modes.get(p), dev: 1, ino: 1 };
            },
        },
    });
    for (const name of [
        "run.sh",
        "deploy.ps1",
        "job.bat",
        "vite.config.ts",
        "app.config.json",
        "tool.desktop",
        "tsconfig.json",
        "tsconfig.app.json",
    ]) {
        assert.equal(caps.requiresWriteConfirmation(`/home/u/project/${name}`), true, name);
    }
    // Inert lookalikes: backups/notes a tool never executes.
    // (tsconfigfoo.json prompts as generic .json config now.)
    for (const name of ["my.config.backup.txt", "vite.config.ts.bak", "notes.config.md"]) {
        assert.equal(caps.requiresWriteConfirmation(`/home/u/project/${name}`), false, name);
    }
    assert.equal(caps.requiresWriteConfirmation("/home/u/project/index.ts"), true, "ordinary source prompts");
    assert.equal(caps.requiresWriteConfirmation("/home/u/project/notes.md"), false);
    assert.equal(caps.requiresWriteConfirmation("/home/u/project/note.txt"), true, "exec bit prompts");
    modes.set("/home/u/project/note.txt", 0o644);
    assert.equal(caps.requiresWriteConfirmation("/home/u/project/note.txt"), false, "no exec bit, no prompt");
});

test("si poll: cpuTemperature is not polled on win32 (value discarded there)", () => {
    const due = duePollEntries(SI_POLL_SCHEDULE, new Map(), Date.now(), true, "win32");
    assert.equal(
        due.some((entry) => entry.type === "cpuTemperature"),
        false
    );
    const dueLinux = duePollEntries(SI_POLL_SCHEDULE, new Map(), Date.now(), true, "linux");
    assert.equal(
        dueLinux.some((entry) => entry.type === "cpuTemperature"),
        true
    );
});

test("saveSettings: unreadable baseline with sentinel credentials refuses instead of wiping them", async () => {
    resetRPCRegistry();
    let written = null;
    registerSettingsBridge({
        paths: {
            settingsFile: "settings.json",
            shortcutsFile: "shortcuts.json",
            lastWindowStateFile: "lastWindowState.json",
            userDataDir: "/nonexistent",
        },
        readSettingsSync: () => ({}),
        validateSettingsSemantics: async () => {},
        readJsonFile: () => {
            const err = new Error("corrupt");
            err.code = "EACCES";
            throw err;
        },
        writeFileAtomicSync: (file, data) => {
            written = JSON.parse(data);
        },
        confirmInMain: async () => ({ allowed: true }),
        reject: (message) => {
            throw new Error(message);
        },
        log: { warn() {}, note() {}, debug() {}, info() {} },
    });
    await assert.rejects(
        dispatchInvoke({
            ns: "settings",
            method: "saveSettings",
            args: [{ shell: "/bin/bash", maxmindAccountId: MAXMIND_UNCHANGED, maxmindLicenseKey: MAXMIND_UNCHANGED }],
        }),
        /could not be read/
    );
    assert.equal(written, null);
});

test("watchDir: a failing re-watch keeps the existing watcher, pushes coalesce", async () => {
    const { registerFsBridge } = require("../../src/bridge/fs.ts");
    resetRPCRegistry();
    const dir = tmpDir("edex-libbridge-");
    const pushes = [];
    registerFsBridge({
        fsCaps: {
            canWatch: () => true,
            setMountRoots() {},
        },
        requireAbsolutePath: (value) => value,
        reject: (message) => {
            throw new Error(message);
        },
        confirmInMain: async () => ({ allowed: true }),
        log: { warn() {}, note() {}, debug() {}, info() {} },
        pushToRenderer: (channel, eventType, filename) => pushes.push([channel, eventType, filename]),
    });
    const invokeFs = (method, args) => dispatchInvoke({ ns: "fs", method, args });
    await invokeFs("watchDir", [dir]);
    await assert.rejects(invokeFs("watchDir", [path.join(dir, "does-not-exist")]));
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(dir, `f${i}.txt`), "x");
    await new Promise((resolve) => setTimeout(resolve, 350));
    await invokeFs("unwatch", []);
    assert.ok(pushes.length >= 1, "existing watcher still reports changes");
    assert.ok(pushes.length <= 2, `burst coalesced, got ${pushes.length} pushes`);
});
