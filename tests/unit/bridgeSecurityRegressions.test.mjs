// Bridge security regressions: navigation pin, secret redaction, RPC
// bounds, side-channel identity, terminal early output, shortcut
// duplicates, sysinfo cache TTL sharing, atomic-write mode.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";

const require = createRequire(import.meta.url);
const { dispatchInvoke, registerInvoke, resetRPCRegistry, sanitizeRpcName } = require("../../src/main/rpcRegistry.ts");
const { registerSettingsBridge } = require("../../src/bridge/settings.ts");
const { registerShortcutsBridge } = require("../../src/bridge/shortcuts.ts");
const { registerAssetsBridge } = require("../../src/bridge/assets.ts");
const { MAXMIND_UNCHANGED } = require("../../src/shared/settingsSecrets.ts");
const { settingsChangeConfirmation } = require("../../src/lib/confirmPolicy.ts");
const { writeFileAtomicSync } = require("../../src/lib/atomicWrite.ts");
const { registerFileBytes, registerMediaFile } = require("../../src/main/fileBytesServer.ts");
const { TerminalServer } = require("../../src/main/terminalServer.ts");
const { findFreePort } = require("../../src/lib/portProbe.ts");
const { SysinfoService } = require("../../src/main/sysinfo.ts");
import { waitFor } from "./waitFor.mjs";
import { tmpDir } from "./fsHelpers.mjs";

function fakeCtx(overrides = {}) {
    resetRPCRegistry();
    return {
        paths: {
            shortcutsFile: "shortcuts.json",
            settingsFile: "settings.json",
            lastWindowStateFile: "lastWindowState.json",
            userDataDir: "/nonexistent",
            themesDir: "/nonexistent/themes",
            kblayoutsDir: "/nonexistent/keyboards",
            assetsDir: "/nonexistent/assets",
        },
        readJsonFile: () => null,
        readSettingsSync: () => ({}),
        validateSettingsSemantics: async () => {},
        writeFileAtomicSync: () => {},
        confirmInMain: async () => ({ allowed: true }),
        reject: (message) => {
            throw new Error(message);
        },
        registerGlobalShortcut: () => true,
        unregisterAllGlobalShortcuts() {},
        pushToRenderer: () => false,
        requireName: (value) => value,
        mirrorReady: Promise.resolve(),
        loadFileIcons: () => ({}),
        log: { warn() {}, note() {}, debug() {}, info() {} },
        win: null,
        ...overrides,
    };
}

const invoke = (ns, method, args = []) => dispatchInvoke({ ns, method, args });

test("navigation rules pin the view to views://mainview/*", () => {
    const boot = fs.readFileSync(new URL("../../src/main/boot.ts", import.meta.url), "utf-8");
    assert.match(boot, /NAVIGATION_RULES = JSON\.stringify\(\["\^\*", "views:\/\/mainview\/\*"\]\)/);
    assert.match(boot, /navigationRules: NAVIGATION_RULES/);
    assert.match(boot, /unhandledRejection/);
});

test("getSettings redacts MaxMind credentials; sentinel save keeps them", async () => {
    const stored = { shell: "/bin/bash", maxmindAccountId: "123456", maxmindLicenseKey: "secret-key-123" };
    let written = null;
    let writeOptions = null;
    registerSettingsBridge(
        fakeCtx({
            readSettingsSync: () => ({ ...stored }),
            readJsonFile: () => ({ ...stored }),
            writeFileAtomicSync: (file, data, options) => {
                written = JSON.parse(data);
                writeOptions = options;
            },
        })
    );
    const got = await invoke("settings", "getSettings");
    assert.equal(got.maxmindAccountId, MAXMIND_UNCHANGED);
    assert.equal(got.maxmindLicenseKey, MAXMIND_UNCHANGED);
    assert.ok(!JSON.stringify(got).includes("secret-key-123"));

    await invoke("settings", "saveSettings", [
        { shell: "/bin/bash", maxmindAccountId: MAXMIND_UNCHANGED, maxmindLicenseKey: MAXMIND_UNCHANGED },
    ]);
    assert.equal(written.maxmindAccountId, "123456");
    assert.equal(written.maxmindLicenseKey, "secret-key-123");
    assert.deepEqual(writeOptions, { mode: 0o600 });
});

test("rpc envelope name caps, log sanitization, in-flight cap", async () => {
    resetRPCRegistry();
    await assert.rejects(invoke("x".repeat(65), "m"), /malformed envelope/);
    await assert.rejects(invoke("ok", "m\nforged"), /unknown method ok:m\?forged/);
    assert.equal(sanitizeRpcName("a\nb\u001b[31m"), "a?b?[31m");

    let release;
    const gate = new Promise((r) => (release = r));
    registerInvoke("test", "block", () => gate);
    const pending = Array.from({ length: 64 }, () => invoke("test", "block"));
    await assert.rejects(invoke("test", "block"), /too many in-flight/);
    release("done");
    assert.deepEqual(await Promise.all(pending), Array(64).fill("done"));
    // Slot freed after completion.
    assert.equal(await invoke("test", "block"), "done");
});

test("confirm dialog shows values in full, never truncated", () => {
    const long = "x".repeat(300);
    const confirmation = settingsChangeConfirmation({ shellArgs: [] }, { shellArgs: [long] });
    assert.ok(confirmation.detail.includes(long), "full 300-char value shown");
    assert.ok(!confirmation.detail.includes("truncated"));
    // Past the show-in-full budget the change is refused, not cut.
    assert.throws(
        () => settingsChangeConfirmation({ shellArgs: [] }, { shellArgs: ["y".repeat(20000)] }),
        /too large to show in full/
    );
});

test("shortcut duplicates in one batch fail; bad trigger charset fails", async () => {
    // Pin non-darwin: on darwin each Ctrl trigger also registers
    // its Cmd twin, which is not what duplicate detection tests.
    registerShortcutsBridge(fakeCtx({ readJsonFile: () => [], platform: "linux" }));
    const result = await invoke("shortcuts", "registerAll", [
        [
            { type: "app", trigger: "Ctrl+Shift+C", action: "COPY", enabled: true },
            { type: "app", trigger: "Ctrl+Shift+C", action: "PASTE", enabled: true },
            { type: "app", trigger: "Ctrl+ Shift+V", action: "PASTE", enabled: true },
            { type: "app", trigger: "Ctrl++V", action: "PASTE", enabled: true },
            { type: "app", trigger: "Ctrl+X", action: "TAB_X", enabled: true },
            { type: "app", trigger: "Ctrl+3", action: "COPY", enabled: true },
        ],
    ]);
    assert.deepEqual(result.registered, ["Ctrl+Shift+C", "Ctrl+1", "Ctrl+2", "Ctrl+3", "Ctrl+4", "Ctrl+5"]);
    assert.deepEqual(result.failed, ["Ctrl+Shift+C", "Ctrl+ Shift+V", "Ctrl++V", "Ctrl+3"]);
});

test("theme/keyboard listing strips only the trailing .json", async () => {
    const dir = tmpDir("edex-assets-");
    try {
        fs.writeFileSync(path.join(dir, "my.json.theme.json"), "{}");
        fs.writeFileSync(path.join(dir, "plain.json"), "{}");
        const ctx = fakeCtx();
        ctx.paths.themesDir = dir;
        ctx.paths.kblayoutsDir = dir;
        registerAssetsBridge(ctx);
        assert.deepEqual((await invoke("assets", "listThemes")).sort(), ["my.json.theme", "plain"]);
        assert.deepEqual((await invoke("assets", "listKeyboards")).sort(), ["my.json.theme", "plain"]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("atomic write mode option pins 0o600", () => {
    const dir = tmpDir("edex-atomic-");
    try {
        const file = path.join(dir, "settings.json");
        writeFileAtomicSync(file, "{}", undefined, { mode: 0o600 });
        if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("side channel: identity pin, token check, CORS reflection", async () => {
    const dir = tmpDir("edex-bytes-");
    try {
        const file = path.join(dir, "doc.pdf");
        fs.writeFileSync(file, "hello-bytes");
        const stat = fs.statSync(file);
        const marker = registerFileBytes(file, stat.size, 1024, { dev: stat.dev, ino: stat.ino, nlink: stat.nlink });
        const res = await fetch(marker.__edexBytesUrl, { headers: { origin: "views://mainview" } });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("access-control-allow-origin"), "views://mainview");
        assert.equal(await res.text(), "hello-bytes");

        // Swapped identity (different inode) is refused.
        const other = path.join(dir, "other.pdf");
        fs.writeFileSync(other, "other-bytes!");
        const otherStat = fs.statSync(other);
        const swapped = registerFileBytes(file, stat.size, 1024, {
            dev: otherStat.dev,
            ino: otherStat.ino,
            nlink: otherStat.nlink,
        });
        assert.equal((await fetch(swapped.__edexBytesUrl)).status, 410);

        // Bad token and foreign origin get nothing readable.
        const media = registerMediaFile(file, "image/png", { dev: stat.dev, ino: stat.ino, nlink: stat.nlink });
        assert.equal((await fetch(media.replace(/t=[0-9a-f]+/, `t=${"0".repeat(64)}`))).status, 404);
        const foreign = await fetch(media, { headers: { origin: "http://evil.example" } });
        assert.equal(foreign.status, 200);
        assert.equal(foreign.headers.get("access-control-allow-origin"), null);
        await foreign.text();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test(
    "terminal output before connect is buffered and flushed on open",
    { skip: process.platform === "win32" ? "win32: needs bash -c / sleep / POSIX paths" : false },
    async () => {
        const port = await findFreePort(33000 + Math.floor(Math.random() * 2000));
        const server = new TerminalServer({
            shell: "bash",
            // CD_DONE re-arms the cwd tick flag after cd, so a probe racing ahead cannot strand _cwd at "/" (flag is
            // only set by terminal output). sleep 10 outlives the 2s probe gate + 1s tick; close() kills it.
            params: ["-c", "echo EARLY_MARKER; cd /tmp; echo CD_DONE; sleep 10"],
            cwd: "/",
            env: { ...process.env, TERM: "xterm-256color" },
            port,
            onPush: () => {},
        });
        try {
            await server.whenListening;
            // The shell spawns on first Resize, so drive that before
            // connecting: output must land in the early buffer, not
            // go straight to a connected client.
            server.handleRendererMessage(["Resize", "80", "24"]);
            await waitFor(
                () => String(server._earlyBuffer).includes("EARLY_MARKER"),
                "early output buffered pre-connect"
            );
            const chunks = [];
            const ws = new WebSocket(`ws://127.0.0.1:${server.port}`, ["edex-terminal", server.token]);
            try {
                ws.addEventListener("message", (e) => chunks.push(String(e.data)));
                const wsError = new Promise((_, reject) =>
                    ws.addEventListener("error", () => reject(new Error("ws error")))
                );
                wsError.catch(() => {}); // race loser must not reject unhandled
                await Promise.race([
                    waitFor(() => chunks.join("").includes("EARLY_MARKER"), "early buffer flushed on open"),
                    wsError,
                ]);
            } finally {
                ws.close();
            }
            assert.match(chunks.join(""), /EARLY_MARKER/);
            // cwd tick flags were set pre-connect, so tracking ran. Compare
            // realpaths: macOS lsof reports the resolved /private/tmp.
            const tmpReal = fs.realpathSync("/tmp");
            await waitFor(() => server._cwd === tmpReal, "cwd tracked to /tmp");
            assert.equal(server._cwd, tmpReal);
        } finally {
            server.close();
        }
    }
);

test("processes cache expires at the shortest view TTL", async () => {
    let executions = 0;
    const svc = new SysinfoService(() => {}, {
        execute: async () => {
            executions++;
            return { all: 1, list: [{ pid: 1, name: "p", cpu: 1, mem: 1 }] };
        },
    });
    try {
        await svc.call("processesCount");
        assert.equal(executions, 1);
        // The shared entry must expire at processesTop's 1900ms
        // TTL, not processesCount's 4900ms.
        const [entry] = svc.cache.values();
        assert.ok(entry.expires - Date.now() <= 1900, `expires in ${entry.expires - Date.now()}ms`);
        // Within TTL the top view shares the execution...
        await svc.call("processesTop");
        assert.equal(executions, 1);
        // ...and past it, it re-executes instead of serving stale.
        entry.expires = Date.now() - 1;
        await svc.call("processesTop");
        assert.equal(executions, 2);
    } finally {
        svc.dispose();
    }
});
