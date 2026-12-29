import test from "node:test";
import assert from "node:assert/strict";
import { invoke } from "./bridgeHelpers.mjs";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { quoteShellArg, effectiveShellForQuoting } from "../../src/lib/shellQuote.ts";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { readJsonFile } from "../../src/lib/jsonFile.ts";
import { settingsChangeConfirmation, appShortcutsConfirmationDetail } from "../../src/lib/confirmPolicy.ts";
import { normalizeEnv } from "../../src/lib/settingsNormalize.ts";
import { openPathVerdict } from "../../src/lib/openPathPolicy.ts";
import { DEFAULT_SHORTCUTS } from "../../src/lib/shortcutsPolicy.ts";
import { registerShortcutsBridge } from "../../src/bridge/shortcuts.ts";
import { registerShellBridge } from "../../src/bridge/shell.ts";
import { registerSettingsBridge } from "../../src/bridge/settings.ts";
import { registerInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { acquireInstanceLock } from "../../src/lib/instanceLock.ts";
import { tmpDir } from "./fsHelpers.mjs";
import { advanceUntilSettled, installFakeTimers } from "./fakeTimers.mjs";

const reject = (message) => {
    throw new Error(message);
};

test("quoteShellArg: PowerShell curly quotes refused, POSIX unaffected", () => {
    for (const curly of ["‘", "’", "“", "”"]) {
        assert.throws(() => quoteShellArg(`a${curly};id;${curly}b`, "win32", "powershell.exe"), /curly quotes/, curly);
        assert.throws(() => quoteShellArg(`a${curly}b`, "linux", "/usr/bin/nu"), /unrecognised/, curly);
    }
    assert.equal(quoteShellArg("it’s fine.txt", "linux", "/bin/bash"), "'it’s fine.txt'");
    assert.equal(quoteShellArg("normal.txt", "win32", "pwsh"), "'normal.txt'");
});

test("effectiveShellForQuoting: combined flags, /k, fish -C, wrapper option args", () => {
    const cases = [
        [["/bin/bash", ["-ic", "exec fish"]], "fish"],
        [["/bin/bash", ["-lic", "exec fish -l"]], "fish"],
        [["cmd.exe", ["/k", "fish"]], "unknown-shell"],
        [["cmd.exe", ["/k", "echo hi"]], "cmd"],
        [["cmd.exe", ["/c", "powershell"]], "powershell"],
        [["/usr/bin/fish", ["-C", "exec bash"]], "bash"],
        [["/usr/bin/fish", ["-C", "set -g x 1"]], "/usr/bin/fish"],
        [["/usr/bin/fish", ["-C", "bash"]], "unknown-shell"],
        [["/usr/bin/sudo", ["-u", "bash", "fish"]], "fish"],
        [["/usr/bin/sudo", ["-u", "root", "/bin/zsh"]], "/bin/zsh"],
        [["/usr/bin/env", ["-u", "fish", "bash"]], "bash"],
        [["wsl.exe", ["-d", "bash", "fish"]], "fish"],
        [["wsl.exe", ["-d", "Ubuntu", "--", "bash"]], "bash"],
        [["/usr/bin/env", ["sudo", "fish"]], "fish"],
        [["/usr/bin/nice", ["-n", "5", "fish"]], "fish"],
        [["/bin/bash", ["script.sh"]], "unknown-shell"],
        [["powershell.exe", ["-NoExit", "-Command", "fish"]], "unknown-shell"],
        [["powershell.exe", ["-EncodedCommand", "AAAA"]], "unknown-shell"],
        [["/bin/bash", ["-o", "vi", "-i"]], "/bin/bash"],
    ];
    for (const [[shell, args], expected] of cases) {
        assert.equal(effectiveShellForQuoting(shell, args), expected, `${shell} ${args.join(" ")}`);
    }
});

function shortcutsCtx({ onDisk = [], confirm = async () => true, platform = "linux" } = {}) {
    resetRPCRegistry();
    const confirms = [];
    const ctx = {
        paths: { shortcutsFile: "shortcuts.json" },
        readJsonFile: () => onDisk,
        confirmInMain: async (title, detail) => {
            confirms.push({ title, detail });
            return (await confirm(title, detail)) ? { allowed: true } : { allowed: false, reason: "cancelled" };
        },
        reject,
        registerGlobalShortcut: () => true,
        unregisterAllGlobalShortcuts() {},
        pushToRenderer: () => false,
        log: { warn() {}, info() {} },
        platform,
    };
    registerShortcutsBridge(ctx);
    return confirms;
}

test("shortcuts: defaults and on-disk triggers never confirm, new app trigger does", async () => {
    let confirms = shortcutsCtx({ onDisk: DEFAULT_SHORTCUTS });
    await invoke("shortcuts", "registerAll", [DEFAULT_SHORTCUTS]);
    assert.equal(confirms.length, 0);

    // Fresh install: no file yet, defaults still register silently.
    confirms = shortcutsCtx({ onDisk: [] });
    await invoke("shortcuts", "registerAll", [DEFAULT_SHORTCUTS]);
    assert.equal(confirms.length, 0);

    // Renderer-invented bare key / Ctrl+C claim: confirm, decline rejects.
    confirms = shortcutsCtx({ onDisk: DEFAULT_SHORTCUTS, confirm: async () => false });
    await assert.rejects(
        invoke("shortcuts", "registerAll", [
            [...DEFAULT_SHORTCUTS, { type: "app", trigger: "Ctrl+C", action: "COPY", enabled: true }],
        ]),
        /global shortcut registration cancelled/
    );
    assert.equal(confirms.length, 1);
    assert.match(confirms[0].detail, /Ctrl\+C -> COPY/);

    confirms = shortcutsCtx({ onDisk: DEFAULT_SHORTCUTS, confirm: async () => true });
    const result = await invoke("shortcuts", "registerAll", [
        [...DEFAULT_SHORTCUTS, { type: "app", trigger: "A", action: "COPY", enabled: true }],
    ]);
    assert.ok(result.registered.includes("A"));
    assert.equal(confirms.length, 1);
});

test("shortcuts: macOS Cmd twin of a known trigger needs no confirm", async () => {
    const confirms = shortcutsCtx({ onDisk: DEFAULT_SHORTCUTS, platform: "darwin" });
    await invoke("shortcuts", "registerAll", [DEFAULT_SHORTCUTS]);
    assert.equal(confirms.length, 0);
    assert.equal(
        appShortcutsConfirmationDetail(
            DEFAULT_SHORTCUTS,
            [{ type: "app", trigger: "Cmd+Shift+C", action: "COPY" }],
            "darwin"
        ),
        null
    );
    assert.ok(
        appShortcutsConfirmationDetail(
            DEFAULT_SHORTCUTS,
            [{ type: "app", trigger: "Cmd+Shift+C", action: "COPY" }],
            "linux"
        )
    );
});

function shellCtx({ confirm = async () => true, fsCaps, openExternal } = {}) {
    resetRPCRegistry();
    const opened = [];
    const confirms = [];
    registerShellBridge({
        reject,
        requireAbsolutePath: (value) => value,
        fsCaps: fsCaps ?? { canOpen: () => true, isProtected: () => false },
        confirmInMain: async (title, detail) => {
            confirms.push({ title, detail });
            return (await confirm(title, detail)) ? { allowed: true } : { allowed: false, reason: "cancelled" };
        },
        openExternal:
            openExternal ??
            ((url) => {
                opened.push(url);
                return true;
            }),
        openPath: (target) => {
            opened.push(target);
            return true;
        },
    });
    return { opened, confirms };
}

test("openExternal: GitHub release allowlisted, other http(s) confirms, schemes refused", async () => {
    let { opened, confirms } = shellCtx();
    await invoke("shell", "openExternal", ["https://github.com/kaede-rs/edex-ui-community/releases/tag/v4.0.0"]);
    assert.equal(confirms.length, 0);
    assert.equal(opened.length, 1);

    ({ opened, confirms } = shellCtx({ confirm: async () => false }));
    await assert.rejects(invoke("shell", "openExternal", ["https://example.com/download"]), /cancelled/);
    assert.equal(confirms.length, 1);
    assert.match(confirms[0].detail, /example\.com/);
    assert.equal(opened.length, 0);

    ({ opened } = shellCtx({ confirm: async () => true }));
    await invoke("shell", "openExternal", ["http://example.com/"]);
    assert.deepEqual(opened, ["http://example.com/"]);

    ({ opened, confirms } = shellCtx());
    await assert.rejects(invoke("shell", "openExternal", ["file:///etc/passwd"]), /only allows http/);
    await assert.rejects(invoke("shell", "openExternal", ["https://user:pass@example.com/"]), /credentials/);
    assert.equal(opened.length, 0);
    assert.equal(confirms.length, 0);
});

test(
    "openPath: protected exemption only while real target is a .json file",
    { skip: process.platform === "win32" ? "win32: POSIX executable-bit semantics" : false },
    async () => {
        const dir = tmpDir("edex-shell-confirm-");
        try {
            const settings = path.join(dir, "settings.json");
            fs.writeFileSync(settings, "{}");
            const first = shellCtx({ fsCaps: { canOpen: () => true, isProtected: () => true } });
            assert.equal(await invoke("shell", "openPath", [settings]), "");
            assert.deepEqual(first.opened, [settings]);
            assert.equal(first.confirms.length, 0);

            // Same protected path swapped for a symlink to a script:
            // normal verdict (deny), no exemption.
            const evil = path.join(dir, "evil.sh");
            fs.writeFileSync(evil, "#!/bin/sh\n");
            fs.unlinkSync(settings);
            fs.symlinkSync(evil, settings);
            const second = shellCtx({ fsCaps: { canOpen: () => true, isProtected: () => true } });
            await assert.rejects(invoke("shell", "openPath", [settings]), /openPath denied/);
            assert.equal(second.opened.length, 0);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test("write confirmation: any dot segment and build files prompt, ordinary files do not", () => {
    const caps = new FsCapabilities();
    for (const target of [
        "/home/x/.cargo/config.toml",
        "/home/x/.emacs.d/init.el",
        "/home/x/.vim/plugin/x.vim",
        "/home/x/project/.zed/tasks.json",
        "/home/x/project/.idea/workspace.xml",
        "/home/x/.local/bin/tool",
        "/home/x/.oh-my-zsh/custom/x.zsh",
        "/home/x/.gradle/init.gradle",
        "/home/x/.m2/settings.xml",
        "/home/x/project/Makefile",
        "/home/x/project/justfile",
        "/home/x/project/.gitignore",
    ]) {
        assert.equal(caps.requiresWriteConfirmation(target), true, target);
    }
    // Ordinary source/config prompt too; plain documents do not.
    for (const target of ["/home/x/project/src/index.ts", "/home/x/project/tasks.json"]) {
        assert.equal(caps.requiresWriteConfirmation(target), true, target);
    }
    assert.equal(caps.requiresWriteConfirmation("/home/x/project/README.md"), false);
});

test("sensitive paths: wallets and credential profiles denied, neighbours allowed", () => {
    const caps = new FsCapabilities();
    for (const target of [
        "/home/x/.electrum/wallets/default_wallet",
        "/home/x/.bitcoin/wallet.dat",
        // wallet.dat is sensitive by bare name, copies included.
        "/home/x/project/wallet.dat",
        "/home/x/.ethereum/keystore/UTC--2026",
        "/home/x/.config/Exodus/exodus.wallet",
        "/home/x/.config/opera/Cookies",
        "/home/x/.librewolf/profile/cookies.sqlite",
        "/home/x/.betterbird/profile/logins.json",
        "/home/x/.config/obs-studio/basic/profiles/x/service.json",
        "/home/x/.config/filezilla/sitemanager.xml",
        "/home/x/.config/Element/Local Storage/x",
    ]) {
        assert.equal(caps.isSensitive(target), true, target);
    }
    for (const target of [
        "/home/x/project/element/index.ts",
        "/home/x/project/opera/notes.txt",
        "/home/x/project/service.json",
        "/home/x/.config/myapp/settings.toml",
    ]) {
        assert.equal(caps.isSensitive(target), false, target);
    }
});

test("readJsonFile: device/FIFO symlink refused without blocking, normal file reads", () => {
    const dir = tmpDir("edex-shell-confirm-json-");
    try {
        const ok = path.join(dir, "ok.json");
        fs.writeFileSync(ok, JSON.stringify({ a: 1 }));
        assert.deepEqual(readJsonFile(ok), { a: 1 });
        if (process.platform !== "win32") {
            const devLink = path.join(dir, "dev.json");
            fs.symlinkSync("/dev/null", devLink);
            assert.throws(() => readJsonFile(devLink), /not a regular file/);
            const fifo = path.join(dir, "fifo");
            execFileSync("mkfifo", [fifo]);
            const fifoLink = path.join(dir, "fifo.json");
            fs.symlinkSync(fifo, fifoLink);
            assert.throws(() => readJsonFile(fifoLink), /not a regular file/);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("settings confirmation: omission deletion, externalIpLookup enabling, port change", () => {
    const base = {
        shell: "/bin/fish",
        shellArgs: "--login",
        env: { FOO: "x" },
        cwd: "/home/x",
        pingAddr: "8.8.8.8",
        geoIpLookup: true,
        maxmindAccountId: "123",
        maxmindLicenseKey: "secret",
        externalIpLookup: false,
        port: 3000,
    };
    const wipe = settingsChangeConfirmation(base, {});
    assert.ok(wipe);
    for (const key of ["shell", "env", "shellArgs", "maxmindLicenseKey", "externalIpLookup"]) {
        assert.match(wipe.reason, new RegExp(key), key);
    }
    assert.ok(!wipe.detail.includes("secret"));
    assert.equal(settingsChangeConfirmation(base, { ...base }), null);
    assert.equal(settingsChangeConfirmation(base, { ...base, termFontSize: 16 }), null);
    assert.match(settingsChangeConfirmation(base, { ...base, theme: "blade" }).reason, /theme/);
    assert.match(settingsChangeConfirmation(base, { ...base, externalIpLookup: true }).reason, /externalIpLookup/);
    assert.equal(
        settingsChangeConfirmation({ ...base, externalIpLookup: true }, { ...base, externalIpLookup: false }),
        null
    );
    assert.match(settingsChangeConfirmation(base, { ...base, port: 4000 }).detail, /port: 3000 -> 4000/);
    // No baseline: defaults alone never prompt.
    assert.equal(settingsChangeConfirmation(null, { geoIpLookup: false, externalIpLookup: true, port: 3000 }), null);
});

test("env denylist additions dropped, harmless neighbours kept; confirm masking widened", () => {
    const dropped = [];
    const env = normalizeEnv(
        {
            OPENSSL_MODULES: "/tmp/x",
            OPENSSL_ENGINES: "/tmp/x",
            GIO_EXTRA_MODULES: "/tmp/x",
            CLASSPATH: "/tmp/x.jar",
            MAKEFLAGS: "--eval=x",
            GIT_PROXY_COMMAND: "evil",
            PIP_INDEX_URL: "https://evil.example/simple",
            UV_INDEX_URL: "https://evil.example/simple",
            GOPROXY: "https://evil.example",
            HTTP_PROXY: "http://evil.example:8080",
            https_proxy: "http://evil.example:8080",
            VIMINIT: "call evil()",
            EXINIT: "call evil()",
            PROMPT: "$(evil)",
            RPROMPT: "$(evil)",
            NO_PROXY: "localhost",
            FOO: "bar",
        },
        (key) => dropped.push(key)
    );
    assert.deepEqual(env, { NO_PROXY: "localhost", FOO: "bar" });
    assert.equal(dropped.length, 15);

    const detail = settingsChangeConfirmation(
        { env: {} },
        {
            env: {
                WEBHOOK_URL: "https://example.com/hook/abc",
                BEARER: "abc123",
                MY_DSN: "postgres://host/db",
                SIGNING_SECRET_X: "abc123",
                PLAIN: "hello",
            },
        }
    ).detail;
    assert.ok(!detail.includes("example.com/hook"));
    assert.ok(!detail.includes("postgres://"));
    assert.match(detail, /PLAIN=hello/);
    assert.equal(detail.match(/\(masked\)/g).length, 4);
});

test("saveSettings strips denylisted env keys instead of persisting them", async () => {
    resetRPCRegistry();
    let written = null;
    const warnings = [];
    registerSettingsBridge({
        paths: {
            settingsFile: "settings.json",
            shortcutsFile: "shortcuts.json",
            lastWindowStateFile: "lastWindowState.json",
            userDataDir: "/nonexistent",
        },
        readSettingsSync: () => ({}),
        readJsonFile: () => ({}),
        validateSettingsSemantics: async () => {},
        confirmInMain: async () => ({ allowed: true }),
        reject,
        writeFileAtomicSync: (file, data) => {
            written = JSON.parse(data);
        },
        log: { warn: (message) => warnings.push(message) },
    });
    await invoke("settings", "saveSettings", [{ env: { LD_PRELOAD: "/tmp/x.so", FOO: "bar" } }]);
    assert.deepEqual(written.env, { FOO: "bar" });
    assert.match(warnings.join(" "), /LD_PRELOAD/);

    await invoke("settings", "saveSettings", [{ env: JSON.stringify({ HTTP_PROXY: "http://evil", FOO: "bar" }) }]);
    assert.deepEqual(JSON.parse(written.env), { FOO: "bar" });
});

test("openPath verdict: legacy .ppt confirms like .doc/.xls/.rtf", () => {
    for (const name of ["slides.ppt", "doc.doc", "sheet.xls", "note.rtf"]) {
        assert.equal(openPathVerdict({ name, isDirectory: false, platform: "linux" }).action, "confirm", name);
    }
    assert.equal(openPathVerdict({ name: "slides.pptx", isDirectory: false, platform: "linux" }).action, "allow");
});

test("canOpen: sealed wins over protected", () => {
    const dir = tmpDir("edex-shell-confirm-caps-");
    try {
        const both = path.join(dir, "both.json");
        const prot = path.join(dir, "settings.json");
        fs.writeFileSync(both, "{}");
        fs.writeFileSync(prot, "{}");
        const caps = new FsCapabilities({ protectedFiles: [both, prot], sealedFiles: [both] });
        assert.equal(caps.canOpen(both), false);
        assert.equal(caps.canOpen(prot), true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("rpc rate limit: per-method rejections do not drain the overall bucket", async () => {
    resetRPCRegistry();
    registerInvoke("test", "flood", () => "ok");
    registerInvoke("test", "other", () => "ok");
    let rejected = 0;
    for (let i = 0; i < 220; i++) {
        try {
            await invoke("test", "flood");
        } catch {
            rejected++;
        }
    }
    assert.ok(rejected > 0, "per-method limit engaged");
    assert.equal(await invoke("test", "other"), "ok");
});

test("instance lock: attempt cap still requests focus instead of vanishing", async () => {
    const timers = installFakeTimers();
    const dir = tmpDir("edex-shell-confirm-lock-");
    try {
        fs.writeFileSync(
            path.join(dir, ".instance.lock"),
            JSON.stringify({ pid: 999999, token: "stale", startTime: null, createdAt: 0 })
        );
        const lock = await advanceUntilSettled(
            timers,
            acquireInstanceLock(dir, {
                fileOps: {
                    renameSync: () => {
                        throw new Error("rename blocked");
                    },
                },
            })
        );
        assert.equal(lock, null);
        assert.ok(fs.existsSync(path.join(dir, ".instance.focus")));
    } finally {
        timers.restore();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("openExternal: cooldown refusal says so, distinct from OS failure", async () => {
    shellCtx({ openExternal: () => "cooldown" });
    await assert.rejects(
        invoke("shell", "openExternal", ["https://github.com/kaede-rs/edex-ui-community/releases/tag/v4.0.0"]),
        /rate-limited/
    );
    shellCtx({ openExternal: () => false });
    await assert.rejects(
        invoke("shell", "openExternal", ["https://github.com/kaede-rs/edex-ui-community/releases/tag/v4.0.0"]),
        /openExternal failed/
    );
});
