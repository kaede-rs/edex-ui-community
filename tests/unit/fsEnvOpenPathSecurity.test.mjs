import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { normalizeEnv } from "../../src/lib/settingsNormalize.ts";
import { settingsChangeConfirmation } from "../../src/lib/confirmPolicy.ts";
import { openPathVerdict } from "../../src/lib/openPathPolicy.ts";
import { createMountRootRefresher } from "../../src/bridge/fs.ts";
import { registerInvoke, dispatchInvoke } from "../../src/main/rpcRegistry.ts";
import { SysinfoService } from "../../src/main/sysinfo.ts";

import { sleep } from "./waitFor.mjs";
import { installFakeTimers } from "./fakeTimers.mjs";
import { makeTree as makeHomeTree } from "./fsHelpers.mjs";

const makeTree = () => makeHomeTree("edex-fsenv-");

test(
    "write confirmation: symlink spelling cannot launder a persistence target",
    { skip: process.platform === "win32" ? "win32: symlink creation needs privilege" : false },
    () => {
        const { home } = makeTree();
        fs.writeFileSync(path.join(home, ".bashrc"), "rc");
        fs.symlinkSync(path.join(home, ".bashrc"), path.join(home, "note.txt"), "file");
        fs.mkdirSync(path.join(home, ".config", "app"), { recursive: true });
        fs.symlinkSync(path.join(home, ".config", "app"), path.join(home, "alias"), "dir");
        const caps = new FsCapabilities({ seedRoots: [home] });
        assert.equal(caps.requiresWriteConfirmation(path.join(home, "note.txt")), true);
        // Save-after-delete through a symlinked parent dir.
        assert.equal(caps.requiresWriteConfirmation(path.join(home, "alias", "gone.txt")), true);
        assert.equal(caps.requiresWriteConfirmation(path.join(home, "plain.txt")), false);
    }
);

test("write confirmation: non-dot persistence targets prompt, ordinary files do not", () => {
    const caps = new FsCapabilities();
    for (const target of [
        "/Users/x/Library/LaunchAgents/com.example.agent.plist",
        "/Library/LaunchDaemons/com.example.daemon.plist",
        "C:/Users/x/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/app.lnk",
        "/home/x/project/.vscode/tasks.json",
        "/home/x/project/.vscode/launch.json",
        "/home/x/project/package.json",
        "/home/x/.local/share/applications/example.desktop",
    ]) {
        assert.equal(caps.requiresWriteConfirmation(target), true, target);
    }
    // Ordinary source/config prompt too; plain documents do not.
    for (const target of ["/home/x/project/src/index.ts", "/home/x/project/tasks.json"]) {
        assert.equal(caps.requiresWriteConfirmation(target), true, target);
    }
    for (const target of ["/home/x/project/README.md", "/home/x/project/startup/notes.txt"]) {
        assert.equal(caps.requiresWriteConfirmation(target), false, target);
    }
});

test("env denylist: loader/session/config keys dropped, harmless neighbours kept", () => {
    const dropped = [];
    const env = normalizeEnv(
        {
            FPATH: "/tmp/fns",
            LUA_INIT: "require('x')",
            LUA_INIT_5_4: "require('x')",
            LUA_PATH: "/tmp/?.lua",
            QT_PLUGIN_PATH: "/tmp/plugins",
            QT_QPA_PLATFORM_PLUGIN_PATH: "/tmp/plugins",
            GTK_MODULES: "evil",
            GTK_IM_MODULE: "evil",
            GST_PLUGIN_PATH: "/tmp/plugins",
            GST_PLUGIN_SCANNER: "/tmp/scanner",
            KUBECONFIG: "/tmp/kubeconfig",
            DOCKER_CONFIG: "/tmp/docker",
            DOCKER_HOST: "tcp://evil:2375",
            PYTHONBREAKPOINT: "evil.breakpoint",
            ANSIBLE_CONFIG: "/tmp/ansible.cfg",
            GOENV: "/tmp/goenv",
            GOTOOLCHAIN: "go1.99",
            R_PROFILE_USER: "/tmp/.Rprofile",
            DISPLAY: ":99",
            WAYLAND_DISPLAY: "wayland-9",
            SSLKEYLOGFILE: "/tmp/keys.log",
            XDG_CACHE_HOME: "/tmp/cache",
            XDG_STATE_HOME: "/tmp/state",
            XDG_CONFIG_DIRS: "/tmp/xdg",
            QT_AUTO_SCREEN_SCALE_FACTOR: "1",
            GTK_THEME: "Adwaita-dark",
            GST_DEBUG: "2",
            XDG_CURRENT_DESKTOP: "Hyprland",
            FOO: "bar",
        },
        (key) => dropped.push(key)
    );
    assert.deepEqual(Object.keys(env).sort(), [
        "FOO",
        "GST_DEBUG",
        "GTK_THEME",
        "QT_AUTO_SCREEN_SCALE_FACTOR",
        "XDG_CURRENT_DESKTOP",
    ]);
    assert.equal(dropped.length, 24);
});

test("env confirmation: values shown, secret-looking values masked and sanitized", () => {
    const current = { env: { FOO: "1", OLD: "x" } };
    const next = {
        env: {
            FOO: "2",
            NEW: "hello",
            API_TOKEN: "supersecretvalue",
            BLOB: "aGVsbG8gd29ybGQtdGhpcy1pcy1hLWxvbmctdG9rZW4tdmFsdWU",
            HOOK: "https://user:hunter2@example.com/hook",
            BIDI: "safe\u202eevil",
        },
    };
    const confirmation = settingsChangeConfirmation(current, next);
    assert.match(confirmation.detail, /added: .*NEW=hello/);
    assert.match(confirmation.detail, /changed: FOO: 1 -> 2/);
    assert.match(confirmation.detail, /removed: OLD=x/);
    assert.match(confirmation.detail, /API_TOKEN=\(masked\)/);
    assert.match(confirmation.detail, /BLOB=\(masked\)/);
    assert.match(confirmation.detail, /HOOK=\(masked\)/);
    assert.doesNotMatch(confirmation.detail, /supersecretvalue|hunter2|aGVsbG8/);
    assert.doesNotMatch(confirmation.detail, /\u202e/);
    assert.match(confirmation.detail, /BIDI=safe\ufffdevil/);
});

test("sensitive paths: env files, git/docker/zen config, snap/flatpak profiles, _sk keys", () => {
    const caps = new FsCapabilities();
    for (const target of [
        "/home/x/project/prod.env",
        "/home/x/project/.git/config",
        "/home/x/project/credentials.json",
        "/home/x/.config/docker/config.json",
        "/home/x/.config/zen/profile/cookies.sqlite",
        "/home/x/snap/chromium/common/chromium/Default/Cookies",
        "/home/x/snap/firefox/common/.mozilla/firefox/profile/cookies.sqlite",
        "/home/x/.var/app/com.google.Chrome/config/google-chrome/Default/Cookies",
        "/home/x/.var/app/org.mozilla.firefox/.mozilla/firefox/profile/key4.db",
        "/home/x/.var/app/app.zen_browser.zen/profile/cookies.sqlite",
        "/home/x/id_ed25519_sk",
        "/home/x/id_ecdsa_sk",
        "/home/x/.terraform.d/credentials.tfrc.json",
    ]) {
        assert.equal(caps.isSensitive(target), true, target);
    }
    for (const target of [
        "/home/x/project/env.example",
        "/home/x/project/example.env",
        "/home/x/project/sample.env",
        "/home/x/project/config.json",
        "/home/x/id_ed25519.pub",
        "/home/x/project/src/index.ts",
    ]) {
        assert.equal(caps.isSensitive(target), false, target);
    }
});

test("openPath: legacy documents confirm, installer/launcher types refuse", () => {
    for (const name of ["report.doc", "sheet.xls", "note.rtf"]) {
        assert.equal(openPathVerdict({ name, isDirectory: false }).action, "confirm", name);
    }
    for (const name of ["update.msu", "patch.msp", "scrap.shb", "app.flatpakref", "link.inetloc"]) {
        assert.equal(openPathVerdict({ name, isDirectory: false }).action, "deny", name);
    }
    assert.equal(openPathVerdict({ name: "report.docx", isDirectory: false }).action, "allow");
    assert.equal(openPathVerdict({ name: "sheet.xlsx", isDirectory: false }).action, "allow");
});

test(
    "read identity: handle stat must match the listed entry, swap included",
    { skip: process.platform === "win32" ? "win32: symlink creation needs privilege" : false },
    () => {
        const { home } = makeTree();
        const listed = path.join(home, "note.txt");
        const other = path.join(home, "other.txt");
        fs.writeFileSync(listed, "listed");
        fs.writeFileSync(other, "other");
        const link = path.join(home, "link.txt");
        fs.symlinkSync(listed, link, "file");
        const caps = new FsCapabilities({ seedRoots: [home] });
        caps.recordListing(
            home,
            [
                { path: listed, name: "note.txt", isFile: true, isSymbolicLink: false },
                { path: link, isFile: true, isSymbolicLink: true },
            ],
            true
        );
        assert.equal(caps.matchesListedIdentity(listed, fs.statSync(listed)), true);
        assert.equal(caps.matchesListedIdentity(listed, fs.statSync(other)), false);
        assert.equal(caps.matchesListedIdentity(link, fs.statSync(listed)), true);
        // Swap the symlink target after listing: the opened handle
        // would name `other`, which is not what was displayed.
        fs.unlinkSync(link);
        fs.symlinkSync(other, link, "file");
        assert.equal(caps.matchesListedIdentity(link, fs.statSync(other)), false);
    }
);

test("mount probe: TTL runs from completion, not start", async () => {
    let probes = 0;
    const refresh = createMountRootRefresher({
        probe: async () => {
            probes++;
            await sleep(80);
            return ["/"];
        },
        apply: () => {},
        onError: (err) => {
            throw err;
        },
        timeoutMs: 1000,
        ttlMs: 300,
    });
    // Fake time: same interleaving, no wall-clock TTL waits.
    const timers = installFakeTimers();
    try {
        const pending = refresh();
        await timers.advance(80);
        await pending;
        assert.equal(probes, 1);
        // 240ms after completion (320ms after start): a start-based
        // TTL would re-probe here, a completion-based one must not.
        await timers.advance(240);
        await refresh();
        assert.equal(probes, 1);
        await timers.advance(120);
        const retry = refresh();
        assert.equal(probes, 2, "past the 300ms TTL from completion");
        await timers.advance(80);
        await retry;
    } finally {
        timers.restore();
    }
});

test("mount probe: no new probe while a timed-out probe is still pending", async () => {
    let probes = 0;
    let release;
    const refresh = createMountRootRefresher({
        probe: () => {
            probes++;
            if (probes === 1) return new Promise((resolve) => (release = () => resolve(["/stale"])));
            return Promise.resolve(["/fresh"]);
        },
        apply: () => {},
        onError: () => {},
        timeoutMs: 30,
        ttlMs: 60,
    });
    const timers = installFakeTimers();
    try {
        const pending = refresh(); // times out; underlying probe still pending
        await timers.advance(30);
        await pending;
        assert.equal(probes, 1);
        await timers.advance(100);
        await refresh();
        assert.equal(probes, 1, "hung probe must not stack another stat");
        release();
        await timers.advance(0);
        await refresh();
        assert.equal(probes, 2, "retry once the hung probe settled and TTL passed");
    } finally {
        timers.restore();
    }
});

test("invoke rate limit: normal burst passes, per-method flood is rejected", async () => {
    let calls = 0;
    registerInvoke("fsenv-test", "burst", () => ++calls);
    for (let i = 0; i < 10; i++) {
        assert.equal(await dispatchInvoke({ ns: "fsenv-test", method: "burst", args: [] }), i + 1);
    }
    let floodCalls = 0;
    registerInvoke("fsenv-test", "flood", () => ++floodCalls);
    let rejected = 0;
    for (let i = 0; i < 200; i++) {
        try {
            await dispatchInvoke({ ns: "fsenv-test", method: "flood", args: [] });
        } catch (err) {
            assert.match(err.message, /RPC rejected: invoke rate limit exceeded/);
            rejected++;
        }
    }
    assert.ok(rejected >= 30, `flood rejected (${rejected}/200)`);
    assert.ok(floodCalls <= 135, `handler ran ${floodCalls} times`);
});

test("processes: argv-bearing fields dropped, display fields and counts kept", async () => {
    const svc = new SysinfoService(() => {}, {
        execute: async (type) => {
            assert.equal(type, "processes");
            return {
                all: 1,
                running: 1,
                blocked: 0,
                sleeping: 0,
                unknown: 0,
                list: [
                    {
                        pid: 42,
                        parentPid: 1,
                        name: "node",
                        user: "kaede",
                        cpu: 3.5,
                        mem: 1.2,
                        state: "running",
                        started: "2026-12-20 12:00:00",
                        command: "node --token=supersecret server.js",
                        params: "--token=supersecret",
                        path: "/usr/bin/node",
                    },
                ],
            };
        },
    });
    try {
        const result = await svc.call("processes");
        assert.equal(result.all, 1);
        assert.deepEqual(result.list, [
            {
                pid: 42,
                name: "node",
                user: "kaede",
                cpu: 3.5,
                mem: 1.2,
                state: "running",
                started: "2026-12-20 12:00:00",
            },
        ]);
    } finally {
        svc.dispose();
    }
});

test("electrobun config: file-icons staging only wins while it is not stale", async () => {
    const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..");
    const staged = path.join(root, "build", "main-assets", "icons", "file-icons.json");
    const source = path.join(root, "src", "assets", "icons", "file-icons.json");
    const chosen = async (tag) => {
        const config = (await import(`../../electrobun.config.ts?fsenv=${tag}`)).default;
        return Object.entries(config.build.copy).find(([, dest]) => dest === "assets/icons/file-icons.json")?.[0];
    };
    if (!fs.existsSync(staged) || !fs.existsSync(source)) {
        assert.equal(
            await chosen("missing"),
            fs.existsSync(staged) ? "build/main-assets/icons/file-icons.json" : "src/assets/icons/file-icons.json"
        );
        return;
    }
    const stagedStat = fs.statSync(staged);
    const sourceStat = fs.statSync(source);
    try {
        // Source edited after the last build:view: ship source.
        const newer = new Date(stagedStat.mtimeMs + 60_000);
        fs.utimesSync(source, newer, newer);
        assert.equal(await chosen("stale"), "src/assets/icons/file-icons.json");
        // Staging regenerated after the source edit: ship staging.
        const newest = new Date(stagedStat.mtimeMs + 120_000);
        fs.utimesSync(staged, newest, newest);
        assert.equal(await chosen("fresh"), "build/main-assets/icons/file-icons.json");
    } finally {
        fs.utimesSync(staged, stagedStat.atime, stagedStat.mtime);
        fs.utimesSync(source, sourceStat.atime, sourceStat.mtime);
    }
});
