// Credential/openPath hardening: directory/ADS refusal, sensitive credential/runtime/profile additions,
// bind-mounted pseudo-fs, env denylist + control-char values, proxy strip case, update tag v-normalisation.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { openPathVerdict } from "../../src/lib/openPathPolicy.ts";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { normalizeEnv } from "../../src/lib/settingsNormalize.ts";
import { stripProxyEnv } from "../../src/lib/terminalEnv.ts";
import { compareUpdateStatus } from "../../src/lib/updateStatus.ts";
import { sanitizeConfirmText } from "../../src/lib/confirmText.ts";

test("openPath: refused bundle types denied as directories too", () => {
    for (const name of [
        "evil.workflow",
        "evil.action",
        "evil.mpkg",
        "evil.pkg",
        "evil.scptd",
        "evil.prefpane",
        "evil.qlgenerator",
        "evil.saver",
        "evil.service",
        "evil.app",
        "Evil.WORKFLOW",
        "evil.workflow.",
        "evil.html",
    ]) {
        assert.equal(openPathVerdict({ name, isDirectory: true }).action, "deny", name);
        assert.equal(openPathVerdict({ name, isDirectory: false }).action, "deny", name);
    }
    assert.equal(openPathVerdict({ name: "photos.2024", isDirectory: true }).action, "allow");
    assert.equal(openPathVerdict({ name: "Documents", isDirectory: true }).action, "allow");
});

test("openPath: ADS refused on either side, unknown stream confirms", () => {
    for (const name of [
        "evil.exe:hidden.txt",
        "evil.exe:hidden",
        "innocent.txt:evil.exe",
        "evil.workflow:note.txt",
        "note.txt:evil.workflow",
    ]) {
        assert.equal(openPathVerdict({ name, isDirectory: false, platform: "win32" }).action, "deny", name);
    }
    assert.equal(
        openPathVerdict({ name: "evil.exe:hidden.txt", isDirectory: false, platform: "win32" }).extension,
        ".exe"
    );
    assert.equal(openPathVerdict({ name: "note.txt:hidden", isDirectory: false, platform: "win32" }).action, "allow");
    assert.equal(
        openPathVerdict({ name: "note.txt:stream.xyz123", isDirectory: false, platform: "win32" }).action,
        "confirm"
    );
    assert.equal(
        openPathVerdict({ name: "data.xyz123:note.txt", isDirectory: false, platform: "win32" }).action,
        "confirm"
    );
});

test("sensitive: credentials segment, /run/credentials, runtime gnupg/keyring", () => {
    const caps = new FsCapabilities({ seedRoots: ["/home/x"] });
    for (const p of [
        "/run/credentials/systemd-journald.service/secret",
        "/run/credentials/foo",
        "/home/x/.config/credentials/token.json",
        "/home/x/project/credentials/prod.json",
        "/run/user/1000/gnupg/S.gpg-agent",
        "/run/user/1000/keyring/control",
        "/run/user/0/gnupg/private-keys-v1.d/key",
    ]) {
        assert.equal(caps.isSensitive(p), true, p);
    }
    assert.equal(caps.isSensitive("/run/user/1000/doc.txt"), false);
    assert.equal(caps.isSensitive("/home/x/Documents/credentials-notes.txt"), false);
});

test("sensitive: Windows Local profiles and Signal/Telegram/Bitwarden per OS", () => {
    const fakeFs = { realpathSync: (p) => p, statSync: () => ({ dev: 1, ino: 1 }) };
    const win = new FsCapabilities({ fsImpl: fakeFs, pathImpl: path.win32, platform: "win32" });
    for (const p of [
        "C:\\Users\\x\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data\\Default\\Cookies",
        "C:\\Users\\x\\AppData\\Local\\Vivaldi\\User Data\\Default\\Cookies",
        "C:\\Users\\x\\AppData\\Local\\Chromium\\User Data\\Default\\Cookies",
        "C:\\Users\\x\\AppData\\Local\\1Password\\data\\vault",
        "C:\\Users\\x\\AppData\\Roaming\\Signal\\config.json",
        "C:\\Users\\x\\AppData\\Roaming\\Telegram Desktop\\tdata\\key",
        "C:\\Users\\x\\AppData\\Roaming\\Bitwarden\\data.json",
    ]) {
        assert.equal(win.isSensitive(p), true, p);
    }
    assert.equal(win.isSensitive("C:\\Users\\x\\AppData\\Local\\OtherApp\\config.toml"), false);

    const mac = new FsCapabilities({ fsImpl: fakeFs, pathImpl: path.posix, platform: "darwin" });
    for (const p of [
        "/Users/x/Library/Application Support/Signal/config.json",
        "/Users/x/Library/Application Support/Telegram Desktop/tdata/key",
        "/Users/x/Library/Application Support/Bitwarden/data.json",
    ]) {
        assert.equal(mac.isSensitive(p), true, p);
    }

    const linux = new FsCapabilities({ fsImpl: fakeFs, pathImpl: path.posix, platform: "linux" });
    for (const p of [
        "/home/x/.config/Signal/config.json",
        "/home/x/.local/share/TelegramDesktop/tdata/key",
        "/home/x/.config/Bitwarden/data.json",
    ]) {
        assert.equal(linux.isSensitive(p), true, p);
    }
    assert.equal(linux.isSensitive("/home/x/.config/other-app/config.toml"), false);
});

test("sensitive: bind-mounted pseudo-fs denied by device while walking", () => {
    // Fake fs: /proc,/sys,/dev are distinct pseudo devices; a
    // bind mount of /proc at /home/x/bind shares /proc's device.
    const devs = new Map([
        ["/", 42],
        ["/proc", 94],
        ["/sys", 85],
        ["/dev", 86],
    ]);
    const fakeFs = {
        realpathSync: (p) => p,
        statSync: (p) => {
            if (devs.has(p)) return { dev: devs.get(p), ino: 1 };
            if (p === "/home/x/bind" || p.startsWith("/home/x/bind/")) return { dev: 94, ino: 24074 };
            if (p.startsWith("/home/x")) return { dev: 42, ino: 12345 };
            throw new Error(`ENOENT ${p}`);
        },
    };
    const caps = new FsCapabilities({
        fsImpl: fakeFs,
        pathImpl: path.posix,
        platform: "linux",
        seedRoots: ["/home/x"],
    });
    assert.equal(caps.isSensitive("/home/x/bind"), true);
    assert.equal(caps.isSensitive("/home/x/bind/1/environ"), true);
    assert.equal(caps.isSensitive("/home/x/doc.txt"), false);
    caps.recordListing(
        "/home/x",
        [
            { path: "/home/x/bind", name: "bind", isDirectory: true, isSymbolicLink: false },
            { path: "/home/x/doc.txt", name: "doc.txt", isFile: true, isSymbolicLink: false },
        ],
        true
    );
    // Recorded by name, but walking into it denies like /proc.
    assert.equal(caps.canList("/home/x/bind").ok, false);
    assert.equal(caps.canRead("/home/x/bind/1/environ"), false);
    assert.equal(caps.canRead("/home/x/doc.txt"), true);
    assert.equal(caps.grantRoot("/home/x/bind"), false);
});

test("normalizeEnv: denylist additions, COR_/COMPLUS_ prefixes, control values", () => {
    for (const key of [
        "JDK_JAVA_OPTIONS",
        "GIT_EDITOR",
        "GIT_SEQUENCE_EDITOR",
        "GIT_EXTERNAL_DIFF",
        "PS1",
        "PS4",
        "GOFLAGS",
        "RUSTC_WRAPPER",
        "COR_ENABLE_PROFILING",
        "COR_PROFILER",
        "COMPLUS_InstallRoot",
        "complus_version",
        "XDG_DATA_HOME",
        "XDG_DATA_DIRS",
        "XDG_RUNTIME_DIR",
        "SUDO_ASKPASS",
        "LESSCLOSE",
        "PYTHONHOME",
        "DBUS_SESSION_BUS_ADDRESS",
        "XAUTHORITY",
        "git_editor",
    ]) {
        const dropped = [];
        assert.deepEqual(
            normalizeEnv({ [key]: "x", FOO: "bar" }, (k) => dropped.push(k)),
            { FOO: "bar" },
            key
        );
        assert.deepEqual(dropped, [key], key);
    }
    for (const value of ["a\nb", "a\rb", "a\tb", "a\u0000b", "a\u001bb", "a\u007fb"]) {
        assert.throws(() => normalizeEnv({ FOO: value }), /control characters/, JSON.stringify(value));
    }
    assert.deepEqual(normalizeEnv({ FOO: "bar baz" }), { FOO: "bar baz" });
});

test("stripProxyEnv: case-insensitive, ftp/socks included, no_proxy kept", () => {
    const env = {
        http_proxy: "a",
        Http_Proxy: "b",
        HTTPS_PROXY: "c",
        All_Proxy: "d",
        ftp_proxy: "e",
        FTP_PROXY: "f",
        socks_proxy: "g",
        SOCKS5_PROXY: "h",
        Socks_Proxy: "i",
        no_proxy: "localhost",
        NO_PROXY: "localhost",
        PATH: "/usr/bin",
    };
    stripProxyEnv(env);
    assert.deepEqual(env, { no_proxy: "localhost", NO_PROXY: "localhost", PATH: "/usr/bin" });
});

test("compareUpdateStatus: v prefix optional on either side", () => {
    assert.equal(compareUpdateStatus("2.2.8", "2.2.8"), "latest");
    assert.equal(compareUpdateStatus("2.2.8", "v2.2.8"), "latest");
    assert.equal(compareUpdateStatus("v2.2.8", "2.2.8"), "latest");
    assert.equal(compareUpdateStatus("v2.2.8", "V2.2.8"), "latest");
    assert.equal(compareUpdateStatus("2.2.8", "2.3.0"), "available");
    assert.equal(compareUpdateStatus("2.2.8", "v2.3.0"), "available");
    assert.equal(compareUpdateStatus("2.2.8", "2.2.7"), "dev");
    assert.equal(compareUpdateStatus("2.2.8-pre", "2.2.7"), "dev");
});

test("sanitizeConfirmText: newlines visualised, tag characters replaced", () => {
    assert.equal(sanitizeConfirmText("a\nb"), "a\u240a\nb");
    assert.equal(sanitizeConfirmText("a\r\nb\rc\u2028d"), "a\u240a\nb\u240a\nc\u240a\nd");
    // Tag characters (invisible payload) and bidi overrides go.
    assert.equal(sanitizeConfirmText("a\u{E0041}\u{E007F}b"), "a\uFFFD\uFFFDb");
    assert.equal(sanitizeConfirmText("a\u202eb"), "a\uFFFDb");
    assert.equal(sanitizeConfirmText("plain/path.txt"), "plain/path.txt");
});
