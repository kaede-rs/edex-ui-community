// Regression tests: write-confirm coverage for executable/config types, sensitive-path
// additions, config-write preview+hash, ping/openPath rate limits, case-insensitive realpath
// equality, geo/confirm/schema/sysinfo/poll guards, relative shell resolution, win32 env
// case folding, shared atomic temp writes, updateCheck opt-out setting.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { openPathVerdict } from "../../src/lib/openPathPolicy.ts";
import { registerFsBridge } from "../../src/bridge/fs.ts";
import { registerShellBridge } from "../../src/bridge/shell.ts";
import { createPingLookup } from "../../src/bridge/net.ts";
import { dispatchInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { createGeoLookup } from "../../src/lib/geoLookup.ts";
import { settingsChangeConfirmation } from "../../src/lib/confirmPolicy.ts";
import { safeParseSettings } from "../../src/lib/settingsSchema.ts";
import { defaultSettings } from "../../src/lib/bootDefaults.ts";
import { normalizeEnv } from "../../src/lib/settingsNormalize.ts";
import { resolveExecutable } from "../../src/lib/resolveExecutable.ts";
import { writeTempFile, renameWithRetry, fsyncParentDir } from "../../src/lib/atomicWrite.ts";
import { SysinfoService } from "../../src/main/sysinfo.ts";
import { pollWhileVisible } from "../../src/lib/pollWhileVisible.ts";
import { tmpDir } from "./fsHelpers.mjs";
import { waitFor } from "./waitFor.mjs";

const invoke = (ns, method, args = []) => dispatchInvoke({ ns, method, args });

test("write confirmation: openPath-refused executable/config types and build-config files prompt", () => {
    const caps = new FsCapabilities({});
    for (const name of [
        "x.reg",
        "x.hta",
        "x.wsf",
        "x.jse",
        "x.vbe",
        "x.sct",
        "x.inf",
        "x.url",
        "x.scf",
        "x.lnk",
        "x.chm",
        "x.jar",
        "x.msi",
        "x.exe",
        "x.dll",
        "x.com",
        "x.scr",
        "x.cpl",
        "x.msc",
        "x.jnlp",
        "x.mobileconfig",
        "x.rdp",
        "x.command",
        "x.service",
        "x.ps1",
        "docker-compose.yml",
        "docker-compose.yaml",
        "compose.yml",
        "compose.yaml",
        "mise.toml",
        "bunfig.toml",
        "rust-toolchain.toml",
        "rust-toolchain",
        "app.code-workspace",
        "unit.service",
        "main.tf",
        "evil.txt:payload.exe",
        "evil.exe.",
    ]) {
        assert.equal(caps.requiresWriteConfirmation(`/home/u/project/${name}`), true, name);
    }
    // Ordinary source and build-adjacent config prompt like the
    // refused set (a silent overwrite executes at the next
    // build/run); plain documents stay prompt-free.
    for (const name of ["index.js", "index.ts", "page.html", "icon.svg", "data.json", "config.toml"]) {
        assert.equal(caps.requiresWriteConfirmation(`/home/u/project/${name}`), true, name);
    }
    assert.equal(caps.requiresWriteConfirmation("/home/u/project/notes.md"), false);
    // The shared set also refuses .dll/.jnlp at open time.
    assert.equal(openPathVerdict({ name: "x.dll", isDirectory: false, platform: "win32" }).action, "deny");
    assert.equal(openPathVerdict({ name: "x.jnlp", isDirectory: false }).action, "deny");
});

test("sensitive paths: editor state, NSS db, copilot/composer/vesktop/librewolf/pip credentials denied", () => {
    const caps = new FsCapabilities({});
    for (const target of [
        "/home/u/.config/Cursor/User/globalStorage/state.vscdb",
        "/home/u/.config/Windsurf/User/globalStorage/state.vscdb",
        "/home/u/project/state.vscdb",
        "/home/u/.pki/nssdb/key4.db",
        "/home/u/.config/github-copilot/apps.json",
        "/home/u/.config/composer/auth.json",
        "/home/u/.config/vesktop/settings.json",
        "/home/u/.config/librewolf/abc.default/cookies.sqlite",
        "/home/u/.config/pip/pip.conf",
    ]) {
        assert.equal(caps.isSensitive(target), true, target);
    }
    for (const target of [
        "/home/u/project/pip.conf",
        "/home/u/project/composer.json",
        "/home/u/.config/cursor-rules/x.md",
    ]) {
        assert.equal(caps.isSensitive(target), false, target);
    }
});

test("config write confirmation shows preview + SHA-256, secret-looking lines masked", async (t) => {
    if (process.platform === "win32") return t.skip("win32: POSIX fixture paths");
    const home = tmpDir("edex-write-preview-");
    const rc = path.join(home, ".bashrc");
    fs.writeFileSync(rc, "old\n");
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordRead(rc);
    const confirms = [];
    resetRPCRegistry();
    registerFsBridge({
        fsCaps: caps,
        requireAbsolutePath: (value) => value,
        reject: (message) => {
            throw new Error(message);
        },
        confirmInMain: async (title, detail) => {
            confirms.push({ title, detail });
            return { allowed: true };
        },
        log: { warn: () => {} },
        pushToRenderer: () => false,
    });
    const content = "export FOO=bar\nexport API_TOKEN=supersecretvalue\n";
    await invoke("fs", "writeFile", [rc, content]);
    const detail = confirms.at(-1).detail;
    assert.match(detail, /Overwrite: 4 bytes -> \d+ bytes/);
    assert.ok(detail.includes(crypto.createHash("sha256").update(content).digest("hex")), detail);
    assert.ok(detail.includes("export FOO=bar"), detail);
    assert.ok(!detail.includes("supersecretvalue"), detail);
    assert.equal(fs.readFileSync(rc, "utf-8"), content);
});

test("ping lookup caches success, cools down failure, keys by target/local", async () => {
    let now = 0;
    let calls = 0;
    let fail = false;
    const ping = createPingLookup(
        async () => {
            calls++;
            if (fail) throw new Error("timeout");
            return calls;
        },
        () => now
    );
    assert.equal(await ping("1.1.1.1", 80, "192.168.1.2"), 1);
    assert.equal(await ping("1.1.1.1", 80, "192.168.1.2"), 1, "cached within TTL");
    assert.equal(await ping("1.1.1.1", 80, "192.168.1.3"), 2, "different local address re-pings");
    now += 60_000;
    assert.equal(await ping("1.1.1.1", 80, "192.168.1.2"), 3, "TTL expiry re-pings");
    fail = true;
    now += 60_000;
    await assert.rejects(ping("1.1.1.1", 80, "192.168.1.2"), /timeout/);
    const callsAfterFail = calls;
    await assert.rejects(ping("1.1.1.1", 80, "192.168.1.2"), /timeout/);
    assert.equal(calls, callsAfterFail, "failure cooldown does not re-ping");
});

test("openPath cooldown: second successful open within 1s is rate-limited", async () => {
    const dir = tmpDir("edex-openpath-cooldown-");
    const target = path.join(dir, "note.txt");
    fs.writeFileSync(target, "hi");
    let opens = 0;
    resetRPCRegistry();
    registerShellBridge({
        reject: (message) => {
            throw new Error(message);
        },
        requireAbsolutePath: (value) => value,
        fsCaps: { canOpen: () => true, isProtected: () => false },
        confirmInMain: async () => ({ allowed: true }),
        openExternal: () => true,
        openPath: () => {
            opens++;
            return true;
        },
    });
    assert.equal(await invoke("shell", "openPath", [target]), "");
    await assert.rejects(invoke("shell", "openPath", [target]), /openPath rate-limited/);
    assert.equal(opens, 1);
});

test("case-insensitive realpath spelling is not a swap (recordListingChunked + canWrite)", async () => {
    let flip = false;
    const fsImpl = {
        realpathSync: (p) => (flip ? p.toLowerCase() : p),
        statSync: () => ({ dev: 1, ino: 7, mode: 0o644 }),
    };
    const caps = new FsCapabilities({
        platform: "win32",
        pathImpl: path.win32,
        fsImpl,
        seedRoots: ["C:\\Users\\U"],
    });
    const dir = "C:\\Users\\U\\Dir";
    assert.equal(
        await caps.recordListingChunked(dir, [{ name: "Note.txt", isFile: true, isSymbolicLink: false }], true),
        true
    );
    flip = true;
    // Same dir/file, realpath now lowercased: recording must not revoke as a swap.
    assert.equal(
        await caps.recordListingChunked(dir, [{ name: "Note.txt", isFile: true, isSymbolicLink: false }], true),
        true
    );
    caps.recordRead("C:\\Users\\U\\Dir\\Note.txt", { dev: 1, ino: 7 });
    flip = false;
    assert.equal(caps.canWrite("C:\\Users\\U\\Dir\\Note.txt"), true);
});

test("geoLookup reader.get throw resolves null, never rejects", async () => {
    const geo = createGeoLookup(async () => ({
        get: () => {
            throw new Error("corrupt record");
        },
    }));
    assert.equal(await geo.lookup("1.2.3.4"), null);
});

test("env diff: prototype-named keys are added/removed, not changed", () => {
    // win32 env names fold to upper in normalizeEnv, so the diff
    // shows the folded spelling there; the added/removed (not
    // changed) classification is the point on both.
    const win = process.platform === "win32";
    const added = settingsChangeConfirmation(
        { shell: "bash", env: {} },
        { shell: "bash", env: { toString: "x", constructor: "y" } }
    );
    assert.match(added.detail, win ? /added: CONSTRUCTOR=y, TOSTRING=x/ : /added: constructor=y, toString=x/);
    const removed = settingsChangeConfirmation(
        { shell: "bash", env: { hasOwnProperty: "z" } },
        { shell: "bash", env: {} }
    );
    assert.match(removed.detail, win ? /removed: HASOWNPROPERTY=z/ : /removed: hasOwnProperty=z/);
});

test("pingAddr schema: real IP/hostname parser", () => {
    const ok = (pingAddr) => safeParseSettings({ pingAddr }).success;
    for (const good of ["1.1.1.1", "2606:4700:4700::1111", "::1", "one.one.one.one", "localhost", "a-b.example.com"]) {
        assert.equal(ok(good), true, good);
    }
    for (const bad of [
        ":::",
        "999.999.999.999",
        "1.2.3.256",
        "1.2.3",
        "-bad-.example.com",
        "bad..example.com",
        "exa mple.com",
        "a".repeat(64) + ".com",
        "123.456",
    ]) {
        assert.equal(ok(bad), false, bad);
    }
});

test("sysinfo processes views fail closed on a non-array list", async () => {
    const svc = new SysinfoService(() => {}, { execute: async () => ({ all: 0, list: "nope" }) });
    try {
        assert.deepEqual(await svc.call("processesTop"), { all: 0, list: [] });
        assert.deepEqual(await svc.call("processesAggTop"), { all: 0, list: [] });
    } finally {
        await svc.dispose?.();
    }
});

test("pollWhileVisible: fn throwing on return still restarts the interval", async () => {
    const listeners = new Map();
    const previousDocument = globalThis.document;
    globalThis.document = {
        hidden: true,
        addEventListener: (type, fn) => listeners.set(type, fn),
        removeEventListener: () => {},
    };
    let calls = 0;
    const handle = pollWhileVisible(() => {
        calls++;
        if (calls === 1) throw new Error("boom");
    }, 15);
    try {
        globalThis.document.hidden = false;
        assert.throws(() => listeners.get("visibilitychange")(), /boom/);
        await waitFor(() => calls >= 3, "interval restarted after throw");
    } finally {
        handle.clear();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test("resolveExecutable: relative path with separator is absolutized, bare name uses PATH lookup", () => {
    // win32 only accepts .exe/.com shells (extensionless is
    // rejected by design), so the fixture carries the suffix
    // there; the directory case needs it too, or it would pass
    // on the extension check instead of the isFile check.
    const exe = process.platform === "win32" ? ".exe" : "";
    const dir = tmpDir("edex-resolve-exec-");
    const shell = path.join(dir, `myshell${exe}`);
    fs.writeFileSync(shell, "#!/bin/sh\n", { mode: 0o755 });
    const relative = path.relative(process.cwd(), shell);
    assert.ok(relative.includes(path.sep), relative);
    assert.equal(resolveExecutable(relative), path.resolve(relative));
    assert.equal(resolveExecutable(path.join(dir, `missing${exe}`)), null);
    const shellDir = path.join(dir, `shelldir${exe}`);
    fs.mkdirSync(shellDir);
    assert.equal(resolveExecutable(shellDir), null, "directory is not an executable");
    assert.equal(resolveExecutable("myshell", { which: () => shell }), shell);
    assert.equal(resolveExecutable("myshell", { which: () => null }), null);
});

test("normalizeEnv win32: case-duplicate keys fold to upper, later wins; POSIX keeps both", () => {
    assert.deepEqual(
        normalizeEnv({ Foo: "1", FOO: "2", bar: "3" }, () => {}, "win32"),
        { FOO: "2", BAR: "3" }
    );
    assert.deepEqual(
        normalizeEnv({ Foo: "1", FOO: "2" }, () => {}, "linux"),
        { Foo: "1", FOO: "2" }
    );
});

test("atomicWrite shared temp: owner-only window, mode applied, rename retry + dir fsync exported", async (t) => {
    if (process.platform === "win32") return t.skip("win32: POSIX mode bits");
    const dir = tmpDir("edex-atomic-temp-");
    const target = path.join(dir, "config.txt");
    const tmp = await writeTempFile(target, "hello", { mode: 0o640 });
    assert.equal(fs.readFileSync(tmp, "utf-8"), "hello");
    assert.equal(fs.statSync(tmp).mode & 0o777, 0o640);
    await renameWithRetry(tmp, target);
    await fsyncParentDir(target);
    assert.equal(fs.readFileSync(target, "utf-8"), "hello");
    assert.equal(fs.readdirSync(dir).length, 1, "no temp left behind");
});

test("updateCheck setting: schema + default true, enabling prompts like externalIpLookup", () => {
    assert.equal(defaultSettings("/home/tester", "linux", null).updateCheck, true);
    assert.equal(safeParseSettings({ updateCheck: false }).success, true);
    assert.equal(safeParseSettings({ updateCheck: "no" }).success, false);
    const enabling = settingsChangeConfirmation({ updateCheck: false }, { updateCheck: true });
    assert.match(enabling.reason, /updateCheck/);
    assert.equal(settingsChangeConfirmation({ updateCheck: true }, { updateCheck: false }), null);
    // Omitting a stored false resets to the true default: that enabling prompts too.
    assert.match(settingsChangeConfirmation({ updateCheck: false }, {}).reason, /updateCheck/);
});
