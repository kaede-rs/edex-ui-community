import { test } from "node:test";
import assert from "node:assert/strict";
import { settingSchemas, safeParseSettings, safeParseSetting } from "../../src/lib/settingsSchema.ts";
import { normalizeEnv, normalizeShellArgs } from "../../src/lib/settingsNormalize.ts";
import { SYSINFO_NO_ARG_METHODS, safeParseSysinfoCall } from "../../src/lib/sysinfoSchema.ts";

// [input, expectedValid] for safeParseSettings, the production
// saveSettings validation.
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

test("settingsSchema verdicts over the case table", () => {
    // The denylisted-env cases warn on drop; keep test output clean.
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
        for (const [input, valid] of SETTINGS_CASES) {
            assert.equal(safeParseSettings(input).success, valid, `verdict for ${JSON.stringify(input)}`);
        }
    } finally {
        console.warn = originalWarn;
    }
});

test("settingsSchema covers all 33 settings keys", () => {
    assert.equal(Object.keys(settingSchemas).length, 33);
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

// [type, args, expectedArgs | expectedMessage]
const SYSINFO_CASES = [
    ["cpu", [], []],
    ["processesAggTop", [], []],
    ["networkStats", ["eth0"], ["eth0"]],
    ["networkStats", [], []],
    ["networkStats", [undefined], []],
    ["networkStats", [null], []],
    ["networkStats", [null, "ignored"], []],
    ["constructor", [], "sysinfo method not allowed: constructor"],
    ["__proto__", [], "sysinfo method not allowed: __proto__"],
    ["getStaticData", [], "sysinfo method not allowed: getStaticData"],
    ["cpu", ["x"], "sysinfo.cpu takes no arguments"],
    ["cpu", "x", "sysinfo arguments must be an array"],
    ["networkStats", ["eth0; rm -rf /"], "sysinfo.networkStats argument must be an interface name"],
    ["networkStats", ["eth0", "wlan0"], "sysinfo.networkStats argument must be an interface name"],
    ["networkStats", [42], "sysinfo.networkStats argument must be an interface name"],
    [42, [], "sysinfo method must be a string"],
    [undefined, [], "sysinfo method must be a string"],
];

test("sysinfoCallSchema verdicts, args and messages", () => {
    for (const [type, args, expected] of SYSINFO_CASES) {
        const result = safeParseSysinfoCall(type, args);
        if (Array.isArray(expected)) {
            assert.equal(result.success, true, `verdict for ${String(type)} ${JSON.stringify(args)}`);
            assert.deepEqual(result.output, { type, args: expected });
        } else {
            assert.equal(result.success, false, `verdict for ${String(type)} ${JSON.stringify(args)}`);
            assert.equal(result.issues[0].message, expected, `message for ${String(type)}`);
        }
    }
    for (const method of SYSINFO_NO_ARG_METHODS) {
        assert.equal(safeParseSysinfoCall(method, []).success, true, method);
    }
});
