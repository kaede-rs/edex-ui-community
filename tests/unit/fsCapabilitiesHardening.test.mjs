import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { FsCapabilities, displayOnlyEntries } from "../../src/lib/fsCapabilities.ts";
import { safeParseSettings } from "../../src/lib/settingsSchema.ts";

function settingsError(input) {
    const result = safeParseSettings(input);
    return result.success ? null : result.issues[0].message;
}
import {
    settingsChangeConfirmation,
    settingsChangeConfirmationReason,
    shellShortcutsConfirmationDetail,
} from "../../src/lib/confirmPolicy.ts";
import { quoteShellArg } from "../../src/lib/shellQuote.ts";
import { sanitizePasteText } from "../../src/lib/pasteSanitize.ts";
import { mirrorAssetsAsync } from "../../src/lib/assetMirror.ts";
import { makeTree as makeHomeTree, tmpDir, trySymlink } from "./fsHelpers.mjs";

const makeTree = () =>
    makeHomeTree("edex-caps-hardening-", {
        outside: true,
        files: { "home/note.txt": "hello", "home/Documents/doc.txt": "doc", "outside/secret.txt": "secret" },
        links: [
            ["home/Documents", "home/docs-link", "dir"],
            ["outside", "home/escape-dir", "dir"],
            ["outside/secret.txt", "home/escape-file.txt", "file"],
        ],
    });

test("grantMount: renderer-origin grant of an uncovered mount needs confirmation", () => {
    const { base, home } = makeTree();
    const caps = new FsCapabilities({ seedRoots: [home], mountRoots: [base, "/"] });
    // "/" is a known mount but not covered by the home seed root:
    // unconfirmed grant is refused, so list/read cannot chain.
    assert.deepEqual(caps.mountGrantVerdict("/"), { known: true, needsConfirmation: true, alreadyGranted: false });
    assert.equal(caps.grantMount("/"), false);
    assert.equal(caps.canList("/etc").ok, false);
    assert.equal(caps.grantMount(base), false);
    // After main-side confirmation the same grant succeeds.
    assert.equal(caps.grantMount(base, true), true);
    assert.equal(caps.canList(path.join(base, "outside")).ok, true);
    // A mount already covered by a root needs no confirmation.
    const covered = new FsCapabilities({ seedRoots: [base], mountRoots: [base] });
    assert.equal(covered.mountGrantVerdict(base).needsConfirmation, false);
    assert.equal(covered.grantMount(base), true);
    // Unknown paths are never grantable, confirmed or not.
    assert.equal(caps.grantMount(path.join(base, "outside"), true), false);
});

test("protected config files: no bridge read/write on any platform shape, open allowed", () => {
    const { home } = makeTree();
    const settings = path.join(home, "settings.json");
    const shortcuts = path.join(home, "shortcuts.json");
    fs.writeFileSync(settings, "{}");
    fs.writeFileSync(shortcuts, "[]");
    // Link assertion below is conditional on creation succeeding.
    const settingsLink = trySymlink(settings, path.join(home, "settings-link.json"), "file");
    const caps = new FsCapabilities({ seedRoots: [home], protectedFiles: [settings, shortcuts] });
    caps.recordListing(
        home,
        [
            { path: settings, isFile: true },
            { path: shortcuts, isFile: true },
            { path: path.join(home, "settings-link.json"), isFile: true },
            { path: path.join(home, "note.txt"), isFile: true },
        ],
        true
    );
    assert.equal(caps.canRead(settings), false);
    assert.equal(caps.canRead(shortcuts), false);
    if (settingsLink) assert.equal(caps.canRead(path.join(home, "settings-link.json")), false);
    caps.recordRead(settings);
    assert.equal(caps.canWrite(settings), false);
    assert.equal(caps.canOpen(settings), true); // external editor only
    assert.equal(caps.canRead(path.join(home, "note.txt")), true);

    // mac/win-shaped paths with injected path/fs impls: the old
    // dotfile/.config write-confirmation check never fired there.
    const fakeFs = { realpathSync: (p) => p };
    for (const [pathImpl, userData] of [
        [path.posix, "/Users/x/Library/Application Support/eDEX-UI"],
        [path.win32, "C:\\Users\\x\\AppData\\Roaming\\eDEX-UI"],
    ]) {
        const cfg = pathImpl.join(userData, "settings.json");
        const shaped = new FsCapabilities({
            fsImpl: fakeFs,
            pathImpl,
            seedRoots: [userData],
            protectedFiles: [cfg],
        });
        shaped.recordListing(userData, [{ path: cfg, isFile: true }], true);
        assert.equal(shaped.canRead(cfg), false, cfg);
        shaped.recordRead(cfg);
        assert.equal(shaped.canWrite(cfg), false, cfg);
        assert.equal(shaped.canOpen(cfg), true, cfg);
    }
    // Windows case-insensitivity: differently-cased config path too.
    const winCaps = new FsCapabilities({
        fsImpl: fakeFs,
        pathImpl: path.win32,
        seedRoots: ["C:\\Users\\x\\AppData\\Roaming\\eDEX-UI"],
        protectedFiles: ["C:\\Users\\x\\AppData\\Roaming\\eDEX-UI\\settings.json"],
    });
    assert.equal(winCaps.canRead("c:\\users\\x\\appdata\\roaming\\edex-ui\\SETTINGS.JSON"), false);
});

test(
    "symlink escape denied, in-root symlink browsing intact",
    { skip: process.platform === "win32" ? "win32: symlink creation needs privilege" : false },
    () => {
        const { home, outside } = makeTree();
        const caps = new FsCapabilities({ seedRoots: [home] });
        caps.recordListing(
            home,
            [
                { path: path.join(home, "docs-link"), targetIsDirectory: true },
                { path: path.join(home, "escape-dir"), targetIsDirectory: true },
                { path: path.join(home, "escape-file.txt"), isFile: true },
                { path: path.join(home, "note.txt"), isFile: true },
            ],
            true
        );
        assert.equal(caps.canList(path.join(home, "docs-link")).ok, true);
        assert.equal(caps.canList(path.join(home, "escape-dir")).ok, false);
        assert.equal(caps.canRead(path.join(home, "escape-file.txt")), false);
        assert.equal(caps.canRead(path.join(outside, "secret.txt")), false);
        assert.equal(caps.canRead(path.join(home, "note.txt")), true);
        // Listing the in-root symlink target records its entries.
        const verdict = caps.canList(path.join(home, "docs-link"));
        caps.recordListing(
            path.join(home, "docs-link"),
            [{ path: path.join(home, "Documents", "doc.txt"), isFile: true }],
            verdict.grant
        );
        assert.equal(caps.canRead(path.join(home, "Documents", "doc.txt")), true);
    }
);

test("sensitive names denied case-insensitively, incl. new credential files/profiles", () => {
    const { home } = makeTree();
    const caps = new FsCapabilities({ seedRoots: [home] });
    const denied = [
        ".npmrc",
        ".pypirc",
        ".env",
        ".env.local",
        "cert.PEM",
        "tls.key",
        ".SSH/config",
        ".mozilla/firefox/profiles.ini",
        ".config/gh/hosts.yml",
        ".config/gcloud/credentials.db",
        ".config/google-chrome/Default/Cookies",
        ".config/chromium/Default/Cookies",
        ".cargo/credentials.toml",
    ];
    caps.recordListing(
        home,
        denied.map((rel) => ({ path: path.join(home, rel), isFile: true })),
        true
    );
    for (const rel of denied) {
        assert.equal(caps.isSensitive(path.join(home, rel)), true, rel);
        assert.equal(caps.canRead(path.join(home, rel)), false, rel);
    }
    // Normal browsing is unaffected.
    assert.equal(caps.isSensitive(path.join(home, "Documents", "doc.txt")), false);
    assert.equal(caps.isSensitive(path.join(home, ".config", "other-app", "config.toml")), false);
});

test("ancestor listing is display-only metadata; watch requires a grant", () => {
    const { base, home } = makeTree();
    const caps = new FsCapabilities({ seedRoots: [home] });
    assert.equal(caps.canList(base).grant, false);
    assert.equal(caps.canWatch(base), false);
    assert.equal(caps.canWatch(home), true);
    const stripped = displayOnlyEntries([
        { name: "etc", path: "/etc", isDirectory: true, size: 4096, mtimeMs: 123 },
        { name: "x", path: "/x", isFile: true, size: 1, mtimeMs: 2, lstatFailed: true },
    ]);
    assert.deepEqual(stripped[0], { name: "etc", kind: 1 });
    assert.equal(stripped[1].kind, 2 | 8);
    assert.equal("size" in stripped[1], false);
});

test("grantRoot refuses the filesystem root (cwd expansion guard)", () => {
    const { home } = makeTree();
    const caps = new FsCapabilities({ seedRoots: [home] });
    assert.equal(caps.grantRoot("/"), false);
    assert.equal(caps.canList("/").grant, false); // display-only ancestor
    assert.equal(caps.grantRoot(path.join(home, "Documents")), true);
});

test("shellQuote rejects control chars and quotes per shell kind", () => {
    for (const bad of ["a\tb", "a\rb", "a\nb", "a\x03b", "a\x15b", "a\x1bb", "a\x7fb"]) {
        assert.throws(() => quoteShellArg(bad, "linux"), /control characters/);
        assert.throws(() => quoteShellArg(bad, "win32"), /control characters/);
    }
    assert.equal(quoteShellArg("normal name.txt", "linux", "/bin/bash"), "'normal name.txt'");
    assert.equal(quoteShellArg("C:\\My Dir\\f.txt", "win32", "powershell.exe"), "'C:\\My Dir\\f.txt'");
    assert.equal(quoteShellArg("C:\\My Dir\\f.txt", "win32", "C:\\Windows\\System32\\cmd.exe"), '"C:\\My Dir\\f.txt"');
    assert.throws(() => quoteShellArg("C:\\%PATH%\\f.txt", "win32", "cmd.exe"), /cmd\.exe/);
    assert.throws(() => quoteShellArg('a"b', "win32", "cmd"), /cmd\.exe/);
});

test("confirmation diffs: shell/shellArgs/env keys/cwd/pingAddr, unreadable baseline prompts", () => {
    const current = { shell: "bash", shellArgs: "", env: { FOO: "1", OLD: "x" }, cwd: "/home/x", pingAddr: "1.1.1.1" };
    assert.equal(settingsChangeConfirmation(current, { ...current, theme: "blade" }), null);
    const shell = settingsChangeConfirmation(current, { ...current, shell: "/bin/zsh" });
    assert.match(shell.detail, /shell: bash -> \/bin\/zsh/);
    const env = settingsChangeConfirmation(current, { ...current, env: { FOO: "2", NEW: "y" } });
    assert.match(env.detail, /added: NEW=y/);
    assert.match(env.detail, /changed: FOO: 1 -> 2/);
    assert.match(env.detail, /removed: OLD=x/);
    const args = settingsChangeConfirmation(current, { ...current, shellArgs: "--login -i" });
    assert.match(args.detail, /shellArgs: \(none\) -> --login -i/);
    assert.match(settingsChangeConfirmation(current, { ...current, cwd: "/tmp" }).reason, /cwd/);
    assert.match(settingsChangeConfirmation(current, { ...current, pingAddr: "8.8.8.8" }).reason, /pingAddr/);
    // Unreadable current settings must not skip confirmation.
    assert.match(settingsChangeConfirmationReason(null, { shell: "zsh" }), /shell/);
    assert.match(settingsChangeConfirmationReason(null, { env: { FOO: "x" } }), /env/);
    assert.match(settingsChangeConfirmationReason(null, { shellArgs: "--login" }), /shellArgs/);
    assert.equal(settingsChangeConfirmationReason(null, { theme: "blade" }), null);
    assert.equal(settingsChangeConfirmationReason(null, { shellArgs: "", env: {} }), null);
});

test("shortcut confirmation detail shows trigger and command", () => {
    const onDisk = [{ type: "shell", trigger: "Ctrl+Alt+A", action: "neofetch", linebreak: true, enabled: true }];
    assert.equal(shellShortcutsConfirmationDetail(onDisk, onDisk), null);
    const detail = shellShortcutsConfirmationDetail(onDisk, [
        ...onDisk,
        { type: "shell", trigger: "Ctrl+Alt+X", action: "id; rm -rf ~", enabled: true },
    ]);
    assert.match(detail, /Ctrl\+Alt\+X -> id; rm -rf ~/);
});

test("env denylist: command hooks and PATH/HOME dropped with warning, geoIpLookup accepted", () => {
    for (const key of [
        "PROMPT_COMMAND",
        "GIT_SSH_COMMAND",
        "LESSOPEN",
        "MANPAGER",
        "SSH_ASKPASS",
        "PATH",
        "HOME",
        "path",
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_SYSTEM",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_KEY_0",
        "GIT_CONFIG_VALUE_0",
        "EDITOR",
        "VISUAL",
        "BROWSER",
        "GIT_PAGER",
        "SHELLOPTS",
        "BASHOPTS",
        "INPUTRC",
        "HISTFILE",
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
    ]) {
        // Dropped with a warning, not a whole-settings rejection.
        const warnings = [];
        const originalWarn = console.warn;
        console.warn = (...args) => warnings.push(args.join(" "));
        try {
            assert.equal(settingsError({ env: { [key]: "x", FOO: "bar" } }), null, key);
        } finally {
            console.warn = originalWarn;
        }
        assert.equal(warnings.length, 1, key);
        assert.match(warnings[0], /dropping it/, key);
    }
    assert.equal(settingsError({ env: { FOO: "bar" }, geoIpLookup: false, externalIpLookup: false }), null);
});

test("maxmind credential settings validate shape without echoing the key", () => {
    assert.equal(settingsError({ maxmindAccountId: "", maxmindLicenseKey: "" }), null);
    assert.equal(settingsError({ maxmindAccountId: "123456", maxmindLicenseKey: "abcdefghijklmnop" }), null);
    assert.match(settingsError({ maxmindAccountId: "abc" }) ?? "", /maxmindAccountId/);
    assert.match(settingsError({ maxmindAccountId: 123456 }) ?? "", /maxmindAccountId/);
    assert.match(settingsError({ maxmindLicenseKey: "short" }) ?? "", /maxmindLicenseKey/);
    assert.match(settingsError({ maxmindLicenseKey: "has space in it ok" }) ?? "", /maxmindLicenseKey/);
    const oversized = settingsError({ maxmindLicenseKey: "x".repeat(200) });
    assert.match(oversized ?? "", /maxmindLicenseKey/);
    assert.ok(!oversized.includes("xxxx")); // secret never echoed
});

test("paste sanitize strips bracketed-paste escapes and controls, keeps text", () => {
    assert.equal(sanitizePasteText("hello world"), "hello world");
    assert.equal(sanitizePasteText("echo hi\x1b[201~rm -rf ~\r"), "echo hirm -rf ~");
    assert.equal(sanitizePasteText("\x1b[200~line1\nline2\tindented\x1b[201~"), "line1\nline2\tindented");
    assert.equal(sanitizePasteText("a\x03b\x15c\x1b[31md"), "abc[31md");
});

test("asset mirror preserves user edits, applies bundle updates to untouched files", async () => {
    const base = tmpDir("edex-mirror12-");
    const src = path.join(base, "src");
    const dest = path.join(base, "dest");
    fs.mkdirSync(src);
    fs.mkdirSync(dest);
    fs.writeFileSync(path.join(src, "tron.json"), '{"v":1}');
    await mirrorAssetsAsync(src, dest);
    assert.equal(fs.readFileSync(path.join(dest, "tron.json"), "utf-8"), '{"v":1}');
    // User edits the same-name theme; bundle then updates.
    fs.writeFileSync(path.join(dest, "tron.json"), '{"v":1,"mine":true}');
    fs.writeFileSync(path.join(src, "tron.json"), '{"v":2}');
    await mirrorAssetsAsync(src, dest);
    assert.equal(fs.readFileSync(path.join(dest, "tron.json"), "utf-8"), '{"v":1,"mine":true}');
    // Untouched file follows the bundle.
    fs.writeFileSync(path.join(src, "blade.json"), '{"v":1}');
    await mirrorAssetsAsync(src, dest);
    fs.writeFileSync(path.join(src, "blade.json"), '{"v":2}');
    await mirrorAssetsAsync(src, dest);
    assert.equal(fs.readFileSync(path.join(dest, "blade.json"), "utf-8"), '{"v":2}');
    // Legacy dest with no manifest entry is preserved, not clobbered.
    const legacyDest = path.join(base, "legacy");
    fs.mkdirSync(legacyDest);
    fs.writeFileSync(path.join(legacyDest, "tron.json"), '{"legacy":true}');
    await mirrorAssetsAsync(src, legacyDest);
    assert.equal(fs.readFileSync(path.join(legacyDest, "tron.json"), "utf-8"), '{"legacy":true}');
});

test("recordListing direct-child fast path keeps sensitive/protected denial", () => {
    const base = tmpDir("edex-fastpath-");
    const home = path.join(base, "home");
    fs.mkdirSync(path.join(home, ".config", "gh"), { recursive: true });
    fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
    for (const name of ["ok.txt", ".env", "cert.pem", "settings.json"]) {
        fs.writeFileSync(path.join(home, name), "x");
    }
    const caps = new FsCapabilities({ seedRoots: [home], protectedFiles: [path.join(home, "settings.json")] });
    const entry = (dir, name, extra = {}) => ({
        name,
        path: path.join(dir, name),
        isFile: true,
        isSymbolicLink: false,
        ...extra,
    });
    caps.recordListing(
        home,
        [
            entry(home, "ok.txt"),
            entry(home, ".env"),
            entry(home, "cert.pem"),
            entry(home, "settings.json"),
            entry(home, ".ssh", { isFile: false, isDirectory: true }),
            entry(home, ".config", { isFile: false, isDirectory: true }),
        ],
        true
    );
    assert.equal(caps.canRead(path.join(home, "ok.txt")), true);
    assert.equal(caps.canRead(path.join(home, ".env")), false);
    assert.equal(caps.canRead(path.join(home, "cert.pem")), false);
    assert.equal(caps.canRead(path.join(home, "settings.json")), false);
    assert.equal(caps.canList(path.join(home, ".ssh")).ok, false);
    // The .config/gh pair spans dir + child name.
    const configDir = path.join(home, ".config");
    caps.recordListing(configDir, [entry(configDir, "gh", { isFile: false, isDirectory: true })], true);
    assert.equal(caps.canList(path.join(configDir, "gh")).ok, false);
    fs.rmSync(base, { recursive: true, force: true });
});
