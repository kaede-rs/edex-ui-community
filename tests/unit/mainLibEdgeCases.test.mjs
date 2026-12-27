// Main/lib edge cases: FIFO open, unreadable settings baseline,
// geo DB integrity on checksum-skip, migration marker permanence,
// sysinfo abnormal-termination cap, synthesized exec bits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { tmpDir, trySymlink } from "./fsHelpers.mjs";

const require = createRequire(import.meta.url);
const { registerFileBytes } = require("../../src/main/fileBytesServer.ts");
const { registerSettingsBridge } = require("../../src/bridge/settings.ts");
const { dispatchInvoke, resetRPCRegistry } = require("../../src/main/rpcRegistry.ts");
const { ensureGeoDb, sha256Hex, REFRESH_INTERVAL_MS } = require("../../src/lib/geoDbDownload.ts");
const { migrateUserData } = require("../../src/lib/migrateUserData.ts");
const { FsCapabilities } = require("../../src/lib/fsCapabilities.ts");
const { SysinfoService } = require("../../src/main/sysinfo.ts");

test("fileBytes: path swapped for a FIFO after registration refuses instead of blocking the open", async (t) => {
    if (process.platform === "win32") return t.skip("no FIFO on win32");
    const dir = tmpDir("edex-mainlib-");
    const file = path.join(dir, "doc.pdf");
    fs.writeFileSync(file, "pdf-bytes");
    const stat = fs.statSync(file);
    const marker = registerFileBytes(file, stat.size, 1024, { dev: stat.dev, ino: stat.ino, nlink: stat.nlink });
    fs.unlinkSync(file);
    try {
        execFileSync("mkfifo", [file]);
    } catch {
        return t.skip("mkfifo unavailable");
    }
    const response = await fetch(marker.__edexBytesUrl, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 410);
});

function settingsCtx({ readJsonFile, confirmInMain, writes }) {
    resetRPCRegistry();
    registerSettingsBridge({
        paths: {
            settingsFile: "settings.json",
            shortcutsFile: "shortcuts.json",
            lastWindowStateFile: "lastWindowState.json",
            userDataDir: "/nonexistent",
        },
        readSettingsSync: () => ({}),
        validateSettingsSemantics: async () => {},
        readJsonFile,
        writeFileAtomicSync: (file, data) => writes.push(JSON.parse(data)),
        confirmInMain,
        reject: (message) => {
            throw new Error(message);
        },
        log: { warn() {}, note() {}, debug() {}, info() {} },
    });
    return (settings) => dispatchInvoke({ ns: "settings", method: "saveSettings", args: [settings] });
}

test("saveSettings: unreadable baseline without sentinel confirms the overwrite, denial writes nothing", async () => {
    const writes = [];
    const confirms = [];
    const save = settingsCtx({
        readJsonFile: () => {
            const err = new Error("corrupt");
            err.code = "EACCES";
            throw err;
        },
        confirmInMain: async (title, detail) => {
            confirms.push({ title, detail });
            return { allowed: false, reason: "denied" };
        },
        writes,
    });
    // Empty credentials, no sentinel: against an empty baseline this
    // looks like a no-op, but it would wipe the stored credentials.
    await assert.rejects(save({ maxmindAccountId: "", maxmindLicenseKey: "" }));
    assert.equal(confirms.length, 1);
    assert.match(confirms[0].detail, /unreadable current settings file/);
    assert.match(confirms[0].detail, /including any stored credentials/);
    assert.equal(writes.length, 0);
});

test("saveSettings: unreadable baseline overwrite proceeds only after Allow; ENOENT baseline stays silent", async () => {
    const writes = [];
    let confirms = 0;
    const saveUnreadable = settingsCtx({
        readJsonFile: () => {
            const err = new Error("corrupt");
            err.code = "EACCES";
            throw err;
        },
        confirmInMain: async () => {
            confirms++;
            return { allowed: true };
        },
        writes,
    });
    await saveUnreadable({ maxmindAccountId: "", maxmindLicenseKey: "" });
    assert.equal(confirms, 1);
    assert.equal(writes.length, 1);

    const saveFresh = settingsCtx({
        readJsonFile: () => {
            const err = new Error("missing");
            err.code = "ENOENT";
            throw err;
        },
        confirmInMain: async () => {
            confirms++;
            return { allowed: true };
        },
        writes,
    });
    await saveFresh({ maxmindAccountId: "", maxmindLicenseKey: "" });
    assert.equal(confirms, 1, "fresh config must not prompt");
    assert.equal(writes.length, 2);
});

// --- geo DB ---

const NOW = 1_800_000_000_000;
const CREDS = { accountId: "123456", licenseKey: "test-license-key" };
const DB_BYTES = Buffer.from("fake-mmdb-contents".repeat(100));

function tarGzDb(dbBytes) {
    const header = Buffer.alloc(512);
    header.write("GeoLite2-City/GeoLite2-City.mmdb", 0, 100, "utf8");
    header.write(dbBytes.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    const padded = Buffer.alloc(Math.ceil(dbBytes.length / 512) * 512);
    dbBytes.copy(padded);
    return zlib.gzipSync(Buffer.concat([header, padded, Buffer.alloc(1024)]));
}

function seedGeo(dir, { dbBytes = DB_BYTES, dbHash = sha256Hex(DB_BYTES), tarballChecksum }) {
    fs.writeFileSync(path.join(dir, "GeoLite2-City.mmdb"), dbBytes);
    const downloadedAt = NOW - 2 * REFRESH_INTERVAL_MS;
    fs.writeFileSync(
        path.join(dir, "GeoLite2-City.meta.json"),
        JSON.stringify({ downloadedAt, lastCheckedAt: downloadedAt })
    );
    fs.writeFileSync(path.join(dir, "GeoLite2-City.sha256"), tarballChecksum);
    if (dbHash !== null) fs.writeFileSync(path.join(dir, "GeoLite2-City.mmdb.sha256"), dbHash);
}

function geoFetch(tarball, calls) {
    return async (url) => {
        calls.push(url);
        if (url.includes("suffix=tar.gz.sha256")) {
            return {
                ok: true,
                status: 200,
                headers: { get: () => null },
                arrayBuffer: async () => Buffer.from(`${sha256Hex(tarball)}  GeoLite2-City.tar.gz\n`),
            };
        }
        return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => tarball };
    };
}

test("ensureGeoDb: checksum match with intact DB skips the tarball and renews downloadedAt", async () => {
    const dir = tmpDir("edex-mainlib-geo-");
    const tarball = tarGzDb(DB_BYTES);
    seedGeo(dir, { tarballChecksum: sha256Hex(tarball) });
    const calls = [];
    const dbPath = await ensureGeoDb(dir, { ...CREDS, fetchImpl: geoFetch(tarball, calls), now: NOW });
    assert.equal(dbPath, path.join(dir, "GeoLite2-City.mmdb"));
    assert.equal(calls.length, 1, "checksum endpoint only");
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "GeoLite2-City.meta.json"), "utf8"));
    assert.deepEqual(meta, { downloadedAt: NOW, lastCheckedAt: NOW });
});

test("ensureGeoDb: checksum match with corrupted DB re-downloads instead of renewing its age", async () => {
    const dir = tmpDir("edex-mainlib-geo-");
    const tarball = tarGzDb(DB_BYTES);
    // Same size, wrong bytes: size alone would have passed.
    seedGeo(dir, { dbBytes: Buffer.alloc(DB_BYTES.length, 0x41), tarballChecksum: sha256Hex(tarball) });
    const calls = [];
    const dbPath = await ensureGeoDb(dir, { ...CREDS, fetchImpl: geoFetch(tarball, calls), now: NOW });
    assert.equal(calls.length, 2, "tarball re-downloaded");
    assert.deepEqual(fs.readFileSync(dbPath), DB_BYTES);
    assert.equal(fs.readFileSync(path.join(dir, "GeoLite2-City.mmdb.sha256"), "utf8"), sha256Hex(DB_BYTES));
});

test("ensureGeoDb: legacy copy without a DB hash re-downloads once to establish it", async () => {
    const dir = tmpDir("edex-mainlib-geo-");
    const tarball = tarGzDb(DB_BYTES);
    seedGeo(dir, { dbHash: null, tarballChecksum: sha256Hex(tarball) });
    const calls = [];
    await ensureGeoDb(dir, { ...CREDS, fetchImpl: geoFetch(tarball, calls), now: NOW });
    assert.equal(calls.length, 2);
    assert.equal(fs.readFileSync(path.join(dir, "GeoLite2-City.mmdb.sha256"), "utf8"), sha256Hex(DB_BYTES));
});

test("ensureGeoDb: redirect response body is cancelled before the next hop", async () => {
    const dir = tmpDir("edex-mainlib-geo-");
    const tarball = tarGzDb(DB_BYTES);
    let cancels = 0;
    let hops = 0;
    const fetchImpl = async (url) => {
        hops++;
        if (hops === 1) {
            return {
                ok: false,
                status: 302,
                headers: { get: (name) => (name === "location" ? "https://cdn.example.test/checksum" : null) },
                body: {
                    cancel: async () => {
                        cancels++;
                    },
                },
            };
        }
        if (hops === 2) {
            return {
                ok: true,
                status: 200,
                headers: { get: () => null },
                arrayBuffer: async () => Buffer.from(`${sha256Hex(tarball)}  GeoLite2-City.tar.gz\n`),
            };
        }
        return geoFetch(tarball, [])(url);
    };
    await ensureGeoDb(dir, { ...CREDS, fetchImpl, now: NOW });
    assert.equal(cancels, 1);
});

// --- migration ---

test("migrateUserData: permanent failures give up after the attempt cap; deleted items then stay deleted", () => {
    const base = tmpDir("edex-mainlib-migrate-");
    const oldDir = path.join(base, "old");
    const newDir = path.join(base, "new");
    fs.mkdirSync(path.join(oldDir, "themes"), { recursive: true });
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, "settings.json"), "{}");
    fs.writeFileSync(path.join(oldDir, "themes", "custom.json"), "{}");
    // Oversized theme (sparse): a permanent failure.
    const big = path.join(oldDir, "themes", "big.json");
    fs.writeFileSync(big, "");
    fs.truncateSync(big, 65 * 1024 * 1024);

    const copied = migrateUserData(newDir, oldDir, () => {});
    assert.ok(copied.includes("settings.json") && copied.includes("themes/custom.json"));
    const marker = path.join(newDir, ".edex-migration-pending");
    assert.equal(fs.existsSync(marker), true, "marker held while attempts remain");

    // Boots 2 and 3 still retry the oversized item; after the cap
    // the marker is dropped and migration stops re-running.
    migrateUserData(newDir, oldDir, () => {});
    assert.equal(fs.existsSync(marker), true);
    migrateUserData(newDir, oldDir, () => {});
    assert.equal(fs.existsSync(marker), false, "marker dropped at the attempt cap");

    fs.unlinkSync(path.join(newDir, "themes", "custom.json"));
    assert.deepEqual(
        migrateUserData(newDir, oldDir, () => {}),
        []
    );
    assert.equal(fs.existsSync(path.join(newDir, "themes", "custom.json")), false, "deleted theme stays deleted");
});

test("migrateUserData: corrupt marker attempts are clamped to the cap", () => {
    const base = tmpDir("edex-mainlib-migrate-");
    const oldDir = path.join(base, "old");
    const newDir = path.join(base, "new");
    fs.mkdirSync(path.join(oldDir, "themes"), { recursive: true });
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, "settings.json"), "{}");
    fs.writeFileSync(path.join(newDir, "settings.json"), "{}");
    const big = path.join(oldDir, "themes", "big.json");
    fs.writeFileSync(big, "");
    fs.truncateSync(big, 65 * 1024 * 1024);
    const marker = path.join(newDir, ".edex-migration-pending");
    // Negative attempts must not stretch the 3-boot cap to ~100.
    fs.writeFileSync(marker, `${path.resolve(oldDir)}\n-100`);
    migrateUserData(newDir, oldDir, () => {});
    migrateUserData(newDir, oldDir, () => {});
    migrateUserData(newDir, oldDir, () => {});
    assert.equal(fs.existsSync(marker), false, "marker dropped at the cap despite negative attempts");
});

test("migrateUserData: marker source with trailing space still resumes", (t) => {
    if (process.platform === "win32") return t.skip("win32 strips trailing spaces in names");
    const base = tmpDir("edex-mainlib-migrate-");
    const oldDir = path.join(base, "old ");
    const newDir = path.join(base, "new");
    fs.mkdirSync(path.join(oldDir, "themes"), { recursive: true });
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, "settings.json"), "{}");
    fs.writeFileSync(path.join(oldDir, "themes", "custom.json"), "{}");
    fs.writeFileSync(path.join(newDir, "settings.json"), "{}");
    fs.writeFileSync(path.join(newDir, ".edex-migration-pending"), `${path.resolve(oldDir)}\n0`);
    const copied = migrateUserData(newDir, oldDir, () => {});
    assert.ok(copied.includes("themes/custom.json"), "resumed from the untrimmed source path");
});

test("migrateUserData: pending marker is written atomically, never through a planted symlink", () => {
    const source = fs.readFileSync(new URL("../../src/lib/migrateUserData.ts", import.meta.url), "utf8");
    assert.match(source, /writeFileAtomicSync\(pendingFile,/);
    assert.doesNotMatch(source, /writeFileSync\(pendingFile/);
});

test("migrateUserData: rewriting a symlinked marker replaces the link, never its target", (t) => {
    const base = tmpDir("edex-mainlib-migrate-");
    const oldDir = path.join(base, "old");
    const newDir = path.join(base, "new");
    fs.mkdirSync(path.join(oldDir, "themes"), { recursive: true });
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, "settings.json"), "{}");
    fs.writeFileSync(path.join(newDir, "settings.json"), "{}");
    const big = path.join(oldDir, "themes", "big.json");
    fs.writeFileSync(big, "");
    fs.truncateSync(big, 65 * 1024 * 1024);
    const victim = path.join(base, "victim.txt");
    fs.writeFileSync(victim, path.resolve(oldDir));
    if (!trySymlink(victim, path.join(newDir, ".edex-migration-pending"))) {
        return t.skip("symlink creation needs privilege");
    }
    migrateUserData(newDir, oldDir, () => {});
    const marker = path.join(newDir, ".edex-migration-pending");
    assert.equal(fs.lstatSync(marker).isSymbolicLink(), false, "marker is now a regular file");
    assert.equal(
        fs.readFileSync(marker, "utf8"),
        `${path.resolve(oldDir)}
1`
    );
    assert.equal(fs.readFileSync(victim, "utf8"), path.resolve(oldDir), "symlink target untouched");
});

// --- fsCapabilities exec bits ---

function fakeCaps({ platform, statfsType }) {
    return new FsCapabilities({
        platform,
        pathImpl: platform === "win32" ? path.win32 : path.posix,
        fsImpl: {
            realpathSync: (p) => p,
            statSync: () => ({ dev: 1, ino: 2, mode: 0o100777 }),
            ...(statfsType === undefined ? {} : { statfsSync: () => ({ type: statfsType }) }),
        },
    });
}

test("requiresWriteConfirmation: synthesized exec bits (win32, FAT/exFAT/NTFS mounts) do not prompt", () => {
    assert.equal(fakeCaps({ platform: "win32" }).requiresWriteConfirmation("C:\\Users\\u\\note.txt"), false);
    for (const type of [0x4d44, 0x2011bab0, 0x7366746e]) {
        assert.equal(
            fakeCaps({ platform: "linux", statfsType: type }).requiresWriteConfirmation("/mnt/usb/note.txt"),
            false,
            `statfs type ${type.toString(16)}`
        );
    }
    // Real exec bits still prompt: ext4, FUSE (sshfs/ntfs-3g ambiguous), unknown.
    assert.equal(fakeCaps({ platform: "linux", statfsType: 0xef53 }).requiresWriteConfirmation("/home/u/tool"), true);
    assert.equal(
        fakeCaps({ platform: "linux", statfsType: 0x65735546 }).requiresWriteConfirmation("/mnt/ssh/tool"),
        true
    );
    assert.equal(fakeCaps({ platform: "linux" }).requiresWriteConfirmation("/home/u/tool"), true);
});

// --- sysinfo ---

test("sysinfo: fallback powershell is released on dispose; abnormal terminations cap respawn", async () => {
    const logs = [];
    const svc = new SysinfoService(() => {}, {
        platform: "win32",
        execute: async () => ({}),
        log: {
            info: (...args) => logs.push(args.join(" ")),
            warn: (...args) => logs.push(args.join(" ")),
            error: (...args) => logs.push(args.join(" ")),
        },
    });
    let releases = 0;
    svc.siFallbackModule = {
        powerShellRelease: () => {
            releases++;
        },
    };
    svc.fallbackPowerShellStarted = true;

    const entry = { intentionalStop: false, exited: false };
    svc.noteAbnormalTermination(entry, "watchdog timeout");
    svc.noteAbnormalTermination(entry, "watchdog timeout");
    assert.equal(svc.spawnWorker === undefined, false);
    svc.noteAbnormalTermination(entry, "watchdog timeout");
    assert.ok(svc.abnormalCooldownUntil > Date.now(), "cooldown engaged after 3 abnormal terminations");
    assert.equal(svc.spawnWorker(), null, "no respawn during cooldown");
    assert.ok(logs.some((line) => line.includes("powershell.exe may be orphaned")));

    svc.dispose();
    assert.equal(releases, 1, "dispose releases the fallback powershell");
    assert.equal(svc.fallbackPowerShellStarted, false);
});

test("sysinfo: fallback starts powershell on win32 and dispose-path terminate timer is ref'd", () => {
    const source = fs.readFileSync(new URL("../../src/main/sysinfo.ts", import.meta.url), "utf8");
    assert.match(source, /powerShell\.powerShellStart\?\.\(\)/);
    assert.match(source, /this\.terminateWorker\(entry, true\)/);
    assert.match(source, /if \(!keepAlive\) timer\.unref\(\)/);
    // No immediate terminate left on the watchdog/onerror paths.
    assert.doesNotMatch(source, /dispatchEntry\.worker\.terminate\(\)/);
    assert.doesNotMatch(source, /^\s+worker\.terminate\(\);/m);
});

test("assets/boot: realpath goes through canonicalRealpathSync (8.3 spelling unified)", () => {
    for (const rel of ["../../src/bridge/assets.ts", "../../src/main/boot.ts"]) {
        const source = fs.readFileSync(new URL(rel, import.meta.url), "utf8");
        assert.match(source, /canonicalRealpathSync\(/, rel);
        assert.doesNotMatch(source, /fs\.realpathSync\(/, rel);
    }
});
