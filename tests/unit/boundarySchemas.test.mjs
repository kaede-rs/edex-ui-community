import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_SHORTCUTS, DEFAULT_SHORTCUTS } from "../../src/lib/shortcutsPolicy.ts";
import {
    settingSchemas,
    safeParseSettings,
    safeParseSetting,
    safeParseWindowState,
    validateSettings,
    validateWindowState,
} from "../../src/lib/settingsSchema.ts";
import { normalizeEnv, normalizeShellArgs } from "../../src/lib/settingsNormalize.ts";
import { safeParseShortcut, safeParseShortcuts } from "../../src/lib/shortcutsSchema.ts";
import {
    SYSINFO_NO_ARG_METHODS,
    NO_ARG_METHODS,
    safeParseSysinfoCall,
    validateSysinfoCall,
} from "../../src/lib/sysinfoSchema.ts";

// Valibot boundary schemas + throwing compat exports: same verdicts, and for single-fault inputs the same
// first error message existing tests match on; case tables pin those messages independently.

function thrownMessage(fn) {
    try {
        fn();
    } catch (err) {
        return err.message;
    }
    return null;
}

// [input, expectedValid] — verdict and first message must match
// validateSettings exactly.
const SETTINGS_CASES = [
    [{}, true],
    [{ shell: "bash", shellArgs: "", cwd: "/tmp", keyboard: "en-US", theme: "tron" }, true],
    [{ termFontSize: 15, audio: true, audioVolume: 1.0, clockHours: 24, pingAddr: "1.1.1.1", port: 3000 }, true],
    [{ env: "", iface: false, monitor: 0, keepGeometry: true, username: "example" }, true],
    [{ env: { FOO: "bar" } }, true],
    // Denylisted env keys are dropped with a warning by
    // normalizeEnv, not a whole-settings rejection, so an
    // existing settings file carrying one still validates.
    [{ env: { LD_PRELOAD: "/tmp/x.so" } }, true],
    [{ env: { NODE_OPTIONS: "--require /tmp/x" } }, true],
    [{ env: { DYLD_INSERT_LIBRARIES: "/tmp/x" } }, true],
    [{ env: { path: "/tmp" } }, true],
    [{ env: { GIT_CONFIG_KEY_0: "core.sshCommand" } }, true],
    [{ env: '{"FOO":"bar"}' }, true],
    [{ env: null }, true],
    [{ env: undefined }, true],
    [{ shellArgs: null }, true],
    [{ shellArgs: undefined }, true],
    [{ shellArgs: ["--login", "-i"] }, true],
    [{ shellArgs: '-c "echo hi"' }, true],
    [{ pingAddr: "2606:4700:4700::1111" }, true],
    [{ pingAddr: "one.one.one.one" }, true],
    [{ iface: "eth0" }, true],
    [{ iface: "" }, true],
    [{ maxmindAccountId: "", maxmindLicenseKey: "" }, true],
    [{ maxmindAccountId: "123456", maxmindLicenseKey: "abcdefghijklmnop" }, true],
    [{ clockHours: 12 }, true],
    [{ monitor: 15 }, true],
    [{ port: 65529 }, true],
    [{ termFontSize: 6 }, true],
    [{ audioVolume: 0 }, true],
    // Invalid: one fault each, so the first message must match too.
    [{ shel: "bash" }, false],
    [{ shell: 42 }, false],
    [{ shell: "x".repeat(513) }, false],
    [{ shell: "ba\0sh" }, false],
    [{ shell: undefined }, false],
    [{ cwd: "x".repeat(4097) }, false],
    [{ username: "x".repeat(129) }, false],
    [{ theme: 42 }, false],
    [{ theme: "../etc/passwd" }, false],
    [{ keyboard: "" }, false],
    [{ termFontSize: 200 }, false],
    [{ termFontSize: 5 }, false],
    [{ termFontSize: Infinity }, false],
    [{ termFontSize: NaN }, false],
    [{ termFontSize: "15" }, false],
    [{ audioVolume: 1.5 }, false],
    [{ audioVolume: Infinity }, false],
    [{ audioVolume: NaN }, false],
    [{ audio: "yes" }, false],
    [{ clockHours: 13 }, false],
    [{ clockHours: "24" }, false],
    [{ monitor: -1 }, false],
    [{ monitor: 16 }, false],
    [{ monitor: 1.5 }, false],
    [{ port: 0 }, false],
    [{ port: 80 }, false],
    [{ port: 70000 }, false],
    [{ port: "3000" }, false],
    [{ pingAddr: "1.1.1.1; rm" }, false],
    [{ pingAddr: "" }, false],
    [{ pingAddr: "-bad-host-" }, false],
    [{ iface: true }, false],
    [{ iface: "eth 0" }, false],
    [{ iface: "x".repeat(65) }, false],
    [{ env: { FOO: 42 } }, false],
    [{ env: { "BAD-KEY": "x" } }, false],
    [{ env: "[object Object]" }, false],
    [{ env: 42 }, false],
    [{ shellArgs: '"unterminated' }, false],
    [{ shellArgs: 42 }, false],
    [{ shellArgs: ["ok", 42] }, false],
    [{ shellArgs: Array(65).fill("-x") }, false],
    [{ maxmindAccountId: "abc" }, false],
    [{ maxmindAccountId: 123456 }, false],
    [{ maxmindLicenseKey: "short" }, false],
    [{ maxmindLicenseKey: "has space in it ok" }, false],
    [{ maxmindLicenseKey: "x".repeat(200) }, false],
    [{ maxmindLicenseKey: 42 }, false],
    ["bash", false],
    [null, false],
    [[], false],
    [42, false],
];

test("settingsSchema matches validateSettings verdicts and first messages", () => {
    // The denylisted-env cases warn on drop; keep test output clean.
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
        runSettingsCases();
    } finally {
        console.warn = originalWarn;
    }
});

function runSettingsCases() {
    for (const [input, valid] of SETTINGS_CASES) {
        const legacyMessage = thrownMessage(() => validateSettings(input));
        assert.equal(legacyMessage === null, valid, `legacy verdict for ${JSON.stringify(input)}`);
        const result = safeParseSettings(input);
        assert.equal(result.success, valid, `schema verdict for ${JSON.stringify(input)}`);
        if (!valid) {
            assert.equal(result.issues[0].message, legacyMessage, `message for ${JSON.stringify(input)}`);
        }
    }
}

test("settingsSchema covers all 32 settings keys", () => {
    assert.equal(Object.keys(settingSchemas).length, 32);
});

test("settingsSchema normalizes env and shellArgs like loadSettings", () => {
    const result = safeParseSettings({ env: '{"FOO":"bar"}', shellArgs: '-c "echo hi"' });
    assert.equal(result.success, true);
    assert.deepEqual(result.output.env, normalizeEnv('{"FOO":"bar"}'));
    assert.deepEqual(result.output.shellArgs, normalizeShellArgs('-c "echo hi"'));
    const empty = safeParseSettings({ env: null, shellArgs: undefined });
    assert.equal(empty.success, true);
    assert.deepEqual(empty.output, { env: {}, shellArgs: [] });
});

test("safeParseSetting supports per-key fallback", () => {
    assert.equal(safeParseSetting("port", 3000).success, true);
    const bad = safeParseSetting("port", 80);
    assert.equal(bad.success, false);
    assert.equal(bad.issues[0].message, "settings.port must be an integer 1024-65529");
    assert.deepEqual(safeParseSetting("env", "").output, {});
});

test("maxmindLicenseKey issues never echo the secret", () => {
    const secret = "s3cr3t with spaces";
    const result = safeParseSettings({ maxmindLicenseKey: secret });
    assert.equal(result.success, false);
    assert.equal(result.issues[0].message, "settings.maxmindLicenseKey must be empty or a MaxMind license key");
    assert.equal(result.issues[0].input, "[redacted]");
    assert.ok(!result.issues[0].message.includes(secret));
});

test("windowStateSchema matches validateWindowState", () => {
    for (const input of [
        { useFullscreen: true },
        {},
        { useFullscreen: "yes" },
        { useFullscreen: true, extra: 1 },
        "x",
        null,
        [],
    ]) {
        const legacyMessage = thrownMessage(() => validateWindowState(input));
        const result = safeParseWindowState(input);
        assert.equal(result.success, legacyMessage === null, `verdict for ${JSON.stringify(input)}`);
        if (legacyMessage !== null) assert.equal(result.issues[0].message, legacyMessage);
    }
});

test("shortcutSchema accepts defaults, TAB_X and extra keys; rejects bad entries", () => {
    for (const entry of DEFAULT_SHORTCUTS) {
        assert.equal(safeParseShortcut(entry).success, true, JSON.stringify(entry));
    }
    assert.equal(safeParseShortcut({ type: "app", trigger: "Ctrl+X", action: "TAB_X", enabled: true }).success, true);
    // Extra keys pass through: the descriptor is forwarded as-is.
    const extra = safeParseShortcut({ type: "shell", trigger: "Ctrl+A", action: "ls", linebreak: true, custom: 1 });
    assert.equal(extra.success, true);
    assert.equal(extra.output.custom, 1);
    // Disabled entries still parse; skipping them is the caller's rule.
    assert.equal(safeParseShortcut({ type: "app", trigger: "Ctrl+A", action: "COPY", enabled: false }).success, true);
    // Failures the caller reports in its failed list.
    assert.equal(safeParseShortcut({ type: "app", trigger: "Ctrl+A", action: "NOPE" }).success, false);
    assert.equal(safeParseShortcut({ type: "app", trigger: "Ctrl+A", action: 42 }).success, false);
    assert.equal(safeParseShortcut({ type: "shell", trigger: "Ctrl+A", action: 42 }).success, false);
    assert.equal(safeParseShortcut({ type: "shell", trigger: "Ctrl+A", action: "x".repeat(4097) }).success, false);
    assert.equal(safeParseShortcut({ type: "other", trigger: "Ctrl+A", action: "COPY" }).success, false);
    assert.equal(safeParseShortcut({ type: "app", trigger: "x".repeat(65), action: "COPY" }).success, false);
    assert.equal(safeParseShortcut(null).success, false);
});

test("shortcutsSchema enforces only the array cap", () => {
    assert.equal(safeParseShortcuts(DEFAULT_SHORTCUTS).success, true);
    assert.equal(safeParseShortcuts(Array(MAX_SHORTCUTS).fill(null)).success, true);
    const over = safeParseShortcuts(Array(MAX_SHORTCUTS + 1).fill(null));
    assert.equal(over.success, false);
    assert.equal(over.issues[0].message, `shortcuts must be an array of at most ${MAX_SHORTCUTS} entries`);
    assert.equal(safeParseShortcuts("nope").success, false);
});

test("sysinfo schema method list matches NO_ARG_METHODS", () => {
    assert.deepEqual([...SYSINFO_NO_ARG_METHODS].sort(), [...NO_ARG_METHODS].sort());
});

const SYSINFO_CASES = [
    ["cpu", []],
    ["processesAggTop", []],
    ["networkStats", ["eth0"]],
    ["networkStats", []],
    ["networkStats", [undefined]],
    ["networkStats", [null]],
    ["networkStats", [null, "ignored"]],
    ["constructor", []],
    ["__proto__", []],
    ["getStaticData", []],
    ["cpu", ["x"]],
    ["cpu", "x"],
    ["networkStats", ["eth0; rm -rf /"]],
    ["networkStats", ["eth0", "wlan0"]],
    ["networkStats", [42]],
    [42, []],
    [undefined, []],
];

test("sysinfoCallSchema matches validateSysinfoCall verdicts, args and messages", () => {
    for (const [type, args] of SYSINFO_CASES) {
        let legacyArgs = null;
        const legacyMessage = thrownMessage(() => {
            legacyArgs = validateSysinfoCall(type, args);
        });
        const result = safeParseSysinfoCall(type, args);
        assert.equal(result.success, legacyMessage === null, `verdict for ${String(type)} ${JSON.stringify(args)}`);
        if (legacyMessage === null) {
            assert.deepEqual(result.output, { type, args: legacyArgs });
        } else {
            assert.equal(result.issues[0].message, legacyMessage, `message for ${String(type)}`);
        }
    }
    for (const method of SYSINFO_NO_ARG_METHODS) {
        assert.equal(safeParseSysinfoCall(method, []).success, true, method);
    }
});
