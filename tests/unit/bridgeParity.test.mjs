import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { computeTerminalColors } = require("../../src/lib/terminalColors.ts");
const { defaultSettings } = require("../../src/lib/bootDefaults.ts");
const Color = require("color").default;

test("computeTerminalColors returns 16 hex entries, fallback filter", () => {
    const out = computeTerminalColors(Color, null, "rgb(170, 207, 209)");
    assert.equal(Object.keys(out).length, 16);
    for (const v of Object.values(out)) assert.match(v, /^#[0-9A-Fa-f]{6}$/);
});

test("computeTerminalColors rejects bad themeColor and NaN filter steps", () => {
    assert.throws(() => computeTerminalColors(Color, null, "rgb(999, 0, 0)"));
    assert.throws(() => computeTerminalColors(Color, null, "red"));
    const out = computeTerminalColors(Color, ["lighten(NaN)"], "rgb(1, 2, 3)");
    for (const v of Object.values(out)) assert.match(v, /^#[0-9A-Fa-f]{6}$/);
    const custom = computeTerminalColors(Color, ["negate()", "mix(0.5)"], "rgb(1, 2, 3)");
    assert.equal(Object.keys(custom).length, 16);
});

test("defaultSettings shape is stable", () => {
    const d = defaultSettings("/home/tester", "linux", null);
    assert.match(d.shell, /^\/(usr\/)?bin\/bash$/);
    assert.equal(d.cwd, "/home/tester");
    assert.equal(d.port, 3000);
    assert.equal(d.geoIpLookup, false); // opt-in only
    assert.equal(d.maxmindAccountId, "");
    assert.equal(d.maxmindLicenseKey, "");
    assert.match(
        defaultSettings("C:\\Users\\t", "win32", null).shell,
        /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/
    );
});

function read(rel) {
    return fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
}

function adapterCalls() {
    const adapter = read("src/renderer/edexAdapter.ts");
    const invoked = new Set();
    const sent = new Set();
    for (const m of adapter.matchAll(/\binvoke(?:<[^>]+>)?\("([a-z]+)",\s*"([A-Za-z]+)"/g)) {
        invoked.add(`${m[1]}:${m[2]}`);
    }
    for (const m of adapter.matchAll(/\bsend\("([a-z]+)",\s*"([A-Za-z]+)"/g)) {
        sent.add(`${m[1]}:${m[2]}`);
    }
    const subscribed = new Set();
    for (const m of adapter.matchAll(/\bsubscribe\("([^"]+)"/g)) {
        subscribed.add(m[1]);
    }
    return { adapter, invoked, sent, subscribed };
}

function bridgeRegistrations() {
    const bridgeDir = new URL("../../src/bridge/", import.meta.url);
    const invoked = new Set();
    const sent = new Set();
    for (const file of fs.readdirSync(bridgeDir).filter((f) => f.endsWith(".ts"))) {
        const source = fs.readFileSync(new URL(file, bridgeDir), "utf8");
        // registerInvoke/registerSend direct calls; the bare
        // invoke/send spellings remain for bridge files still on
        // the old wrapper import.
        for (const m of source.matchAll(/^\s+registerInvoke\("([a-z]+)",\s*"([A-Za-z]+)"/gm)) {
            invoked.add(`${m[1]}:${m[2]}`);
        }
        for (const m of source.matchAll(/^\s+(?:registerSend|send)\("([a-z]+)",\s*"([A-Za-z]+)"/gm)) {
            sent.add(`${m[1]}:${m[2]}`);
        }
    }
    return { invoked, sent };
}

test("edexAdapter invoke/send surface matches bridge registrations exactly", () => {
    const adapter = adapterCalls();
    const bridge = bridgeRegistrations();
    assert.ok(adapter.invoked.size > 40, `expected many invoke methods, got ${adapter.invoked.size}`);
    assert.ok(adapter.sent.size > 0, "expected send methods");
    // fs.mediaUrl is the loopback-URL replacement for file://
    // media previews; it must stay wired on both sides.
    assert.ok(adapter.invoked.has("fs:mediaUrl"), "adapter exposes fs.mediaUrl");
    assert.ok(bridge.invoked.has("fs:mediaUrl"), "bridge registers fs.mediaUrl");
    // Both directions: an adapter call without a handler dies at
    // runtime with "unknown method"; a handler without an adapter
    // entry is dead surface the renderer cannot reach.
    for (const method of adapter.invoked) {
        assert.ok(bridge.invoked.has(method), `no bridge invoke handler for ${method}`);
    }
    for (const method of bridge.invoked) {
        assert.ok(adapter.invoked.has(method), `bridge invoke handler ${method} not exposed by adapter`);
    }
    for (const method of adapter.sent) {
        assert.ok(bridge.sent.has(method), `no bridge send handler for ${method}`);
    }
    for (const method of bridge.sent) {
        assert.ok(adapter.sent.has(method), `bridge send handler ${method} not exposed by adapter`);
    }
});

test("adapter push subscriptions are all pushed from main", () => {
    const { subscribed } = adapterCalls();
    const main =
        read("src/main/boot.ts") +
        read("src/main/sysinfo.ts") +
        read("src/bun/index.ts") +
        fs
            .readdirSync(new URL("../../src/bridge/", import.meta.url))
            .filter((f) => f.endsWith(".ts"))
            .map((f) => read(`src/bridge/${f}`))
            .join("");
    assert.deepEqual(
        [...subscribed].sort(),
        [
            "edex:fs:changed",
            "edex:shortcuts:trigger",
            "edex:sysinfo:update",
            "edex:window:leave-full-screen",
            "edex:window:resize",
        ].sort()
    );
    for (const channel of subscribed) {
        assert.ok(main.includes(`"${channel}"`), `main never pushes ${channel}`);
    }
    // Terminal cwd/process pushes use the per-port channel the
    // adapter subscribes to via template literal.
    assert.match(read("src/renderer/edexAdapter.ts"), /subscribe\(`terminal_channel-\$\{[^}]+\}`/);
    assert.match(main, /pushToRenderer\(`terminal_channel-\$\{[^}]+\}`/, "main pushes terminal_channel-<port>");
});

test("settings overrides register with the other handlers, before terminal startup", () => {
    // The renderer calls getThemeOverride/getKbOverride during
    // boot; registering them after terminal startup raced that
    // call and left a blank window ("unknown method").
    const index = read("src/bun/index.ts");
    const calls = [...index.matchAll(/^\s+registerSettingsOverrides\(ctx\);$/gm)];
    assert.equal(calls.length, 1, "registerSettingsOverrides must be called exactly once");
    const overridesAt = calls[0].index;
    assert.ok(overridesAt > index.indexOf("registerSettingsBridge(ctx);"), "after registerSettingsBridge");
    assert.ok(overridesAt < index.indexOf("async function startTerminal"), "before terminal startup");
    assert.ok(overridesAt < index.indexOf("registerFsBridge(ctx);"), "inside registerHandlers");
});
