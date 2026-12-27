import { test } from "node:test";
import assert from "node:assert/strict";
import { compareUpdateStatus } from "../../src/lib/updateStatus.ts";
import { safeParseSettings } from "../../src/lib/settingsSchema.ts";
import { registerSettingsBridge } from "../../src/bridge/settings.ts";
import { dispatchInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";

function settingsError(input) {
    const result = safeParseSettings(input);
    return result.success ? null : result.issues[0].message;
}

test("compareUpdateStatus returns latest when tag equals current", () => {
    assert.equal(compareUpdateStatus("2.2.8", "v2.2.8"), "latest");
});

test("compareUpdateStatus returns available for a newer tag", () => {
    assert.equal(compareUpdateStatus("2.2.8", "v2.3.0"), "available");
});

test("compareUpdateStatus returns dev when the tag is numerically older", () => {
    assert.equal(compareUpdateStatus("2.2.8", "v2.2.7"), "dev");
    assert.equal(compareUpdateStatus("2.2.10", "v2.2.9"), "dev");
});

test("compareUpdateStatus strips -pre from current before comparing", () => {
    assert.equal(compareUpdateStatus("2.2.8-pre", "v2.2.7"), "dev");
});

test("compareUpdateStatus compares core segments numerically, not concatenated", () => {
    // Digit concatenation read 3.10.0 as 3100 > 400 and called
    // the 4.0.0 release a dev build.
    assert.equal(compareUpdateStatus("3.10.0", "v4.0.0"), "available");
    assert.equal(compareUpdateStatus("4.0.0", "v3.10.0"), "dev");
    assert.equal(compareUpdateStatus("3.10.0", "v3.9.9"), "dev");
    assert.equal(compareUpdateStatus("3.9.9", "v3.10.0"), "available");
    assert.equal(compareUpdateStatus("2.2", "v2.2.0"), "latest");
});

test("compareUpdateStatus follows semver prerelease precedence", () => {
    assert.equal(compareUpdateStatus("4.0.0-pre", "v4.0.0"), "available");
    assert.equal(compareUpdateStatus("4.0.0", "v4.0.0-pre"), "dev");
    assert.equal(compareUpdateStatus("4.0.0-pre", "v4.0.0-pre"), "latest");
    assert.equal(compareUpdateStatus("4.0.0-alpha.1", "v4.0.0-alpha.beta"), "available");
    assert.equal(compareUpdateStatus("4.0.0-alpha.beta", "v4.0.0-beta"), "available");
    assert.equal(compareUpdateStatus("4.0.0-beta.2", "v4.0.0-beta.11"), "available");
    assert.equal(compareUpdateStatus("4.0.0+build1", "v4.0.0"), "latest");
});

test("settings schema accepts the default settings shape", () => {
    assert.equal(
        settingsError({
            shell: "bash",
            shellArgs: "",
            cwd: "/tmp",
            keyboard: "en-US",
            theme: "tron",
            termFontSize: 15,
            audio: true,
            audioVolume: 1.0,
            disableFeedbackAudio: false,
            clockHours: 24,
            pingAddr: "1.1.1.1",
            port: 3000,
            nointro: false,
            nocursor: false,
            forceFullscreen: true,
            allowWindowed: false,
            excludeThreadsFromToplist: true,
            hideDotfiles: false,
            fsListView: false,
            experimentalGlobeFeatures: false,
            experimentalFeatures: false,
        }),
        null
    );
});

test("settings schema accepts the editor-built shape (env string, iface false)", () => {
    assert.equal(
        settingsError({ shell: "bash", env: "", username: "example", monitor: 0, iface: false, keepGeometry: true }),
        null
    );
    assert.equal(settingsError({ env: { FOO: "bar" } }), null);
});

test("settings schema rejects unknown keys instead of stripping them", () => {
    assert.match(settingsError({ shell: "bash", shel: "bash" }) ?? "", /unknown settings key: shel/);
});

test("settings schema rejects wrong types and out-of-range values", () => {
    assert.match(settingsError({ port: 0 }) ?? "", /port must be an integer 1024-65529/);
    assert.match(settingsError({ port: 70000 }) ?? "", /port must be an integer 1024-65529/);
    assert.match(settingsError({ port: "3000" }) ?? "", /port must be an integer 1024-65529/);
    assert.match(settingsError({ audioVolume: 1.5 }) ?? "", /audioVolume must be a number 0-1/);
    assert.match(settingsError({ theme: 42 }) ?? "", /theme must match/);
    assert.match(settingsError({ env: { FOO: 42 } }) ?? "", /env\.FOO must be a string/);
    assert.match(settingsError("bash") ?? "", /settings must be an object/);
});

test("getWindowState returns the stored boolean, defaults otherwise", async () => {
    const getWindowState = (stored) => {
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
            readJsonFile: () => stored,
            writeFileAtomicSync: () => {},
            confirmInMain: async () => ({ allowed: true }),
            reject: (message) => {
                throw new Error(message);
            },
            log: { warn() {} },
        });
        return dispatchInvoke({ ns: "settings", method: "getWindowState", args: [] });
    };
    assert.deepEqual(await getWindowState({ useFullscreen: false }), { useFullscreen: false });
    assert.deepEqual(await getWindowState({ useFullscreen: "yes" }), { useFullscreen: true });
    assert.deepEqual(await getWindowState({}), { useFullscreen: true });
    assert.deepEqual(await getWindowState(null), { useFullscreen: true });
});
