// Round 14 main/bridge/lib regressions: legacy plain-pid lockfile,
// font-route TOCTOU pin, async push failure resend, sysinfo field
// trimming, connectivity-ping off switch.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireInstanceLock } from "../../src/lib/instanceLock.ts";
import { transformSysinfoResult } from "../../src/lib/sysinfoViews.ts";
import { settingsChangeConfirmation } from "../../src/lib/confirmPolicy.ts";
import { fontsBaseUrl } from "../../src/main/fileBytesServer.ts";
import { createMainRPC, pushToRenderer, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { SysinfoService } from "../../src/main/sysinfo.ts";
import { registerNetBridge } from "../../src/bridge/net.ts";
import { registerSettingsBridge } from "../../src/bridge/settings.ts";
import { fakeCtx, invoke, settingsError } from "./bridgeHelpers.mjs";
import { installFakeTimers } from "./fakeTimers.mjs";
import { tmpDir, trySymlink } from "./fsHelpers.mjs";

test("instanceLock: legacy plain-pid lockfile reads as a live holder, never stale-cleared", async (t) => {
    const dir = tmpDir("edex-lock-legacy-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const lockFile = path.join(dir, ".instance.lock");
    // Pre-identity format: bare pid, no JSON object. JSON.parse
    // succeeds on it as a number, which must not skip the legacy
    // interpretation. Parent pid is alive; fresh mtime is the
    // heartbeat a legacy holder would have.
    fs.writeFileSync(lockFile, String(process.ppid));
    let renames = 0;
    const lock = await acquireInstanceLock(dir, {
        fileOps: {
            renameSync: (from, to) => {
                renames++;
                fs.renameSync(from, to);
            },
        },
    });
    assert.equal(lock, null, "live legacy holder respected");
    assert.equal(renames, 0, "no stale-clear rename attempted against a live holder");
    assert.equal(fs.readFileSync(lockFile, "utf-8"), String(process.ppid), "lockfile untouched");
    assert.ok(fs.existsSync(path.join(dir, ".instance.focus")), "focus requested like a second launch");
});

test("instanceLock: legacy plain-pid lockfile with a dead pid is stale and cleared", async (t) => {
    const dir = tmpDir("edex-lock-legacy-dead-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, ".instance.lock"), "999999");
    const lock = await acquireInstanceLock(dir);
    assert.ok(lock, "dead legacy holder does not block launch");
    lock.release();
});

test("fileBytes fonts route: swap to an outside symlink after realpath is refused, not served", async (t) => {
    const dir = tmpDir("edex-font-toctou-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const fontPath = path.join(dir, "test.woff2");
    fs.writeFileSync(fontPath, "font-bytes");
    const outside = path.join(os.tmpdir(), `edex-font-outside-${process.pid}.woff2`);
    fs.writeFileSync(outside, "outside-bytes");
    t.after(() => fs.rmSync(outside, { force: true }));
    const base = fontsBaseUrl(dir);
    const ok = await fetch(`${base}/test.woff2`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "font-bytes");

    // Race injection: the first realpath of the font path resolves
    // inside the fonts dir, then the path is swapped for a symlink
    // outside before the route opens it. The opened handle's
    // identity must be re-verified against the resolved path, so
    // the outside bytes are never served.
    const originalRealpath = fs.promises.realpath;
    let swapped = false;
    fs.promises.realpath = async (...args) => {
        const resolved = await originalRealpath(...args);
        if (!swapped && String(args[0]).endsWith("test.woff2")) {
            swapped = true;
            fs.rmSync(fontPath);
            if (!trySymlink(outside, fontPath)) fs.writeFileSync(fontPath, "outside-bytes");
        }
        return resolved;
    };
    try {
        const res = await fetch(`${base}/test.woff2`);
        assert.equal(res.status, 404, "swapped font path refused");
        assert.notEqual(await res.text(), "outside-bytes");
    } finally {
        fs.promises.realpath = originalRealpath;
    }
});

test("rpc push: async edexPush rejection resolves false instead of reporting true", async () => {
    resetRPCRegistry();
    try {
        createMainRPC(() => ({
            send: { edexPush: () => Promise.reject(new Error("renderer gone")) },
        }));
        const result = pushToRenderer("chan", 1);
        assert.equal(await result, false, "async failure is detectable by the caller");
    } finally {
        resetRPCRegistry();
    }
});

test("sysinfo poller: a failed diff push is resent before the 30s heartbeat", async () => {
    const timers = installFakeTimers(1_700_000_000_000);
    const pushes = [];
    let attempts = 0;
    const svc = new SysinfoService(
        (channel, payload) => {
            attempts++;
            pushes.push({ channel, payload });
            // First push fails asynchronously, like a rejected
            // edexPush; the resend lands.
            return attempts === 1 ? Promise.resolve(false) : true;
        },
        {
            execute: async (type) => {
                if (type === "currentLoad") return { cpus: [{ load: 1 }] };
                if (type === "processesViews") return { all: 0, list: [] };
                return {};
            },
        }
    );
    try {
        svc.subscribe();
        svc.setActive(true);
        await timers.advance(100);
        assert.ok(attempts >= 1, "first poll pushed");
        const firstPayload = pushes[0].payload;
        // Resend lands on its short retry, well before heartbeat.
        await timers.advance(1000);
        const resent = pushes.slice(1).find((push) => JSON.stringify(push.payload) === JSON.stringify(firstPayload));
        assert.ok(resent, `failed payload resent, attempts=${attempts}`);
    } finally {
        svc.dispose();
        timers.restore();
    }
});

test("sysinfo trim: identity fields dropped, consumer fields kept, idempotent", () => {
    const cases = [
        [
            "system",
            { manufacturer: "HP", model: "635", serial: "S1", uuid: "U1", sku: "K1", version: "v" },
            { manufacturer: "HP", model: "635" },
        ],
        [
            "chassis",
            { type: "Notebook", manufacturer: "HP", model: "635", serial: "S1", assetTag: "A1", sku: "K1" },
            { type: "Notebook" },
        ],
        [
            "cpu",
            { manufacturer: "AMD", brand: "Ryzen", cores: 8, physicalCores: 4, speed: 2.1, cache: {} },
            { manufacturer: "AMD", brand: "Ryzen", cores: 8 },
        ],
        [
            "battery",
            { hasBattery: true, isCharging: false, acConnected: true, percent: 80, serial: "S1", model: "B" },
            { hasBattery: true, isCharging: false, acConnected: true, percent: 80 },
        ],
        [
            "mem",
            { total: 10, free: 1, used: 9, active: 8, available: 2, swapused: 0, swaptotal: 4, buffcache: 3 },
            { total: 10, free: 1, used: 9, active: 8, available: 2, swapused: 0, swaptotal: 4 },
        ],
        [
            "currentLoad",
            {
                currentLoad: 50,
                cpus: [
                    { load: 10, loadUser: 5 },
                    { load: 20, loadIdle: 80 },
                ],
            },
            { cpus: [{ load: 10 }, { load: 20 }] },
        ],
        ["cpuCurrentSpeed", { avg: 2.5, min: 1, max: 3.5, cores: [2, 3] }, { avg: 2.5, max: 3.5 }],
        ["cpuTemperature", { main: 55, cores: [55, 56], max: 56 }, { main: 55, max: 56 }],
        [
            "networkInterfaces",
            [
                {
                    iface: "eth0",
                    operstate: "up",
                    internal: false,
                    ip4: "192.0.2.1",
                    mac: "aa:bb:cc:dd:ee:ff",
                    ip6: "::1",
                },
            ],
            [{ iface: "eth0", operstate: "up", internal: false, ip4: "192.0.2.1", mac: "present" }],
        ],
        [
            "networkStats",
            [{ iface: "eth0", tx_sec: 1, rx_sec: 2, tx_bytes: 3, rx_bytes: 4, ms: 1000 }],
            [{ tx_sec: 1, rx_sec: 2, tx_bytes: 3, rx_bytes: 4 }],
        ],
        [
            "fsSize",
            [{ mount: "/", use: 50, size: 100, used: 50, fs: "/dev/sda", available: 50 }],
            [{ mount: "/", use: 50, size: 100, used: 50 }],
        ],
        [
            "blockDevices",
            [{ mount: "/", type: "disk", removable: false, label: "root", name: "sda", serial: "S1", uuid: "U1" }],
            [{ mount: "/", type: "disk", removable: false, label: "root", name: "sda" }],
        ],
    ];
    for (const [type, raw, expected] of cases) {
        assert.deepEqual(transformSysinfoResult(type, raw), expected, type);
        // Main re-transforms what the worker trimmed.
        assert.deepEqual(transformSysinfoResult(type, expected), expected, `${type} idempotent`);
    }
    // Fail closed on malformed shapes, never the raw payload.
    assert.deepEqual(transformSysinfoResult("system", "serial"), {});
    assert.deepEqual(transformSysinfoResult("blockDevices", { serial: "S1" }), []);
    assert.deepEqual(transformSysinfoResult("networkInterfaces", null), []);
});

test("connectivityPing off: bridge refuses ping, schema accepts the key, enabling confirms", async () => {
    assert.equal(settingsError({ connectivityPing: false }), null);
    assert.match(settingsError({ connectivityPing: "off" }), /connectivityPing/);

    registerNetBridge(
        fakeCtx({
            readSettingsSync: () => ({ pingAddr: "1.1.1.1", connectivityPing: false }),
        })
    );
    await assert.rejects(invoke("net", "ping", ["1.1.1.1", 80, "127.0.0.1"]), /connectivity ping disabled/);

    // Re-enabling a phone-home toggle confirms like externalIpLookup;
    // disabling and omitting (bridge preserves the stored value on
    // save) never do.
    const enabling = settingsChangeConfirmation({ connectivityPing: false }, { connectivityPing: true });
    assert.ok(enabling && enabling.detail.includes("connectivityPing"), JSON.stringify(enabling));
    assert.equal(settingsChangeConfirmation({ connectivityPing: true }, { connectivityPing: false }), null);
    assert.equal(settingsChangeConfirmation({ connectivityPing: false }, {}), null);
});

test("settings save: omitting connectivityPing preserves the stored opt-out", async () => {
    const stored = { shell: "/bin/bash", connectivityPing: false };
    let written = null;
    registerSettingsBridge(
        fakeCtx({
            readSettingsSync: () => ({ ...stored }),
            readJsonFile: () => ({ ...stored }),
            writeFileAtomicSync: (file, data) => {
                written = JSON.parse(data);
            },
        })
    );
    // The settings editor has no row for this key yet; its draft
    // omits it and must not silently re-enable the ping.
    await invoke("settings", "saveSettings", [{ shell: "/bin/bash" }]);
    assert.equal(written.connectivityPing, false);
});
