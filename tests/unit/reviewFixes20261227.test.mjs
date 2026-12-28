// Regression tests for the 2026-12-27 review findings: geo op
// serialization, instance-lock release/heartbeat races, terminal ack
// strictness, numeric guards, sensitive-path gaps, confirm-text
// newline marking, boot shell/env/resize helpers, update asset pick.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { tmpDir as makeTmpDir } from "./fsHelpers.mjs";
import { formatDiskSize } from "../../src/lib/formatBytes.ts";
import { terminalFontSize } from "../../src/lib/terminalFontSize.ts";
import { createCachedCall } from "../../src/lib/cachedCall.ts";
import { SI_POLL_SCHEDULE, duePollEntries, diffPushValue, hasCpuTemperature } from "../../src/lib/siPollSchedule.ts";
import { sanitizeConfirmText, sanitizeConfirmDetail } from "../../src/lib/confirmText.ts";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { hasWriteConfirmExtension } from "../../src/lib/openPathPolicy.ts";
import { mergeTerminalEnv } from "../../src/lib/terminalEnv.ts";
import { shellArgsAfterFallback } from "../../src/lib/bootDefaults.ts";
import { updateAssetName, pickUpdateAssetUrl } from "../../src/lib/updateStatus.ts";

const require = createRequire(import.meta.url);
const { ensureGeoDb, deleteGeoDb, sha256Hex } = require("../../src/lib/geoDbDownload.ts");
const { acquireInstanceLock } = require("../../src/lib/instanceLock.ts");
const { parseTerminalAck } = require("../../src/main/terminalServer.ts");

// --- geo: delete/ensure serialization + meta-write failure ---

function tarEntry(name, data) {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "utf8");
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
    data.copy(padded);
    return Buffer.concat([header, padded]);
}
const DB_BYTES = Buffer.from("fake-mmdb-contents".repeat(100));
const TARBALL = zlib.gzipSync(
    Buffer.concat([tarEntry("GeoLite2-City/GeoLite2-City.mmdb", DB_BYTES), Buffer.alloc(1024)])
);
const CREDS = { accountId: "123456", licenseKey: "test-license-key" };
const NOW = 1_800_000_000_000;

function geoFetch(delayMs = 0) {
    return async (url) => {
        if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (url.includes("suffix=tar.gz.sha256")) {
            return { ok: true, status: 200, arrayBuffer: async () => Buffer.from(`${sha256Hex(TARBALL)}  x\n`) };
        }
        return { ok: true, status: 200, arrayBuffer: async () => TARBALL };
    };
}

test("geo: delete queued behind an in-flight ensure wins (no resurrection)", async () => {
    const dir = makeTmpDir("edex-geo-race-");
    const ensuring = ensureGeoDb(dir, { ...CREDS, fetchImpl: geoFetch(30), now: NOW });
    const deleting = deleteGeoDb(dir);
    await ensuring;
    await deleting;
    assert.equal(fs.existsSync(path.join(dir, "GeoLite2-City.mmdb")), false);
});

test("geo: ensure queued behind a delete downloads fresh", async () => {
    const dir = makeTmpDir("edex-geo-race-");
    fs.writeFileSync(path.join(dir, "GeoLite2-City.mmdb"), DB_BYTES);
    const deleting = deleteGeoDb(dir);
    const ensuring = ensureGeoDb(dir, { ...CREDS, fetchImpl: geoFetch(), now: NOW });
    await deleting;
    const dbPath = await ensuring;
    assert.deepEqual(fs.readFileSync(dbPath), DB_BYTES);
});

test("geo: meta write failure does not reject a downloaded DB", async () => {
    const dir = makeTmpDir("edex-geo-meta-");
    // Meta path occupied by a directory: atomic rename onto it fails.
    fs.mkdirSync(path.join(dir, "GeoLite2-City.meta.json"));
    const dbPath = await ensureGeoDb(dir, { ...CREDS, fetchImpl: geoFetch(), now: NOW });
    assert.deepEqual(fs.readFileSync(dbPath), DB_BYTES);
});

// --- instance lock release / heartbeat ---

test("instanceLock: release does not unlink a successor's lock", async () => {
    const dir = makeTmpDir("edex-lock-release-");
    const lockFile = path.join(dir, ".instance.lock");
    const successor = JSON.stringify({ pid: process.ppid, token: "successor", startTime: null, createdAt: Date.now() });
    const lock = await acquireInstanceLock(dir, {
        fileOps: {
            // Successor takes the slot between release's check and its rename.
            renameSync: (from, to) => {
                fs.writeFileSync(from, successor);
                fs.renameSync(from, to);
            },
        },
    });
    assert.ok(lock);
    lock.release();
    assert.equal(fs.readFileSync(lockFile, "utf-8"), successor, "successor lock restored intact");
    assert.deepEqual(
        fs.readdirSync(dir).filter((name) => name.includes(".release-") || name.includes(".stale-")),
        [],
        "no displaced copy left behind"
    );
});

test("instanceLock: heartbeat does not touch a successor's lock", async () => {
    const dir = makeTmpDir("edex-lock-heartbeat-");
    const lockFile = path.join(dir, ".instance.lock");
    const lock = await acquireInstanceLock(dir);
    assert.ok(lock);
    const successor = JSON.stringify({ pid: process.ppid, token: "successor", startTime: null, createdAt: Date.now() });
    fs.writeFileSync(lockFile, successor);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockFile, old, old);
    const before = fs.statSync(lockFile).mtimeMs;
    // A focus request triggers touchHeartbeat in the watcher.
    let focused;
    const focusedPromise = new Promise((resolve) => {
        focused = resolve;
    });
    lock.onFocusRequest(focused);
    fs.writeFileSync(path.join(dir, ".instance.focus"), String(Date.now()));
    await Promise.race([focusedPromise, new Promise((resolve) => setTimeout(resolve, 3000))]);
    assert.equal(fs.statSync(lockFile).mtimeMs, before, "successor mtime untouched");
    lock.release();
    assert.equal(fs.readFileSync(lockFile, "utf-8"), successor, "release left successor lock in place");
});

// --- terminal ack strictness ---

test("parseTerminalAck: exact frame within sent amount only", () => {
    assert.equal(parseTerminalAck("\0edex-ack:65536", 1024 * 1024), 65536);
    assert.equal(parseTerminalAck("\0edex-ack:1024", 1024), 1024);
    // Oversized ack-shaped frame: consumed with no credit (0),
    // never typed into the shell as input.
    assert.equal(parseTerminalAck("\0edex-ack:999999999", 1024), 0);
    assert.equal(parseTerminalAck("\0edex-ack:5", 0), 0);
    // Trailing junk / leading zeros / zero are not renderer acks.
    assert.equal(parseTerminalAck("\0edex-ack:5\nrm -rf x", 1024), null);
    assert.equal(parseTerminalAck("\0edex-ack:007", 1024), null);
    assert.equal(parseTerminalAck("\0edex-ack:0", 1024), null);
    assert.equal(parseTerminalAck("\0edex-ack:", 1024), null);
    assert.equal(parseTerminalAck("hello", 1024), null);
});

// --- numeric guards ---

test("formatDiskSize: negative/NaN/Infinity/sub-byte/huge stay sane", () => {
    assert.equal(formatDiskSize(-1024), "-1 KB");
    assert.equal(formatDiskSize(-512), "-512 Bytes");
    assert.equal(formatDiskSize(Number.NaN), "0 Bytes");
    assert.equal(formatDiskSize(Infinity), "0 Bytes");
    assert.equal(formatDiskSize(-Infinity), "0 Bytes");
    assert.equal(formatDiskSize(0.5), "0.5 Bytes");
    assert.equal(formatDiskSize(1024 ** 9), "1024 YB");
    assert.equal(formatDiskSize(1536, 0), "2 KB");
    assert.equal(formatDiskSize(1536), "1.5 KB");
});

test("terminalFontSize: negative/Infinity configured size falls back", () => {
    assert.equal(terminalFontSize(-5, 1), 15);
    assert.equal(terminalFontSize(Infinity, 1), 15);
    assert.equal(terminalFontSize(-Infinity, 1.25), 12);
    assert.equal(terminalFontSize(18, Infinity), 18);
    assert.equal(terminalFontSize(18, 1.25), 14.4);
});

test("createCachedCall: synchronous throw becomes a rejection with cooldown", async () => {
    let calls = 0;
    let now = 1000;
    const cached = createCachedCall(
        () => {
            calls++;
            throw new Error("sync boom");
        },
        { successTtlMs: 10000, failureCooldownMs: 5000, now: () => now }
    );
    await assert.rejects(() => cached(), /sync boom/);
    await assert.rejects(() => cached(), /sync boom/);
    assert.equal(calls, 1, "cooldown serves the cached rejection");
    now += 6000;
    await assert.rejects(() => cached(), /sync boom/);
    assert.equal(calls, 2);
});

test("diffPushValue: NaN equal, Date/class instances by reference", () => {
    assert.equal(diffPushValue({ v: Number.NaN }, { v: Number.NaN }).changed, false);
    const when = new Date(1000);
    assert.equal(diffPushValue({ when }, { when }).changed, false);
    assert.equal(diffPushValue({ when: new Date(1000) }, { when: new Date(1000) }).changed, true);
    class Box {
        constructor() {
            this.v = 1;
        }
    }
    assert.equal(diffPushValue({ box: new Box() }, { box: new Box() }).changed, true);
    assert.equal(diffPushValue({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }).changed, false);
});

test("cpuTemperature: empty reading is learnable exclusion", () => {
    assert.equal(hasCpuTemperature({ main: null, cores: [], max: null }), false);
    assert.equal(hasCpuTemperature({ main: null, cores: [null], max: null }), false);
    assert.equal(hasCpuTemperature(undefined), false);
    assert.equal(hasCpuTemperature({ main: 55, cores: [55], max: 55 }), true);
    assert.equal(hasCpuTemperature({ main: null, cores: [], max: 0 }), true);
    const due = duePollEntries(SI_POLL_SCHEDULE, new Map(), Date.now(), true, "linux", new Set(["cpuTemperature"]));
    assert.ok(!due.some((entry) => entry.type === "cpuTemperature"));
    const dueWin = duePollEntries(SI_POLL_SCHEDULE, new Map(), Date.now(), true, "win32");
    assert.ok(!dueWin.some((entry) => entry.type === "cpuTemperature"), "win32 exclusion kept");
});

// --- sensitive paths / write-confirm extensions ---

test("sensitive: floorp/waterfox/tor/mullvad/bitwarden/keepassxc gaps", () => {
    const fakeFs = { realpathSync: (p) => p, statSync: () => ({ dev: 1, ino: 1 }) };
    const linux = new FsCapabilities({ fsImpl: fakeFs, pathImpl: path.posix, platform: "linux" });
    for (const p of [
        "/home/x/.floorp/profile.default/cookies.sqlite",
        "/home/x/.waterfox/profile.default/cookies.sqlite",
        "/home/x/Tor Browser/Browser/TorBrowser/Data/Browser/cookies.sqlite",
        "/home/x/Mullvad Browser/Browser/profile/cookies.sqlite",
        "/home/x/.var/app/com.bitwarden.desktop/config/Bitwarden/data.json",
        "/home/x/snap/bitwarden/current/.config/Bitwarden/data.json",
        "/home/x/.var/app/org.keepassxc.keepassxc/config/keepassxc/keepassxc.ini",
        "/home/x/project/AuthKey_ABC123.p8",
        "/home/x/project/wallet.dat",
        "/home/x/project/login.rdp",
    ]) {
        assert.equal(linux.isSensitive(p), true, p);
    }
    assert.equal(linux.isSensitive("/home/x/project/wallet-notes.txt"), false);
    assert.equal(linux.isSensitive("/home/x/project/floorplan.txt"), false);
});

test("write-confirm extensions: sys/efi/apk/ocx/theme/searchconnector-ms", () => {
    for (const name of ["driver.sys", "boot.efi", "app.apk", "control.ocx", "evil.theme", "evil.searchconnector-ms"]) {
        assert.equal(hasWriteConfirmExtension(name), true, name);
        assert.equal(hasWriteConfirmExtension(`${name}.`), true, `${name} trailing dot`);
    }
    assert.equal(hasWriteConfirmExtension("notes.txt"), false);
});

// --- confirm text ---

test("confirmText: value newlines become the marker only, detail keeps structure", () => {
    assert.equal(sanitizeConfirmText("/tmp/a\n[info] forged"), "/tmp/a\u240a[info] forged");
    assert.equal(sanitizeConfirmText("a\r\nb\rc\u2028d\u2029e"), "a\u240ab\u240ac\u240ad\u240ae");
    const detail = `Open this file?\n\n${sanitizeConfirmText("/tmp/a\nb")}\n\nIt may run a program.`;
    assert.equal(sanitizeConfirmDetail(detail), detail);
    assert.equal(sanitizeConfirmDetail("a\rb\u2028c"), "a\u240ab\u240ac");
    assert.equal(sanitizeConfirmDetail("line1\nline2"), "line1\nline2");
});

// --- boot helpers ---

test("shellArgsAfterFallback: kind change drops args, same shell keeps them", () => {
    assert.deepEqual(shellArgsAfterFallback("bash", "powershell.exe", ["--login"]), []);
    assert.deepEqual(shellArgsAfterFallback("/usr/bin/fish", "/bin/zsh", ["-C", "echo hi"]), []);
    assert.deepEqual(shellArgsAfterFallback("/opt/bash", "bash", ["--login"]), ["--login"]);
    assert.deepEqual(shellArgsAfterFallback("pwsh", "powershell.exe", ["-NoLogo"]), []);
    assert.deepEqual(shellArgsAfterFallback("bash", "powershell.exe", []), []);
});

test("mergeTerminalEnv: win32 folds case-insensitive duplicates, later wins", () => {
    const merged = mergeTerminalEnv(
        { Path: "C:\\Windows", SystemRoot: "C:\\Windows" },
        { TERM: "xterm-256color" },
        { PATH: "C:\\custom" },
        "win32"
    );
    assert.deepEqual(
        Object.keys(merged).filter((key) => key.toLowerCase() === "path"),
        ["PATH"]
    );
    assert.equal(merged.PATH, "C:\\custom");
    const posix = mergeTerminalEnv({ Path: "a" }, { PATH: "b" }, "linux");
    assert.deepEqual(posix, { Path: "a", PATH: "b" });
});

// --- update asset pick ---

test("update asset: platform/arch name from CI naming, absent legs fall back", () => {
    assert.equal(updateAssetName("linux", "x64"), "linux-x64-eDEX-UICommunity-Setup.tar.gz");
    assert.equal(updateAssetName("linux", "arm64"), "linux-arm64-eDEX-UICommunity-Setup.tar.gz");
    assert.equal(updateAssetName("win32", "x64"), "win-x64-eDEX-UICommunity-Setup.zip");
    assert.equal(updateAssetName("darwin", "arm64"), "macos-arm64-eDEX-UICommunity.dmg");
    assert.equal(updateAssetName("win32", "arm64"), null);
    assert.equal(updateAssetName("darwin", "x64"), null);
    const assets = [
        {
            name: "linux-x64-eDEX-UICommunity-Setup.tar.gz",
            browser_download_url:
                "https://github.com/kaede-rs/edex-ui-community/releases/download/v4.1.0/linux-x64-eDEX-UICommunity-Setup.tar.gz",
        },
        {
            name: "win-x64-eDEX-UICommunity-Setup.zip",
            browser_download_url: "https://evil.example/win-x64-eDEX-UICommunity-Setup.zip",
        },
    ];
    assert.equal(
        pickUpdateAssetUrl(assets, "linux", "x64", "kaede-rs/edex-ui-community"),
        assets[0].browser_download_url
    );
    // Off-repo download URL is never handed to the shell opener.
    assert.equal(pickUpdateAssetUrl(assets, "win32", "x64", "kaede-rs/edex-ui-community"), null);
    assert.equal(pickUpdateAssetUrl([], "linux", "x64", "kaede-rs/edex-ui-community"), null);
    assert.equal(pickUpdateAssetUrl(undefined, "linux", "x64", "kaede-rs/edex-ui-community"), null);
});
