import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { sanitizeTerminalEnv } = require("../../src/lib/terminalEnv.ts");
const { isDeniedSettingsEnvKey } = require("../../src/lib/settingsNormalize.ts");

test("strips launcher CEF LD_PRELOAD and Electrobun bookkeeping", () => {
    const out = sanitizeTerminalEnv({
        PATH: "/usr/bin",
        LD_PRELOAD: "./libcef.so:./libvk_swiftshader.so",
        ELECTROBUN_CONSOLE: "1",
        COTTONTAIL_ELECTROBUN_CHANNEL: "dev",
    });
    assert.deepEqual(out, { PATH: "/usr/bin" });
});

test("keeps absolute user loader entries, drops relative and CEF ones", () => {
    const out = sanitizeTerminalEnv({
        LD_PRELOAD: "/opt/mine.so:./libcef.so:relative.so:/app/bin/libcef.so",
        LD_LIBRARY_PATH: "/usr/local/lib:./cef",
    });
    assert.equal(out.LD_PRELOAD, "/opt/mine.so");
    assert.equal(out.LD_LIBRARY_PATH, "/usr/local/lib");
});

test("env denylist: TLS-verify-off and Vulkan loader keys are denied", () => {
    for (const key of [
        "NODE_TLS_REJECT_UNAUTHORIZED",
        "PYTHONHTTPSVERIFY",
        "GIT_SSL_NO_VERIFY",
        "VK_ICD_FILENAMES",
        "VK_LAYER_PATH",
        "VK_DRIVER_FILES",
        "VK_ADD_LAYER_PATH",
        "CURL_CA_BUNDLE",
        "GIT_SSL_CAINFO",
        "node_tls_reject_unauthorized",
    ]) {
        assert.equal(isDeniedSettingsEnvKey(key), true, key);
    }
    assert.equal(isDeniedSettingsEnvKey("VK_LOADER_DEBUG"), false, "harmless neighbour stays settable");
});
