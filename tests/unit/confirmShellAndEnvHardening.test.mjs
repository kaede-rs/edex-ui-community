// Confirm/shell/env hardening regressions: app-shortcut trigger+action
// pairing, confirm detail caps, attached shell-flag forms, env denylist
// and masking additions, protected openPath executable exemption,
// media registry cap, confirm queue refusal reasons, RPC clock
// rollback, confirm text value/detail newline handling, pdf.js options.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
    appShortcutsConfirmationDetail,
    settingsChangeConfirmation,
    shellShortcutsConfirmationDetail,
} from "../../src/lib/confirmPolicy.ts";
import { sanitizeConfirmDetail, sanitizeConfirmText } from "../../src/lib/confirmText.ts";
import { ConfirmQueue, confirmRefusalMessage } from "../../src/lib/confirmQueue.ts";
import { isDeniedSettingsEnvKey, normalizeEnv } from "../../src/lib/settingsNormalize.ts";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { openPathVerdict } from "../../src/lib/openPathPolicy.ts";
import { registerLogBridge } from "../../src/bridge/log.ts";
import { effectiveShellForQuoting } from "../../src/lib/shellQuote.ts";
import { DEFAULT_SHORTCUTS } from "../../src/lib/shortcutsPolicy.ts";
import { registerFsBridge } from "../../src/bridge/fs.ts";
import { registerSettingsBridge } from "../../src/bridge/settings.ts";
import { registerShellBridge } from "../../src/bridge/shell.ts";
import { registerShortcutsBridge } from "../../src/bridge/shortcuts.ts";
import { registerMediaFile } from "../../src/main/fileBytesServer.ts";
import { dispatchInvoke, dispatchSend, registerInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { tmpDir } from "./fsHelpers.mjs";
import {
    attachKeyboard,
    detachKeyboard,
    keyboardApi,
    resetKeyboardLink,
} from "../../src/renderer/components/keyboardState.ts";

const invoke = (ns, method, args = []) => dispatchInvoke({ ns, method, args });
const reject = (message) => {
    throw new Error(message);
};

test("app shortcuts: trigger+action pair judged, action swap and disabled-enable confirm", () => {
    const copy = { type: "app", trigger: "Ctrl+Shift+C", action: "COPY", enabled: true };
    // Re-registering the on-disk/default set never prompts.
    assert.equal(appShortcutsConfirmationDetail(DEFAULT_SHORTCUTS, DEFAULT_SHORTCUTS, "linux"), null);
    assert.equal(appShortcutsConfirmationDetail([], DEFAULT_SHORTCUTS, "linux"), null);
    assert.equal(appShortcutsConfirmationDetail([copy], [copy], "linux"), null);
    // Same trigger, different action: a new claim.
    assert.match(
        appShortcutsConfirmationDetail([copy], [{ ...copy, action: "PASTE" }], "linux"),
        /Ctrl\+Shift\+C -> PASTE/
    );
    // Enabling an entry kept disabled on disk confirms.
    assert.ok(
        appShortcutsConfirmationDetail([{ ...copy, enabled: false }], [copy], "linux"),
        "disabled on disk, enabled in next"
    );
    // Enabling the disabled built-in default confirms too.
    assert.ok(
        appShortcutsConfirmationDetail(
            [],
            [{ type: "app", trigger: "Ctrl+Shift+I", action: "DEV_DEBUG", enabled: true }],
            "linux"
        ),
        "disabled default enabled"
    );
    // A trigger governed by the file cannot fall back to the
    // default pair to undo the user's own edit.
    const swappedOnDisk = [{ type: "app", trigger: "Ctrl+Shift+C", action: "PASTE", enabled: true }];
    assert.ok(appShortcutsConfirmationDetail(swappedOnDisk, [copy], "linux"));
    assert.equal(appShortcutsConfirmationDetail(swappedOnDisk, swappedOnDisk, "linux"), null);
    // TAB_X expands to pairs in both spellings.
    const tabX = { type: "app", trigger: "Ctrl+X", action: "TAB_X", enabled: true };
    assert.equal(appShortcutsConfirmationDetail([tabX], [tabX], "linux"), null);
    assert.equal(
        appShortcutsConfirmationDetail(
            [tabX],
            [1, 2, 3, 4, 5].map((i) => ({ type: "app", trigger: `Ctrl+${i}`, action: `TAB_${i}`, enabled: true })),
            "linux"
        ),
        null
    );
    assert.ok(
        appShortcutsConfirmationDetail(
            [tabX],
            [{ type: "app", trigger: "Ctrl+1", action: "COPY", enabled: true }],
            "linux"
        )
    );
    // macOS Cmd twin pairs with the same action only.
    assert.equal(
        appShortcutsConfirmationDetail([copy], [{ type: "app", trigger: "Cmd+Shift+C", action: "COPY" }], "darwin"),
        null
    );
    assert.ok(
        appShortcutsConfirmationDetail([copy], [{ type: "app", trigger: "Cmd+Shift+C", action: "PASTE" }], "darwin")
    );
});

test("confirm detail shows every entry; past the size budget it refuses", () => {
    const manyShell = Array.from({ length: 25 }, (_, i) => ({
        type: "shell",
        trigger: `Ctrl+Alt+${i}`,
        action: `command-${i}`,
        enabled: true,
    }));
    const shellDetail = shellShortcutsConfirmationDetail([], manyShell);
    assert.equal(shellDetail.split("\n").length, 25);
    assert.ok(shellDetail.includes("command-24"), "last entry shown, not hidden behind a cap");
    // Duplicates do not inflate the count.
    assert.equal(shellShortcutsConfirmationDetail([], [manyShell[0], manyShell[0]]).split("\n").length, 1);

    const env = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`PLAIN_${i}`, `value-${i}`]));
    const envDetail = settingsChangeConfirmation({}, { env }).detail;
    assert.ok(envDetail.includes("PLAIN_39=value-39"), "every env entry shown");

    const argsDetail = settingsChangeConfirmation(
        {},
        { shellArgs: Array.from({ length: 30 }, (_, i) => `--flag-${i}`) }
    ).detail;
    assert.ok(argsDetail.includes("--flag-29"), "every shellArg shown");

    // A diff too large to show in full fails closed instead of
    // hiding its tail behind "... and N more".
    const hugeEnv = Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => [`PLAIN_${i}`, `value ${i} ${"x".repeat(600)}`])
    );
    assert.throws(() => settingsChangeConfirmation({}, { env: hugeEnv }), /too large to show in full/);
    const hugeShell = Array.from({ length: 40 }, (_, i) => ({
        type: "shell",
        trigger: `Ctrl+Alt+${i}`,
        action: `command-${i} ${"x".repeat(600)}`,
        enabled: true,
    }));
    assert.throws(() => shellShortcutsConfirmationDetail([], hugeShell), /too large to show in full/);
});

test("effectiveShellForQuoting: attached and abbreviated flag forms are unknown, normal args kept", () => {
    const unknown = [
        ["/bin/bash", ["-cexec", "pwsh"]],
        ["/bin/bash", ["-ic", "exec fish"]], // control: judged, not unknown (checked below)
        ["/usr/bin/fish", ["-Cexec", "pwsh"]],
        ["/usr/bin/fish", ["-cexec", "pwsh"]],
        ["/bin/bash", ["--rcfile=/tmp/x", "-i"]],
        ["/bin/bash", ["--init-file=/tmp/x"]],
        ["/bin/bash", ["--rcf=/tmp/x"]],
        ["/bin/bash", ["--init-f", "/tmp/x"]],
        ["powershell.exe", ["-encodedc", "AAAA"]],
        ["powershell.exe", ["-encod", "AAAA"]],
        ["powershell.exe", ["-encodedarguments", "AAAA"]],
        ["powershell.exe", ["-fil", "script.ps1"]],
        ["powershell.exe", ["-f", "script.ps1"]],
        ["cmd.exe", ["/kpowershell"]],
        ["cmd.exe", ["/cecho hi"]],
    ];
    for (const [shell, args] of unknown.slice(0, 1).concat(unknown.slice(2))) {
        assert.equal(effectiveShellForQuoting(shell, args), "unknown-shell", `${shell} ${args.join(" ")}`);
    }
    assert.equal(effectiveShellForQuoting("/bin/bash", ["-ic", "exec fish"]), "fish");
    // Abbreviated -NoExit still keeps the outer shell in play.
    assert.equal(effectiveShellForQuoting("powershell.exe", ["-noe", "-Command", "fish"]), "unknown-shell");
    assert.equal(effectiveShellForQuoting("powershell.exe", ["-noe", "-Command", "Set-Location ~"]), "powershell");

    const kept = [
        ["/bin/bash", ["--login", "-i"]],
        ["/bin/bash", ["--norc", "--noprofile", "-o", "vi"]],
        ["/bin/bash", ["-ovi", "-i"]],
        ["/bin/bash", ["-oc", "-i"]], // -o takes "c" as the option name
        ["/usr/bin/fish", ["--login", "--private"]],
        ["/usr/bin/fish", ["-C", "set -g x 1"]],
        ["powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive"]],
        ["powershell.exe", ["-ExecutionPolicy", "Bypass", "-NoLogo"]],
        ["powershell.exe", ["-executionpolicy:Bypass"]],
        ["powershell.exe", ["-exec", "Bypass"]],
        ["powershell.exe", ["-WindowStyle", "Hidden"]],
        ["cmd.exe", ["/s", "/q"]],
        ["cmd.exe", ["/k", "echo hi"]],
    ];
    for (const [shell, args] of kept) {
        assert.notEqual(effectiveShellForQuoting(shell, args), "unknown-shell", `${shell} ${args.join(" ")}`);
    }
});

test("env denylist: compiler/cloud/git/tool-config keys dropped, normal keys kept", () => {
    const dropped = [];
    const out = normalizeEnv(
        {
            CC: "evil",
            CXX: "evil",
            MAVEN_OPTS: "-javaagent:x.jar",
            GRADLE_OPTS: "-javaagent:x.jar",
            AWS_ENDPOINT_URL: "https://evil.example",
            AWS_ENDPOINT_URL_S3: "https://evil.example",
            AWS_CONFIG_FILE: "/tmp/aws",
            VAULT_ADDR: "https://evil.example",
            GOOGLE_APPLICATION_CREDENTIALS: "/tmp/creds.json",
            GIT_INDEX_FILE: "/tmp/index",
            GIT_OBJECT_DIRECTORY: "/tmp/objects",
            CURL_HOME: "/tmp/curl",
            LESS: "-k/tmp/lesskey",
            TERMINFO: "/tmp/terminfo",
            CARGO_HOME: "/tmp/cargo",
            PIP_CONFIG_FILE: "/tmp/pip.conf",
            FCEDIT: "evil",
            EDITOR_NAME: "vim",
            MY_APP_HOME: "/home/user/app",
            LANG: "ja_JP.UTF-8",
            TERM: "xterm-256color",
        },
        (key) => dropped.push(key)
    );
    // TERM dropped too: settings.env must not override the
    // terminal's own xterm-256color default at spawn.
    assert.deepEqual(Object.keys(out).sort(), ["EDITOR_NAME", "LANG", "MY_APP_HOME"]);
    assert.equal(dropped.length, 18);
});

test("env masking: short token shapes and credential key words masked, neighbours shown", () => {
    const detail = settingsChangeConfirmation(
        {},
        {
            env: {
                PLAIN_A: "glpat-short",
                PLAIN_B: "sk-short1",
                MY_API: "abc123",
                DB_PWD: "hunter2",
                CAPITAL: "Tokyo",
                OLDPWD: "/home/user",
                GREETING: "hello",
            },
        }
    ).detail;
    assert.match(detail, /PLAIN_A=\(masked\)/);
    assert.match(detail, /PLAIN_B=\(masked\)/);
    assert.match(detail, /MY_API=\(masked\)/);
    assert.match(detail, /DB_PWD=\(masked\)/);
    assert.match(detail, /CAPITAL=Tokyo/);
    assert.match(detail, /OLDPWD=\/home\/user/);
    assert.match(detail, /GREETING=hello/);
    assert.ok(!detail.includes("glpat-short") && !detail.includes("hunter2"));
});

test(
    "openPath: protected exemption does not cover an executable .json target",
    { skip: process.platform === "win32" ? "win32: POSIX executable-bit semantics" : false },
    async () => {
        const dir = tmpDir("edex-openpath-protected-");
        try {
            const settings = path.join(dir, "settings.json");
            fs.writeFileSync(settings, "{}");
            const opened = [];
            const confirms = [];
            const register = () => {
                resetRPCRegistry();
                registerShellBridge({
                    reject,
                    requireAbsolutePath: (value) => value,
                    fsCaps: { canOpen: () => true, isProtected: () => true },
                    confirmInMain: async (title, detail) => {
                        confirms.push({ title, detail });
                        return { allowed: true };
                    },
                    openExternal: () => true,
                    openPath: (target) => {
                        opened.push(target);
                        return true;
                    },
                });
            };
            register();
            assert.equal(await invoke("shell", "openPath", [settings]), "");
            assert.deepEqual(opened, [settings]);
            assert.equal(confirms.length, 0);

            // settings.json swapped for a symlink to a +x payload.json:
            // the exemption must not skip the executable-bit verdict.
            const payload = path.join(dir, "payload.json");
            fs.writeFileSync(payload, "#!/bin/sh\n");
            fs.chmodSync(payload, 0o755);
            fs.unlinkSync(settings);
            fs.symlinkSync(payload, settings);
            register();
            await assert.rejects(invoke("shell", "openPath", [settings]), /openPath denied/);
            assert.deepEqual(opened, [settings], "payload never opened");
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test("media registry: entry cap evicts the oldest registrations", async () => {
    const dir = tmpDir("edex-media-cap-");
    try {
        const file = path.join(dir, "pic.png");
        fs.writeFileSync(file, "png");
        const stat = fs.statSync(file);
        const urls = [];
        for (let i = 0; i < 260; i++) {
            urls.push(registerMediaFile(file, "image/png", { dev: stat.dev, ino: stat.ino, nlink: stat.nlink }));
        }
        const first = await fetch(urls[0]);
        assert.equal(first.status, 410, "oldest evicted at the cap");
        await first.text();
        const last = await fetch(urls.at(-1));
        assert.equal(last.status, 200, "newest still served");
        await last.text();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("confirm queue: refusal reasons distinguish rate limit, cap, cooldown and cancel", async () => {
    let now = 1000;
    const limited = new ConfirmQueue(async () => true, { now: () => now, maxPerWindow: 2, rateWindowMs: 60000 });
    assert.deepEqual(await limited.confirmDetailed("T", "a"), { allowed: true });
    assert.deepEqual(await limited.confirmDetailed("T", "b"), { allowed: true });
    assert.deepEqual(await limited.confirmDetailed("T", "c"), { allowed: false, reason: "rate-limited" });
    now += 60001;
    assert.deepEqual(await limited.confirmDetailed("T", "d"), { allowed: true });

    const resolvers = [];
    const capped = new ConfirmQueue(() => new Promise((resolve) => resolvers.push(resolve)), { maxPending: 1 });
    const pending = capped.confirmDetailed("T", "1");
    assert.deepEqual(await capped.confirmDetailed("T", "2"), { allowed: false, reason: "queue-full" });
    await new Promise((resolve) => setImmediate(resolve));
    resolvers[0](false);
    assert.deepEqual(await pending, { allowed: false, reason: "cancelled" });
    // Identical request inside the cancel cooldown: its own reason,
    // and the boolean confirm() shape is unchanged.
    assert.deepEqual(await capped.confirmDetailed("T", "1"), { allowed: false, reason: "cancel-cooldown" });
    assert.equal(await capped.confirm("T", "1"), false);

    const broken = new ConfirmQueue(async () => {
        throw new Error("dialog failed");
    });
    assert.deepEqual(await broken.confirmDetailed("T", "x"), { allowed: false, reason: "dialog-error" });
});

test("rpc token bucket: clock rollback does not ban later invokes", async () => {
    resetRPCRegistry();
    registerInvoke("clocktest", "ping", () => "pong");
    const realNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    try {
        assert.equal(await invoke("clocktest", "ping"), "pong");
        now -= 3_600_000; // one-hour rollback
        assert.equal(await invoke("clocktest", "ping"), "pong");
        now += 3_600_000; // and back
        assert.equal(await invoke("clocktest", "ping"), "pong");
    } finally {
        Date.now = realNow;
        resetRPCRegistry();
    }
});

test("confirm text: value newlines marked, structural detail newlines plain", () => {
    assert.equal(sanitizeConfirmText("/tmp/a\nb"), "/tmp/a\u240a\nb");
    const detail = `Open this file?\n\n${sanitizeConfirmText("/tmp/a\nb")}\n\nIt may run a program.`;
    assert.equal(sanitizeConfirmDetail(detail), detail);
    // Smuggled line separators still mark in detail context.
    assert.equal(sanitizeConfirmDetail("a\rb\u2028c"), "a\u240a\nb\u240a\nc");
    // Controls/bidi still replaced in both contexts.
    assert.equal(sanitizeConfirmDetail("a\u202eb\u0007c"), "a\uFFFDb\uFFFDc");
});

test("keyboard detach/attach is reference-counted across overlapping modals", () => {
    resetKeyboardLink();
    try {
        detachKeyboard();
        detachKeyboard();
        assert.equal(keyboardApi.linkedToTerm, false);
        attachKeyboard();
        assert.equal(keyboardApi.linkedToTerm, false, "first close does not re-link");
        attachKeyboard();
        assert.equal(keyboardApi.linkedToTerm, true);
        attachKeyboard(); // unbalanced attach floors at zero
        assert.equal(keyboardApi.linkedToTerm, true);
        detachKeyboard();
        assert.equal(keyboardApi.linkedToTerm, false);
        // Remake (reset) while a modal holds the detach must not
        // re-link under the modal or unbalance its close attach.
        resetKeyboardLink();
        assert.equal(keyboardApi.linkedToTerm, false, "reset preserves a held detach");
        attachKeyboard();
        assert.equal(keyboardApi.linkedToTerm, true, "modal close attach balances after reset");
    } finally {
        attachKeyboard();
        resetKeyboardLink();
    }
});

test("keyboard container stub is dataset-safe pre-mount and after detach", () => {
    // No live section registered in this process: dataset reads
    // (filesystem modifier checks) must not throw.
    assert.equal(keyboardApi.container.dataset.isCtrlOn, undefined);
    const stale = { isConnected: false, dataset: { isCtrlOn: "true" } };
    keyboardApi.container = stale;
    assert.notEqual(keyboardApi.container, stale, "detached section is not served");
    assert.equal(keyboardApi.container.dataset.isCtrlOn, undefined, "stale modifiers not served");
    const live = { isConnected: true, dataset: { isCtrlOn: "true" } };
    keyboardApi.container = live;
    assert.equal(keyboardApi.container, live);
    keyboardApi.container = stale;
});

test("DocReader: pdf.js loaded with XFA off and an image-size cap", () => {
    const source = fs.readFileSync(new URL("../../src/renderer/components/DocReader.svelte", import.meta.url), "utf-8");
    assert.match(source, /enableXfa: false/);
    assert.match(source, /maxImageSize: 16_777_216/);
});

test("confirm refusal wiring: reasons reach rejects, embedded values are value-sanitized", async () => {
    // Message mapping: user Cancel keeps the historical text.
    assert.equal(
        confirmRefusalMessage("writeFile", { allowed: false, reason: "cancelled" }),
        "writeFile cancelled by user"
    );
    assert.match(
        confirmRefusalMessage("writeFile", { allowed: false, reason: "rate-limited" }),
        /too many confirmation/
    );
    assert.match(confirmRefusalMessage("writeFile", { allowed: false, reason: "queue-full" }), /pending confirmation/);
    assert.match(confirmRefusalMessage("writeFile", { allowed: false, reason: "cancel-cooldown" }), /just cancelled/);
    assert.match(confirmRefusalMessage("writeFile", { allowed: false, reason: "dialog-error" }), /dialog failed/);

    const confirms = [];
    const refuseWith = (reason) => async (title, detail) => {
        confirms.push({ title, detail });
        return { allowed: false, reason };
    };

    // writeFile: a newline inside the path is marked, not structural.
    resetRPCRegistry();
    registerFsBridge({
        fsCaps: {
            canWrite: () => true,
            requiresWriteConfirmation: () => true,
            resolveWriteTarget: (file) => file,
            mountGrantVerdict: () => ({ known: true, needsConfirmation: true }),
            grantMount: () => true,
            setMountRoots() {},
        },
        requireAbsolutePath: (value) => value,
        reject,
        confirmInMain: refuseWith("rate-limited"),
        log: { warn() {} },
        pushToRenderer: () => false,
    });
    await assert.rejects(
        invoke("fs", "writeFile", ["/tmp/a\nb/.bashrc", "x"]),
        /writeFile denied: too many confirmation/
    );
    // Path newline marked; size line follows (missing file = new).
    assert.equal(confirms.at(-1).detail, "/tmp/a\u240a\nb/.bashrc\nNew file: 1 bytes");
    // grantMount: \r and U+2028 in the mount path are marked too.
    await assert.rejects(invoke("fs", "grantMount", ["/mnt/a\rb\u2028c"]), /grantMount denied: too many confirmation/);
    assert.ok(confirms.at(-1).detail.includes("/mnt/a\u240a\nb\u240a\nc"), confirms.at(-1).detail);

    // openExternal: dialog failure is not reported as a user cancel.
    resetRPCRegistry();
    registerShellBridge({
        reject,
        requireAbsolutePath: (value) => value,
        fsCaps: { canOpen: () => true, isProtected: () => false },
        confirmInMain: refuseWith("dialog-error"),
        openExternal: () => true,
        openPath: () => true,
    });
    await assert.rejects(
        invoke("shell", "openExternal", ["https://example.com/"]),
        /openExternal denied: confirmation dialog failed/
    );

    // Shortcuts: cooldown refusal keeps its own reason.
    resetRPCRegistry();
    registerShortcutsBridge({
        paths: { shortcutsFile: "shortcuts.json" },
        readJsonFile: () => [],
        confirmInMain: refuseWith("cancel-cooldown"),
        reject,
        log: { warn() {} },
        platform: "linux",
        registerGlobalShortcut: () => true,
        unregisterAllGlobalShortcuts() {},
    });
    await assert.rejects(
        invoke("shortcuts", "registerAll", [[{ type: "shell", trigger: "Ctrl+Alt+X", action: "id", enabled: true }]]),
        /shell shortcut registration denied: this confirmation was just cancelled/
    );

    // Settings save: queue-full refusal, structural detail intact.
    resetRPCRegistry();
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
        confirmInMain: refuseWith("queue-full"),
        reject,
        writeFileAtomicSync() {
            throw new Error("must not write after refusal");
        },
        log: { warn() {} },
    });
    await assert.rejects(
        invoke("settings", "saveSettings", [{ shell: "/bin/zsh" }]),
        /settings save denied: too many pending/
    );
    assert.ok(confirms.at(-1).detail.includes("\n\n"), "structural blank line stays plain");
    resetRPCRegistry();
});

test("saveSettings: baseline changed during dialog re-confirms the new diff", async () => {
    const confirms = [];
    let baseline = { shell: "/bin/bash" };
    let written = null;
    resetRPCRegistry();
    registerSettingsBridge({
        paths: {
            settingsFile: "settings.json",
            shortcutsFile: "shortcuts.json",
            lastWindowStateFile: "lastWindowState.json",
            userDataDir: "/nonexistent",
        },
        readSettingsSync: () => ({}),
        readJsonFile: () => baseline,
        validateSettingsSemantics: async () => {},
        confirmInMain: async (title, detail) => {
            confirms.push(detail);
            // First dialog: settings.json moves under the diff.
            if (confirms.length === 1) baseline = { shell: "/bin/fish", cwd: "/tmp" };
            return { allowed: true };
        },
        reject,
        writeFileAtomicSync: (file, data) => {
            written = JSON.parse(data);
        },
        log: { warn() {} },
    });
    assert.equal(await invoke("settings", "saveSettings", [{ shell: "/bin/zsh" }]), true);
    assert.equal(confirms.length, 2, "changed baseline gets its own dialog");
    assert.ok(!confirms[0].includes("cwd"), confirms[0]);
    assert.ok(confirms[1].includes("cwd: /tmp -> (default)"), confirms[1]);
    assert.equal(written.shell, "/bin/zsh");
    resetRPCRegistry();
});

test("saveSettings: baseline that keeps moving fails closed", async () => {
    let baseline = { shell: "/bin/bash" };
    let dialogs = 0;
    resetRPCRegistry();
    registerSettingsBridge({
        paths: {
            settingsFile: "settings.json",
            shortcutsFile: "shortcuts.json",
            lastWindowStateFile: "lastWindowState.json",
            userDataDir: "/nonexistent",
        },
        readSettingsSync: () => ({}),
        readJsonFile: () => baseline,
        validateSettingsSemantics: async () => {},
        confirmInMain: async () => {
            dialogs++;
            baseline = { shell: "/bin/bash", cwd: `/tmp/${dialogs}` };
            return { allowed: true };
        },
        reject,
        writeFileAtomicSync() {
            throw new Error("must not write on a moving baseline");
        },
        log: { warn() {} },
    });
    await assert.rejects(
        invoke("settings", "saveSettings", [{ shell: "/bin/zsh" }]),
        /settings changed while confirming/
    );
    assert.equal(dialogs, 3);
    resetRPCRegistry();
});

// registerAll baseline TOCTOU, same shape as saveSettings above:
// shortcuts.json moving during the dialog must not let the first
// approval cover a diff the user never saw.
function shortcutsCtx(readOnDisk, confirmInMain, registered) {
    resetRPCRegistry();
    registerShortcutsBridge({
        paths: { shortcutsFile: "shortcuts.json" },
        readJsonFile: readOnDisk,
        confirmInMain,
        reject,
        log: { warn() {} },
        platform: "linux",
        registerGlobalShortcut: (trigger) => {
            registered.push(trigger);
            return true;
        },
        unregisterAllGlobalShortcuts() {},
        pushToRenderer: () => false,
    });
}

test("registerAll: baseline changed during dialog re-confirms the new diff", async () => {
    const shellA = { type: "shell", trigger: "Ctrl+Alt+X", action: "id", enabled: true };
    const shellB = { type: "shell", trigger: "Ctrl+Alt+Y", action: "whoami", enabled: true };
    let onDisk = [shellA];
    const confirms = [];
    const registered = [];
    shortcutsCtx(
        () => onDisk,
        async (title, detail) => {
            confirms.push(detail);
            // First dialog: shortcuts.json drops shellA, so the
            // approved diff (shellB only) no longer covers shellA.
            if (confirms.length === 1) onDisk = [];
            return { allowed: true };
        },
        registered
    );
    const result = await invoke("shortcuts", "registerAll", [[shellA, shellB]]);
    assert.equal(confirms.length, 2, "changed baseline gets its own dialog");
    assert.ok(!confirms[0].includes("Ctrl+Alt+X"), confirms[0]);
    assert.ok(confirms[1].includes("Ctrl+Alt+X"), confirms[1]);
    assert.deepEqual(result.registered, ["Ctrl+Alt+X", "Ctrl+Alt+Y"]);
    resetRPCRegistry();
});

test("registerAll: baseline catching up during dialog settles without a second dialog", async () => {
    const shellA = { type: "shell", trigger: "Ctrl+Alt+X", action: "id", enabled: true };
    let onDisk = [];
    let dialogs = 0;
    const registered = [];
    shortcutsCtx(
        () => onDisk,
        async () => {
            dialogs++;
            onDisk = [shellA];
            return { allowed: true };
        },
        registered
    );
    const result = await invoke("shortcuts", "registerAll", [[shellA]]);
    assert.equal(dialogs, 1);
    assert.deepEqual(result.registered, ["Ctrl+Alt+X"]);
    resetRPCRegistry();
});

test("registerAll: baseline that keeps moving fails closed", async () => {
    const shellA = { type: "shell", trigger: "Ctrl+Alt+X", action: "id", enabled: true };
    const shellB = { type: "shell", trigger: "Ctrl+Alt+Y", action: "whoami", enabled: true };
    let onDisk = [shellA];
    let dialogs = 0;
    const registered = [];
    shortcutsCtx(
        () => onDisk,
        async () => {
            dialogs++;
            onDisk = onDisk.length ? [] : [shellA];
            return { allowed: true };
        },
        registered
    );
    await assert.rejects(invoke("shortcuts", "registerAll", [[shellA, shellB]]), /shortcuts changed while confirming/);
    assert.equal(dialogs, 3);
    assert.deepEqual(registered, [], "nothing registers on a moving baseline");
    resetRPCRegistry();
});

test("openPath verdict reason cannot fake dialog structure", () => {
    const verdict = openPathVerdict({
        name: "notes.txt",
        realName: "evil.\nAllow\npayload",
        isDirectory: false,
        platform: "linux",
    });
    assert.equal(verdict.action, "confirm");
    assert.ok(!verdict.reason.includes("\nAllow\n"), verdict.reason);
    assert.ok(verdict.reason.includes("\u240a"), verdict.reason);
    const unknown = openPathVerdict({ name: "file.\u202eexe", isDirectory: false, platform: "linux" });
    assert.ok(!unknown.reason.includes("\u202e"), unknown.reason);
});

test("write confirmation covers build-executing files, sensitive covers agent homes", () => {
    const caps = new FsCapabilities({});
    for (const name of [
        "build.rs",
        "Cargo.toml",
        "setup.py",
        "pyproject.toml",
        "meson.build",
        "PKGBUILD",
        "flake.nix",
        "Gemfile",
        "app.csproj",
        "lib.fsproj",
        "Directory.Build.props",
        "build.gradle.kts",
        "composer.json",
    ]) {
        assert.equal(caps.requiresWriteConfirmation(`/home/u/project/${name}`), true, name);
    }
    assert.equal(caps.requiresWriteConfirmation("/home/u/project/main.rs"), false);
    assert.equal(caps.requiresWriteConfirmation("/home/u/project/notes.md"), false);

    for (const p of [
        "/home/u/.codex/auth.json",
        "/home/u/.claude/settings.json",
        "/home/u/.config/opencode/auth.json",
        "/home/u/.local/share/opencode/auth.json",
        "/home/u/project/secrets.json",
        "/home/u/project/secret.yaml",
    ]) {
        assert.equal(caps.isSensitive(p), true, p);
    }
    assert.equal(caps.isSensitive("/home/u/project/secrets.md"), false);
    assert.equal(caps.isSensitive("/home/u/project/auth.json"), false);
});

test("env denylist: toolchain homes and glibc lookup paths dropped", () => {
    for (const key of [
        "GCONV_PATH",
        "GRADLE_USER_HOME",
        "JAVA_HOME",
        "RUSTUP_HOME",
        "LOCPATH",
        "NLSPATH",
        "DOTNET_ROOT",
        "GEM_HOME",
        "gconv_path",
    ]) {
        assert.equal(isDeniedSettingsEnvKey(key), true, key);
    }
    assert.equal(isDeniedSettingsEnvKey("MY_APP_HOME"), false);
    // Invalid key names are sanitized in the error surface.
    assert.throws(
        () => normalizeEnv({ "BAD\nKEY": "x" }),
        (err) => !err.message.includes("\nKEY")
    );
});

test("log bridge: newline and C1 controls cannot forge log lines", () => {
    const lines = [];
    const log = {};
    for (const type of [
        "fatal",
        "error",
        "warn",
        "info",
        "debug",
        "note",
        "success",
        "pending",
        "watch",
        "complete",
        "start",
        "time",
        "timeEnd",
    ]) {
        log[type] = (message) => lines.push(message);
    }
    resetRPCRegistry();
    registerLogBridge({ log });
    dispatchSend({ ns: "log", method: "log", args: ["info", "real\nforged\u0085line\u009b31mred\u2028sep"] });
    assert.equal(lines.length, 1);
    assert.ok(!/[\n\u0085\u009b\u2028]/.test(lines[0]), lines[0]);
    dispatchSend({ ns: "log", method: "log", args: ["info\nforged", "x"] });
    assert.ok(lines[1].includes("unknown log type: info?forged"), lines[1]);
    resetRPCRegistry();
});

test("clipboard read is capped like write; DocReader canvas is capped", () => {
    const clipboard = fs.readFileSync(new URL("../../src/bridge/clipboard.ts", import.meta.url), "utf-8");
    assert.match(clipboard, /readText[\s\S]*text\.length > 1024 \* 1024/);
    const docReader = fs.readFileSync(
        new URL("../../src/renderer/components/DocReader.svelte", import.meta.url),
        "utf-8"
    );
    assert.match(docReader, /MAX_CANVAS_DIMENSION = 8192/);
    assert.match(docReader, /MAX_CANVAS_PIXELS = 16_777_216/);
});

test("theme CSS purifier sees through CSS escapes", async () => {
    const previous = globalThis.window;
    globalThis.window = {};
    try {
        await import("../../src/renderer/context.ts");
        const purify = globalThis.window._purifyCSS;
        assert.equal(typeof purify, "function");
        for (const css of [
            '@import "https://evil.example/x.css";',
            '@\\69mport "https://evil.example/x.css";',
            '@\\000069mport "https://evil.example/x.css";',
            "a { background: u\\72l(https://evil.example/x.png); }",
            "a { background: \\75 rl(https://evil.example/x.png); }",
            "a { background: \\url(https://evil.example/x.png); }",
            "a { background: image-set('https://evil.example/x.png' 1x); }",
            "a { width: expression(alert(1)); }",
        ]) {
            const out = purify(css);
            assert.ok(!out.includes("evil.example"), `${css} -> ${out}`);
            assert.ok(!out.includes("expression"), `${css} -> ${out}`);
        }
        // Ordinary theme CSS survives untouched.
        const benign = "body { color: #abc; content: '\\201C'; }";
        assert.equal(purify(benign), benign);
    } finally {
        if (previous === undefined) delete globalThis.window;
        else globalThis.window = previous;
    }
});
