import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { quoteShellArg, cdShellCommand } from "../../src/lib/shellQuote.ts";
import { normalizeEnv } from "../../src/lib/settingsNormalize.ts";
import { openPathVerdict } from "../../src/lib/openPathPolicy.ts";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { parseLinuxMountRoots } from "../../src/bridge/fs.ts";
import { createCachedUpdateCheck } from "../../src/bridge/update.ts";
import { sanitizeConfirmText } from "../../src/lib/confirmText.ts";
import { waitFor } from "./waitFor.mjs";
import { readSource, tmpDir } from "./fsHelpers.mjs";

test("shellQuote branches on shell basename, crafted quote filename stays inert", () => {
    const crafted = "a';cmd;'b";
    // POSIX shells on Windows (Git Bash) must not get PowerShell
    // '' doubling, which bash reads as close-quote + command.
    assert.equal(quoteShellArg(crafted, "win32", "C:\\Program Files\\Git\\bin\\bash.exe"), "'a'\\'';cmd;'\\''b'");
    assert.equal(quoteShellArg(crafted, "linux", "/bin/zsh"), "'a'\\'';cmd;'\\''b'");
    assert.equal(quoteShellArg(crafted, "win32", "powershell.exe"), "'a'';cmd;''b'");
    assert.equal(quoteShellArg(crafted, "win32", "pwsh"), "'a'';cmd;''b'");
    // PowerShell on POSIX still gets PowerShell quoting.
    assert.equal(quoteShellArg(crafted, "linux", "/usr/bin/pwsh"), "'a'';cmd;''b'");
    assert.equal(quoteShellArg(crafted, "linux", "/usr/bin/fish"), "'a\\';cmd;\\'b'");
    assert.equal(quoteShellArg("C:\\", "win32", "fish.exe"), "'C:\\\\'");
    // cmd: single quotes and ; are literal inside double quotes.
    assert.equal(quoteShellArg(crafted, "win32", "cmd.exe"), `"${crafted}"`);
    // Unknown shell: quote-bearing paths refused, plain paths quoted.
    assert.throws(() => quoteShellArg(crafted, "win32", "nu.exe"), /unrecognised shell/);
    assert.throws(() => quoteShellArg('a"b', "linux", "/usr/bin/elvish"), /unrecognised shell/);
    assert.equal(quoteShellArg("C:\\My Dir\\f.txt", "win32", "nu.exe"), "'C:\\My Dir\\f.txt'");
    // No shell known: platform default as before.
    assert.equal(quoteShellArg(crafted, "win32"), "'a'';cmd;''b'");
    assert.equal(quoteShellArg(crafted, "linux"), "'a'\\'';cmd;'\\''b'");
});

test("cdShellCommand: UNC paths pushd in cmd, slash form in POSIX shells", () => {
    assert.equal(cdShellCommand("\\\\server\\share dir", "win32", "cmd.exe"), 'pushd "\\\\server\\share dir"');
    assert.equal(cdShellCommand("\\\\server\\share", "win32", "powershell.exe"), "cd '\\\\server\\share'");
    assert.equal(cdShellCommand("\\\\server\\share dir", "win32", "bash.exe"), "cd '//server/share dir'");
    assert.equal(cdShellCommand("D:\\My Dir", "win32", "bash.exe"), "cd 'D:\\My Dir'");
    assert.equal(cdShellCommand("D:\\My Dir", "win32", "cmd.exe"), 'cd /d "D:\\My Dir"');
});

test("parseLinuxMountRoots excludes pseudo-filesystems, keeps real mounts", () => {
    const mounts = [
        "/dev/sda1 / ext4 rw,relatime 0 0",
        "proc /proc proc rw,nosuid,nodev,noexec 0 0",
        "sysfs /sys sysfs rw,nosuid,nodev,noexec 0 0",
        "devtmpfs /dev devtmpfs rw,nosuid 0 0",
        "devpts /dev/pts devpts rw,nosuid,noexec 0 0",
        "cgroup2 /sys/fs/cgroup cgroup2 rw,nosuid,nodev,noexec 0 0",
        "tmpfs /run/user/1000 tmpfs rw,nosuid,nodev 0 0",
        "tmpfs /run/credentials/systemd tmpfs rw,nosuid,nodev 0 0",
        "/dev/sdb1 /mnt/My\\040Disk vfat rw 0 0",
        "server:/share /mnt/nfs nfs4 rw 0 0",
        // Bind mount of a pseudo tree under a real fstype.
        "/dev/sda1 /proc/1/root ext4 rw 0 0",
        "overlay /var/lib/docker overlay rw 0 0",
        "",
    ].join("\n");
    assert.deepEqual(parseLinuxMountRoots(mounts), [
        "/",
        "/run/user/1000",
        "/mnt/My Disk",
        "/mnt/nfs",
        "/var/lib/docker",
    ]);
});

test("grantMount cannot grant /proc, and /proc/<pid>/environ stays unreadable via /", () => {
    // Linux pseudo-fs semantics, injected so they hold on every
    // host: un-injected on Windows, "/proc" is just a folder on
    // the current drive and correctly listable once / is granted.
    const caps = new FsCapabilities({
        fsImpl: { realpathSync: (p) => p, statSync: () => ({ dev: 1, ino: 42 }) },
        pathImpl: path.posix,
        platform: "linux",
        mountRoots: parseLinuxMountRoots("proc /proc proc rw 0 0\n/dev/sda1 / ext4 rw 0 0\n"),
    });
    assert.equal(caps.grantMount("/proc", true), false);
    assert.equal(caps.grantMount("/", true), true);
    caps.recordListing(
        "/",
        [
            { path: "/proc", isDirectory: true },
            { path: "/proc/1/environ", isFile: true },
            { path: "/etc", isDirectory: true },
        ],
        true
    );
    assert.equal(caps.canList("/proc").ok, false);
    assert.equal(caps.canRead("/proc/1/environ"), false);
    assert.equal(caps.isSensitive("/proc/1/environ"), true);
    assert.equal(caps.isSensitive("/sys/kernel/debug"), true);
    assert.equal(caps.isSensitive("/dev/sda"), true);
    // A project folder named proc below home is not a pseudo root.
    assert.equal(caps.isSensitive("/home/x/proc/project"), false);
});

test("editor save temp is created 0600 before widening to the final mode", () => {
    // Shared with atomic config writes in lib/atomicWrite writeTempFile.
    const src = readSource("src/lib/atomicWrite.ts");
    assert.match(src, /promises\.open\(tmp, "wx", 0o600\)/);
    assert.match(src, /handle\.chmod\(options\.mode \?\? 0o666 & ~process\.umask\(\)\)/);
    assert.match(readSource("src/bridge/fs.ts"), /writeTempFile\(resolved/);
});

test("normalizeEnv denylist: toolchain injection, profile redirects, __proto__", () => {
    for (const key of [
        "JAVA_TOOL_OPTIONS",
        "_JAVA_OPTIONS",
        "DOTNET_STARTUP_HOOKS",
        "CORECLR_PROFILER",
        "coreclr_enable_profiling",
        "OPENSSL_CONF",
        "GNUPGHOME",
        "XDG_CONFIG_HOME",
        "GIT_EXEC_PATH",
        "GIT_TEMPLATE_DIR",
        "SSL_CERT_DIR",
        "REQUESTS_CA_BUNDLE",
        "SHELL",
        "SSH_AUTH_SOCK",
        "__proto__",
    ]) {
        const dropped = [];
        assert.deepEqual(
            normalizeEnv({ [key]: "x", FOO: "bar" }, (k) => dropped.push(k)),
            { FOO: "bar" },
            key
        );
        assert.deepEqual(dropped, [key], key);
    }
    // Dropped like any denylisted key, value shape notwithstanding,
    // and nothing pollutes Object.prototype on the way through.
    assert.deepEqual(
        normalizeEnv('{"__proto__":{"polluted":true},"FOO":"bar"}', () => {}),
        { FOO: "bar" }
    );
    assert.equal({}.polluted, undefined);
    assert.deepEqual(normalizeEnv({ FOO: "bar" }), { FOO: "bar" });
});

test("openPath: refused additions and Windows trailing-dot/ADS normalisation", () => {
    for (const name of [
        "evil.terminal",
        "evil.mobileconfig",
        "evil.rdp",
        "evil.appref-ms",
        "evil.sct",
        "evil.diagcab",
        "evil.search-ms",
        "evil.library-ms",
        "evil.mpkg",
        "evil.webloc",
        "evil.iso",
        "evil.vhd",
        "evil.exe.",
        "evil.exe ",
        "evil.exe. . ",
        "evil.lnk...",
        "innocent.txt:evil.exe",
        "evil.exe:hidden",
        ".terminal",
    ]) {
        assert.equal(openPathVerdict({ name, isDirectory: false, platform: "win32" }).action, "deny", name);
    }
    assert.equal(openPathVerdict({ name: "note.txt.", isDirectory: false, platform: "win32" }).action, "allow");
    assert.equal(openPathVerdict({ name: "Safari.app ", isDirectory: true }).action, "deny");
    assert.equal(openPathVerdict({ name: "Safari.app.", isDirectory: true }).action, "deny");
});

test("sensitive additions: key files and Code/Slack/Discord profiles", () => {
    const caps = new FsCapabilities({ seedRoots: ["/home/x"] });
    for (const rel of [
        "keys/server.ppk",
        "certs/id.p12",
        "certs/id.pfx",
        "android/debug.keystore",
        "android/release.jks",
        "vpn/home.ovpn",
        ".config/Code/User/settings.json",
        ".config/Slack/storage/root-state.json",
        ".config/discord/Local Storage/leveldb/000003.log",
    ]) {
        assert.equal(caps.isSensitive(path.posix.join("/home/x", rel)), true, rel);
    }
    const fakeFs = { realpathSync: (p) => p, statSync: () => ({ dev: 1, ino: 1 }) };
    const mac = new FsCapabilities({ fsImpl: fakeFs, pathImpl: path.posix, platform: "darwin" });
    for (const p of [
        "/Users/x/Library/Application Support/Code/User/settings.json",
        "/Users/x/Library/Application Support/Slack/storage/root-state.json",
        "/Users/x/Library/Application Support/discord/Local Storage/leveldb/000003.log",
    ]) {
        assert.equal(mac.isSensitive(p), true, p);
    }
    const win = new FsCapabilities({ fsImpl: fakeFs, pathImpl: path.win32, platform: "win32" });
    for (const p of [
        "C:\\Users\\x\\AppData\\Roaming\\Code\\User\\settings.json",
        "C:\\Users\\x\\AppData\\Roaming\\Slack\\storage\\root-state.json",
        "C:\\Users\\x\\AppData\\Roaming\\discord\\Local Storage\\leveldb\\000003.log",
    ]) {
        assert.equal(win.isSensitive(p), true, p);
    }
    assert.equal(caps.isSensitive("/home/x/.config/other-app/config.toml"), false);
    assert.equal(caps.isSensitive("/home/x/Documents/note.txt"), false);
});

test(
    "readShellEnv: stdout past the cap kills the shell and throws for fallback",
    { skip: process.platform === "win32" ? "win32: fake POSIX shell script" : false },
    async () => {
        const { readShellEnv, SHELL_ENV_MAX_STDOUT_BYTES } = await import("../../src/lib/shellEnv.ts");
        const dir = tmpDir("edex-shellenv-cap-");
        try {
            const pidFile = path.join(dir, "pid");
            // Basename must be a readable shell name: readShellEnv refuses unknown shells up front.
            const loudShell = path.join(dir, "bash");
            fs.writeFileSync(
                loudShell,
                `#!/bin/sh\necho $$ > ${pidFile}\nhead -c ${SHELL_ENV_MAX_STDOUT_BYTES * 2} /dev/zero | tr '\\0' 'a'\nsleep 60\n`,
                { mode: 0o755 }
            );
            await assert.rejects(readShellEnv(loudShell, 10000, "linux"), /exceeded/);
            const pid = Number(fs.readFileSync(pidFile, "utf8"));
            await waitFor(() => {
                try {
                    process.kill(pid, 0);
                    return false;
                } catch {
                    return true;
                }
            }, "loud shell was killed");
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test("update check cache: concurrent dedupe, success TTL, failure cooldown", async () => {
    let now = 0;
    let calls = 0;
    let result = { status: "latest" };
    const check = createCachedUpdateCheck(
        async () => {
            calls++;
            return result;
        },
        () => now
    );
    const [a, b] = await Promise.all([check(), check()]);
    assert.equal(a, b);
    assert.equal(calls, 1);
    now += 30 * 60 * 1000;
    await check();
    assert.equal(calls, 1, "within success TTL");
    now += 31 * 60 * 1000;
    result = { status: "failed", error: "boom" };
    await check();
    assert.equal(calls, 2, "refetch after TTL");
    now += 4 * 60 * 1000;
    await check();
    assert.equal(calls, 2, "within failure cooldown");
    now += 2 * 60 * 1000;
    await check();
    assert.equal(calls, 3, "retry after failure cooldown");
});

test("sanitizeConfirmText replaces controls and bidi/zero-width chars, value newlines become the marker", () => {
    const R = "\uFFFD";
    // The spoofing case: U+202E would visually reorder the path
    // so the user approves a different file than shown.
    assert.equal(sanitizeConfirmText("gpj\u202Eexe.jpg"), `gpj${R}exe.jpg`);
    // C0 controls (tab included), DEL and C1 controls go;
    // value newlines become ␊ alone (no real newline follows),
    // so an embedded one cannot fake a structural line.
    assert.equal(sanitizeConfirmText("a\u0000b\tc\rd\u001fe\u007ff\u009fg"), `a${R}b${R}c\u240ad${R}e${R}f${R}g`);
    assert.equal(sanitizeConfirmText("line1\nline2"), "line1\u240aline2");
    // Bidi marks/embeddings/isolates, zero-width chars, BOM.
    for (const ch of ["\u061c", "\u200b", "\u200e", "\u200f", "\u202a", "\u202e", "\u2066", "\u2069", "\ufeff"]) {
        assert.equal(sanitizeConfirmText(`x${ch}y`), `x${R}y`, `U+${ch.codePointAt(0).toString(16)}`);
    }
    // Ordinary paths/titles (incl. non-ASCII) pass through.
    assert.equal(sanitizeConfirmText("Allow writing /home/user/設定.json?"), "Allow writing /home/user/設定.json?");
    assert.equal(sanitizeConfirmText(""), "");
});

test("CI checkouts do not persist credentials", () => {
    // One composite spelling (.github/actions/checkout) for every
    // workflow job (six in ci.yml, one each in codeql/pin-check):
    // the pin + persist-credentials live there, and no job
    // hand-writes its own actions/checkout.
    const ci = readSource(".github/workflows/ci.yml");
    assert.equal(ci.match(/uses: \$\/\.github\/actions\/checkout/g)?.length, 6);
    assert.doesNotMatch(ci, /uses: actions\/checkout@/);
    for (const workflow of ["codeql-analysis.yml", "pin-check.yml"]) {
        const source = readSource(`.github/workflows/${workflow}`);
        assert.equal(source.match(/uses: \$\/\.github\/actions\/checkout/g)?.length, 1, workflow);
        assert.doesNotMatch(source, /uses: actions\/checkout@/, workflow);
    }
    const checkout = readSource(".github/actions/checkout/action.yml");
    assert.equal(checkout.match(/uses: actions\/checkout@[0-9a-f]{40} # v/g)?.length, 1);
    assert.equal(checkout.match(/persist-credentials: false/g)?.length, 1);
});
