// Round-8 main/bridge/lib regressions: pre-spawn paste overflow,
// GeoIP prune on disable transitions, lowercase TAB_x, keyboard/
// theme confirmation (save + override), runtime SVG sanitizer,
// env denylist tails, sensitive-path tails, sysinfo retire timer.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { invoke, makeBridgeCtx } from "./bridgeHelpers.mjs";
import { tmpDir } from "./fsHelpers.mjs";
import { waitFor } from "./waitFor.mjs";

const require = createRequire(import.meta.url);
const { TerminalServer } = require("../../src/main/terminalServer.ts");
const { registerGeoBridge } = require("../../src/bridge/geo.ts");
const { registerShortcutsBridge } = require("../../src/bridge/shortcuts.ts");
const { registerSettingsOverrides } = require("../../src/bridge/settings.ts");
const { resetRPCRegistry } = require("../../src/main/rpcRegistry.ts");
const { settingsChangeConfirmation, appShortcutsConfirmationDetail } = require("../../src/lib/confirmPolicy.ts");
const { sanitizeIcon } = require("../../src/lib/fileIcons.ts");
const { normalizeEnv } = require("../../src/lib/settingsNormalize.ts");
const { FsCapabilities } = require("../../src/lib/fsCapabilities.ts");
const { SysinfoService } = require("../../src/main/sysinfo.ts");

test("pre-spawn queued input overflow drops the newest frame whole, never the paste head", async () => {
    const server = new TerminalServer({
        shell: process.platform === "win32" ? "powershell.exe" : "bash",
        params: [],
        cwd: os.tmpdir(),
        env: { ...process.env },
        port: 0,
        onPush: () => {},
    });
    try {
        await server.whenListening;
        // Bracketed paste larger than the queue cap: the whole
        // frame goes, so no tail executes as keystrokes after the
        // paste-start marker is lost.
        server.write(`\x1b[200~${"x".repeat(300 * 1024)}\x1b[201~`);
        assert.equal(server._queuedInput.length, 0, "oversized paste discarded whole");
        // Earlier queued input survives a later overflowing frame.
        server.write("echo hi\n");
        server.write("y".repeat(300 * 1024));
        assert.equal(String(server._queuedInput), "echo hi\n");
        // A frame that exactly fits the remaining cap is kept.
        const room = 256 * 1024 - server._queuedInput.length;
        server.write("z".repeat(room));
        assert.equal(server._queuedInput.length, 256 * 1024);
        server.write("overflow");
        assert.equal(server._queuedInput.length, 256 * 1024, "newest frame dropped at cap");
    } finally {
        server.close();
    }
});

test("GeoIP prune runs again after an enable -> disable transition", { timeout: 30000 }, async () => {
    const userDataDir = tmpDir("edex-geo-prune-");
    const cacheDir = path.join(userDataDir, "geoIPcache");
    fs.mkdirSync(cacheDir, { recursive: true });
    const dbPath = path.join(cacheDir, "GeoLite2-City.mmdb");
    const seedExpired = () => {
        fs.writeFileSync(dbPath, "fake-mmdb");
        fs.writeFileSync(
            path.join(cacheDir, "GeoLite2-City.meta.json"),
            JSON.stringify({ downloadedAt: 0, lastCheckedAt: 0 })
        );
    };
    let settings = { geoIpLookup: false };
    resetRPCRegistry();
    registerGeoBridge(
        makeBridgeCtx({
            paths: { userDataDir },
            readSettingsSync: () => settings,
        })
    );
    seedExpired();
    assert.equal(await invoke("geo", "ready"), true);
    await waitFor(() => !fs.existsSync(dbPath), "first disable prunes expired DB");
    // Enable with credentials (private-IP lookup exercises
    // geoSettings without starting a DB load/download), then
    // disable again: the second disable must prune too, even
    // though a prune already ran this session.
    seedExpired();
    settings = { geoIpLookup: true, maxmindAccountId: "1", maxmindLicenseKey: "k" };
    assert.equal(await invoke("geo", "lookup", ["127.0.0.1"]), null);
    assert.equal(fs.existsSync(dbPath), true, "enabled: no prune");
    settings = { geoIpLookup: false };
    assert.equal(await invoke("geo", "ready"), true);
    await waitFor(() => !fs.existsSync(dbPath), "disable after enable prunes again");
});

test("TAB_x lowercase action and lowercase-x trigger expand to TAB_1..TAB_5", async () => {
    for (const entry of [
        { type: "app", trigger: "Ctrl+X", action: "TAB_x", enabled: true },
        { type: "app", trigger: "Ctrl+x", action: "TAB_X", enabled: true },
        { type: "app", trigger: "ctrl+x", action: "tab_x", enabled: true },
    ]) {
        resetRPCRegistry();
        const pushed = [];
        registerShortcutsBridge(
            makeBridgeCtx({
                readJsonFile: () => [entry],
                registerGlobalShortcut: () => true,
                pushToRenderer: (channel, descriptor) => pushed.push(descriptor),
            })
        );
        const { registered, failed } = await invoke("shortcuts", "registerAll", [[entry]]);
        assert.deepEqual(failed, [], JSON.stringify(entry));
        assert.equal(registered.length, 5, JSON.stringify(entry));
        assert.ok(
            registered.every((trigger) => /[1-5]$/.test(trigger)),
            `expanded triggers: ${registered}`
        );
        // On-disk lowercase spelling is the same claim: no prompt
        // detail for re-registering it.
        assert.equal(appShortcutsConfirmationDetail([entry], [entry], "linux"), null);
    }
});

test("keyboard/theme changes confirm on save like shell", () => {
    const base = { shell: "bash", keyboard: "en-US", theme: "tron" };
    assert.equal(settingsChangeConfirmation(base, { ...base }), null);
    assert.match(settingsChangeConfirmation(base, { ...base, keyboard: "de-DE" }).reason, /keyboard/);
    assert.match(settingsChangeConfirmation(base, { ...base, theme: "blade" }).reason, /theme/);
    assert.match(settingsChangeConfirmation(base, { ...base, keyboard: "de-DE" }).detail, /keyboard: en-US -> de-DE/);
    // Omission resets to the boot default: dropping a non-default
    // keyboard/theme prompts, dropping a default one does not.
    const custom = { ...base, keyboard: "de-DE", theme: "blade" };
    assert.match(settingsChangeConfirmation(custom, { shell: "bash" }).reason, /keyboard, theme|theme/);
    assert.equal(settingsChangeConfirmation(base, { shell: "bash" }), null);
    // No baseline: a non-default value is a new configuration.
    assert.match(settingsChangeConfirmation(null, { keyboard: "de-DE" }).reason, /keyboard/);
    assert.match(settingsChangeConfirmation(null, { theme: "blade" }).reason, /theme/);
});

test("keyboard/theme overrides confirm unless they match the stored setting", async () => {
    const disk = { keyboard: "en-US", theme: "tron" };
    const confirms = [];
    let allow = false;
    resetRPCRegistry();
    registerSettingsOverrides(
        makeBridgeCtx({
            readJsonFile: () => disk,
            requireName: (value) => value,
            confirmInMain: async (title, detail) => {
                confirms.push({ title, detail });
                return { allowed: allow };
            },
        })
    );
    // Matching the stored setting: no dialog.
    assert.equal(await invoke("settings", "setKbOverride", ["en-US"]), true);
    assert.equal(await invoke("settings", "setThemeOverride", ["tron"]), true);
    assert.equal(confirms.length, 0);
    // A different keyboard prompts; denial leaves the override unset.
    await assert.rejects(invoke("settings", "setKbOverride", ["de-DE"]), /cancelled by user/);
    assert.equal(confirms.length, 1);
    assert.match(confirms[0].detail, /keyboard: en-US -> de-DE/);
    assert.equal(await invoke("settings", "getKbOverride"), "en-US");
    // Allowed: applies, and re-setting the same override is silent.
    allow = true;
    assert.equal(await invoke("settings", "setKbOverride", ["de-DE"]), true);
    assert.equal(await invoke("settings", "getKbOverride"), "de-DE");
    assert.equal(await invoke("settings", "setKbOverride", ["de-DE"]), true);
    assert.equal(confirms.length, 2);
    // Clearing back to the stored setting never prompts.
    allow = false;
    assert.equal(await invoke("settings", "setKbOverride", [null]), true);
    assert.equal(await invoke("settings", "getKbOverride"), null);
    assert.equal(confirms.length, 2);
    // Theme override prompts the same way.
    await assert.rejects(invoke("settings", "setThemeOverride", ["blade"]), /cancelled by user/);
    assert.match(confirms.at(-1).detail, /theme: tron -> blade/);
});

test("runtime SVG sanitizer drops on*=/style/a/foreignObject/animate/set", () => {
    const icon = (svg) => sanitizeIcon({ width: 16, height: 16, svg });
    assert.ok(icon('<path d="M0 0h16v16H0z"/>'), "plain path kept");
    for (const svg of [
        '<svg/onload="alert(1)"><path d="M0 0"/></svg>',
        '<path d="M0 0" onclick="alert(1)"/>',
        '<style>.x{position:fixed;inset:0}</style><path d="M0 0"/>',
        '<a href="https://example.invalid"><path d="M0 0"/></a>',
        "<foreignObject><body>hi</body></foreignObject>",
        '<animate attributeName="href" values="javascript:alert(1)"/>',
        '<animateTransform attributeName="transform" type="rotate" values="0;360"/>',
        '<set attributeName="href" to="javascript:alert(1)"/>',
        "<script>alert(1)</script>",
    ]) {
        assert.equal(icon(svg), null, svg);
    }
});

test("env denylist tails: loader/toolchain redirects dropped, neighbours kept", () => {
    const denied = [
        "LIBRARY_PATH",
        "CPATH",
        "PKG_CONFIG_PATH",
        "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER",
        "cargo_target_aarch64_apple_darwin_runner",
        "CONDA_PREFIX",
        "MISE_DATA_DIR",
        "VIRTUAL_ENV",
    ];
    for (const key of denied) {
        const dropped = [];
        assert.deepEqual(
            normalizeEnv({ [key]: "x", FOO: "bar" }, (k) => dropped.push(k)),
            { FOO: "bar" },
            key
        );
        assert.deepEqual(dropped, [key], key);
    }
    const kept = normalizeEnv({
        CARGO_TERM_COLOR: "always",
        CARGO_TARGET_DIR: "/tmp/target",
        CONDA_DEFAULT_ENV: "base",
        MISE_ENV: "dev",
        FOO: "bar",
    });
    assert.deepEqual(Object.keys(kept).sort(), [
        "CARGO_TARGET_DIR",
        "CARGO_TERM_COLOR",
        "CONDA_DEFAULT_ENV",
        "FOO",
        "MISE_ENV",
    ]);
});

test("sensitive tails: agent homes, glab/git config, credentials.yaml", () => {
    const caps = new FsCapabilities();
    for (const target of [
        "/home/x/.continue/config.yaml",
        "/home/x/.continue/sessions/abc.json",
        "/home/x/.cursor/mcp.json",
        "/home/x/.cursor/projects/p/chat.json",
        "/Users/x/.windsurf/mcp_config.json",
        "/home/x/.config/glab-cli/config.yml",
        "/home/x/.config/git/config",
        "/home/x/project/credentials.yaml",
        "/home/x/project/credentials.yml",
        // Credential files are sensitive in a project tree too.
        "/home/x/project/.cursor/mcp.json",
        "/home/x/project/.windsurf/mcp_config.json",
        "/home/x/project/.continue/config.yaml",
    ]) {
        assert.equal(caps.isSensitive(target), true, target);
    }
    // Project rules stay readable (existing pin): the dotdir
    // segment alone is not sensitive outside the home directory.
    for (const target of [
        "/home/x/project/.cursor/rules/style.md",
        "/home/x/project/.continue/rules/style.md",
        "/home/x/project/.windsurf/rules/style.md",
        "/home/x/project/credentials.md",
    ]) {
        assert.equal(caps.isSensitive(target), false, target);
    }
});

test("sysinfo retire timer arms only while a worker exists", { timeout: 30000 }, async () => {
    const svc = new SysinfoService(() => {}, { execute: async () => ({}) });
    try {
        assert.equal(svc.retireTimer, null, "no worker yet: no retire timer");
        const entry = svc.spawnWorker();
        assert.ok(entry, "worker spawned");
        assert.ok(svc.retireTimer, "worker exists: retire timer armed");
        svc.onWorkerExit(entry);
        assert.equal(svc.retireTimer, null, "last worker gone: retire timer disarmed");
    } finally {
        await svc.dispose();
    }
    assert.equal(svc.retireTimer, null, "dispose leaves no retire timer");
});
