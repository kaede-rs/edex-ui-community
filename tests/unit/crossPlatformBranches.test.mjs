import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { cdShellCommand } from "../../src/lib/shellQuote.ts";
import { createSysinfoCallSchema, safeParseSysinfoCall } from "../../src/lib/sysinfoSchema.ts";

function sysinfoArgs(type, args, platform) {
    const result = safeParseSysinfoCall(type, args, platform);
    return result.success ? result.output.args : result.issues[0].message;
}
import fs from "node:fs";
import { assertStays, waitFor } from "./waitFor.mjs";
import { tmpDir } from "./fsHelpers.mjs";
import { defaultSettings, defaultShell } from "../../src/lib/bootDefaults.ts";
import { FsCapabilities, darwinMountRoots } from "../../src/lib/fsCapabilities.ts";
import { normalizeEnv, normalizeShellArgs } from "../../src/lib/settingsNormalize.ts";
import { isAbsoluteMountPath, longestMountMatch } from "../../src/lib/diskMount.ts";
import { stripProxyEnv } from "../../src/lib/terminalEnv.ts";
import { TerminalServer, loginFlagForShell } from "../../src/main/terminalServer.ts";

test("cdShellCommand: cmd drive root is cd /d, PowerShell cds quoted", () => {
    // Bare "C:" only switches drive in cmd, landing in that
    // drive's remembered directory instead of the root.
    assert.equal(cdShellCommand("C:\\", "win32", "C:\\Windows\\System32\\cmd.exe"), 'cd /d "C:\\"');
    assert.equal(cdShellCommand("D:", "win32", "cmd"), 'cd /d "D:\\"');
    assert.equal(
        cdShellCommand("C:\\", "win32", "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
        "cd 'C:\\'"
    );
    assert.equal(cdShellCommand("E:", "win32", "pwsh.exe"), "cd 'E:\\'");
    // Unknown/other Windows shells take the quoted cd form.
    assert.equal(cdShellCommand("C:\\", "win32", "C:\\Program Files\\Git\\bin\\bash.exe"), "cd 'C:\\'");
    // cmd needs /d to cross drives for non-root paths.
    assert.equal(cdShellCommand("D:\\My Dir", "win32", "cmd.exe"), 'cd /d "D:\\My Dir"');
    assert.equal(cdShellCommand("D:\\My Dir", "win32", "powershell.exe"), "cd 'D:\\My Dir'");
    // POSIX unchanged.
    assert.equal(cdShellCommand("/home/user/My Dir", "linux", "/bin/bash"), "cd '/home/user/My Dir'");
    assert.equal(cdShellCommand("/Volumes/Data", "darwin", "/bin/zsh"), "cd '/Volumes/Data'");
});

test("networkStats iface: spaces/parens/star are win32-only, POSIX names are one token", () => {
    // Windows friendly names (si only string-compares them there).
    for (const ok of [
        "eth0",
        "Wi-Fi",
        "Wi-Fi 2",
        "Ethernet 2",
        "vEthernet (WSL)",
        "vEthernet (Default Switch)",
        "Local Area Connection* 1",
        "ローカル エリア接続",
        "イーサネット",
        "en0.1",
    ]) {
        assert.deepEqual(sysinfoArgs("networkStats", [ok], "win32"), [ok], ok);
    }
    // POSIX: si concatenates the name into ifconfig/netstat/cat
    // commands, so any space is a second operand/flag.
    for (const ok of ["eth0", "en0", "wlan0", "en0.1", "bridge100", "utun3", "br-1a2b"]) {
        assert.deepEqual(sysinfoArgs("networkStats", [ok], "darwin"), [ok], ok);
        assert.deepEqual(sysinfoArgs("networkStats", [ok], "linux"), [ok], ok);
    }
    for (const bad of [
        "en0 down",
        "en0 -a",
        "Wi-Fi 2",
        "vEthernet (WSL)",
        "Local Area Connection* 1",
        "-a",
        ".",
        "..",
    ]) {
        assert.match(sysinfoArgs("networkStats", [bad], "darwin"), /interface name/, JSON.stringify(bad));
        assert.match(sysinfoArgs("networkStats", [bad], "linux"), /interface name/, JSON.stringify(bad));
    }
    for (const platform of ["win32", "darwin", "linux"]) {
        for (const bad of [
            "eth0; rm -rf /",
            "bad iface!",
            " en0",
            "en0 ",
            "en0  en1",
            "a\tb",
            "a\nb",
            "a/b",
            "a\\b",
            "$(id)",
            "*",
            "eth0,wlan0",
            "x".repeat(65),
            "",
            "   ",
        ]) {
            assert.match(
                sysinfoArgs("networkStats", [bad], platform),
                /interface name/,
                `${platform} ${JSON.stringify(bad)}`
            );
        }
    }
});

test("defaultShell: $SHELL executable wins off Windows, else zsh on darwin / bash on linux", () => {
    const yes = () => true;
    const no = () => false;
    assert.equal(defaultShell("darwin", "/opt/homebrew/bin/fish", yes), "/opt/homebrew/bin/fish");
    assert.equal(defaultShell("linux", "/usr/bin/zsh", yes), "/usr/bin/zsh");
    assert.equal(defaultShell("darwin", "/bin/fish", no), "/bin/zsh");
    assert.equal(defaultShell("darwin", null, yes), "/bin/zsh");
    assert.equal(defaultShell("darwin", "", yes), "/bin/zsh");
    assert.equal(defaultShell("linux", null, yes), "/usr/bin/bash");
    assert.equal(defaultShell("linux", "/bin/zsh", no), "/usr/bin/bash");
    // Windows ignores $SHELL entirely.
    assert.match(defaultShell("win32", "/usr/bin/zsh", yes), /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    // defaultSettings threads the same choice through.
    assert.equal(defaultSettings("/Users/t", "darwin", null, yes).shell, "/bin/zsh");
    assert.equal(defaultSettings("/Users/t", "darwin", "/bin/fish", yes).shell, "/bin/fish");
    // The real executable check rejects relative/bare and missing paths.
    assert.match(defaultShell("linux", "zsh"), /^\/(usr\/)?bin\/bash$/);
    assert.match(defaultShell("linux", "/nonexistent/zsh"), /^\/(usr\/)?bin\/bash$/);
    assert.match(defaultShell("linux", "/bin"), /^\/(usr\/)?bin\/bash$/);
    // Non-interactive account shells are real executables but
    // exit immediately as a terminal shell: fall back instead,
    // wherever the distro puts them.
    for (const shell of [
        "/usr/sbin/nologin",
        "/sbin/nologin",
        "/usr/bin/nologin",
        "/bin/false",
        "/usr/bin/false",
        "/bin/true",
        "/usr/bin/git-shell",
    ]) {
        assert.equal(defaultShell("linux", shell, yes), "/usr/bin/bash", shell);
        assert.equal(defaultShell("darwin", shell, yes), "/bin/zsh", shell);
    }
    // A real shell with a similar name is not rejected.
    assert.equal(defaultShell("linux", "/usr/local/bin/falsesh", yes), "/usr/local/bin/falsesh");
    assert.equal(defaultShell("linux", "/home/u/bin/nologin-helper", yes), "/home/u/bin/nologin-helper");
});

test("sysinfo schema is cached per platform family, verdicts unchanged", () => {
    assert.equal(createSysinfoCallSchema("linux"), createSysinfoCallSchema("linux"));
    assert.equal(createSysinfoCallSchema("linux"), createSysinfoCallSchema("darwin"), "POSIX family shares");
    assert.equal(createSysinfoCallSchema("win32"), createSysinfoCallSchema("win32"));
    assert.notEqual(createSysinfoCallSchema("win32"), createSysinfoCallSchema("linux"));
    // Cached schemas still validate per family.
    assert.deepEqual(sysinfoArgs("networkStats", ["Wi-Fi 2"], "win32"), ["Wi-Fi 2"]);
    assert.match(sysinfoArgs("networkStats", ["Wi-Fi 2"], "linux"), /interface name/);
});

test("darwinMountRoots: root plus existing /Volumes directories only", () => {
    const dirs = new Set(["/Volumes/Data", "/Volumes/Backup Disk"]);
    const roots = darwinMountRoots(
        () => ["Data", "Backup Disk", "file.txt", "gone", ""],
        (p) => {
            if (p === "/Volumes/gone") throw new Error("ENOENT");
            return dirs.has(p);
        }
    );
    assert.deepEqual(roots, ["/", "/Volumes/Backup Disk", "/Volumes/Data"]);
    assert.deepEqual(
        darwinMountRoots(
            () => {
                throw new Error("ENOENT");
            },
            () => true
        ),
        ["/"]
    );
    // Symlinked volumes resolve to the real mount, deduplicated
    // against "/" (boot volume) and each other.
    const links = new Map([
        ["/Volumes/Macintosh HD", "/"],
        ["/Volumes/Data", "/System/Volumes/Data"],
        ["/Volumes/Data Alias", "/System/Volumes/Data"],
        ["/Volumes/Backup Disk", "/Volumes/Backup Disk"],
    ]);
    assert.deepEqual(
        darwinMountRoots(
            () => ["Macintosh HD", "Data", "Data Alias", "Backup Disk"],
            () => true,
            (p) => links.get(p)
        ),
        ["/", "/System/Volumes/Data", "/Volumes/Backup Disk"]
    );
});

test("normalizeEnv denylist covers Windows profile/system keys, any case", () => {
    for (const key of [
        "USERPROFILE",
        "APPDATA",
        "ComSpec",
        "PATHEXT",
        "SystemRoot",
        "TEMP",
        "TMP",
        "temp",
        "appdata",
        "LOCALAPPDATA",
        "LocalAppData",
        "PSModulePath",
        "WINDIR",
        "WinDir",
        "PROGRAMDATA",
        "ALLUSERSPROFILE",
    ]) {
        const dropped = [];
        assert.deepEqual(
            normalizeEnv({ [key]: "x", FOO: "bar" }, (k) => dropped.push(k)),
            { FOO: "bar" },
            key
        );
        assert.deepEqual(dropped, [key], key);
    }
    assert.deepEqual(normalizeEnv({ FOO: "bar" }), { FOO: "bar" });
});

test("normalizeShellArgs: backslash is literal on win32, an escape elsewhere", () => {
    assert.deepEqual(normalizeShellArgs("-c C:\\tools\\run.bat", "win32"), ["-c", "C:\\tools\\run.bat"]);
    assert.deepEqual(normalizeShellArgs('--config "C:\\My Dir\\cfg.toml"', "win32"), [
        "--config",
        "C:\\My Dir\\cfg.toml",
    ]);
    assert.deepEqual(normalizeShellArgs("C:\\", "win32"), ["C:\\"]);
    // POSIX behaviour unchanged.
    assert.deepEqual(normalizeShellArgs("-c echo\\ hi", "linux"), ["-c", "echo hi"]);
    assert.deepEqual(normalizeShellArgs('-c "echo hi"', "linux"), ["-c", "echo hi"]);
    assert.deepEqual(normalizeShellArgs("--login", "darwin"), ["--login"]);
});

test("loginFlagForShell: --login / -l / none per shell spelling", () => {
    // dash/sh exit 2 on --login ("Illegal option"); -l is their
    // login flag, as for ash (BusyBox usage ash [-il]) and mksh.
    for (const shell of [
        "/bin/bash",
        "/bin/zsh",
        "/usr/bin/fish",
        "ksh",
        "yash",
        "xonsh",
        "-bash",
        "bash.exe",
        // POSIX shells on win32 (Git-Bash/MSYS) take the flag too.
        "C:\\Program Files\\Git\\bin\\bash.exe",
        "C:\\msys64\\usr\\bin\\zsh.exe",
    ]) {
        assert.equal(loginFlagForShell(shell), "--login", shell);
    }
    for (const shell of ["sh", "/bin/sh", "dash", "/usr/bin/dash", "ash", "mksh", "-sh"]) {
        assert.equal(loginFlagForShell(shell), "-l", shell);
    }
    for (const shell of [
        "/bin/tcsh",
        "csh",
        "powershell.exe",
        "pwsh",
        "cmd.exe",
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        "C:\\Windows\\System32\\cmd.exe",
        "elvish",
        "nu",
        "",
        "/bin/unknownsh",
    ]) {
        assert.equal(loginFlagForShell(shell), null, shell);
    }
    // $SHELL=/bin/sh flows through defaultShell into the -l case.
    assert.equal(
        defaultShell("linux", "/bin/sh", () => true),
        "/bin/sh"
    );
    assert.equal(loginFlagForShell(defaultShell("linux", "/bin/sh", () => true)), "-l");
});

test(
    "terminalServer win32: POSIX shell gets login flag, PowerShell gets none",
    { skip: process.platform === "win32" ? "win32: fake shell is a POSIX script" : false },
    async () => {
        // Fake shells record argv: platform is simulated win32, so a
        // platform-wide login-flag gate would show up as empty argv
        // for bash.exe; PowerShell must stay flagless either way.
        for (const [name, expected] of [
            ["bash.exe", "--login"],
            ["powershell.exe", ""],
            ["cmd.exe", ""],
        ]) {
            const dir = tmpDir("edex-win32-login-");
            const argsFile = path.join(dir, "args");
            const shell = path.join(dir, name);
            // Trailing newline is the completion sentinel: the
            // redirect creates the file before printf writes, so
            // existence (or "" for flagless shells) is not proof
            // the argv landed.
            fs.writeFileSync(shell, '#!/bin/sh\nprintf \'%s\\n\' "$*" > "$EDEX_TEST_ARGS"\nexec sleep 30\n', {
                mode: 0o755,
            });
            const server = new TerminalServer({
                shell,
                params: [],
                cwd: os.tmpdir(),
                env: { ...process.env, TERM: "xterm-256color", EDEX_TEST_ARGS: argsFile },
                port: 0,
                platform: "win32",
                onPush: () => {},
            });
            try {
                await server.whenListening;
                server.handleRendererMessage(["Resize", "80", "24"]);
                await waitFor(
                    () => fs.existsSync(argsFile) && fs.readFileSync(argsFile, "utf8") === `${expected}\n`,
                    `${name} argv recorded`,
                    5000
                );
                assert.equal(fs.readFileSync(argsFile, "utf8"), `${expected}\n`, name);
            } finally {
                server.close();
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    }
);

test(
    "terminalServer: $SHELL=/bin/sh spawns as login shell and stays up",
    { skip: process.platform === "win32" ? "win32: no /bin/sh" : false },
    async () => {
        const server = new TerminalServer({
            shell: defaultShell("linux", "/bin/sh", () => true),
            params: [],
            cwd: os.tmpdir(),
            env: { ...process.env, TERM: "xterm-256color" },
            port: 0,
            platform: "linux",
            onPush: () => {},
        });
        try {
            await server.whenListening;
            server.handleRendererMessage(["Resize", "80", "24"]);
            assert.ok(server.pid > 0);
            // --login would have exited 2 immediately; -l stays up.
            await assertStays(() => server._ttyExited === false, "login shell stays up", 300);
            assert.equal(server._ttyExited, false);
        } finally {
            server.close();
        }
    }
);

test("terminalServer: Resize after spawn failure does not re-spawn or re-fire onclosed", async () => {
    // All spawn attempts fail (dead cwd + dead fallback home),
    // so the terminal exits; Resize must not retry the attempts.
    const server = new TerminalServer({
        shell: "/nonexistent/edex-shell",
        params: [],
        cwd: "/nonexistent/edex-cwd",
        home: "/nonexistent/edex-home",
        env: { ...process.env },
        port: 0,
        onPush: () => {},
    });
    try {
        await server.whenListening;
        let closedCalls = 0;
        server.onclosed = () => closedCalls++;
        server.handleRendererMessage(["Resize", "80", "24"]);
        assert.equal(closedCalls, 1);
        assert.equal(server._ttyExited, true);
        server.handleRendererMessage(["Resize", "100", "30"]);
        server.handleRendererMessage(["Resize", "120", "40"]);
        server.resize(90, 25);
        assert.equal(closedCalls, 1, "onclosed fires once, no re-spawn per Resize");
        assert.equal(server.pid, 0);
    } finally {
        server.close();
    }
});

test("FsCapabilities: darwin paths are case-insensitive, linux stay sensitive", () => {
    const fakeFs = { realpathSync: (p) => p, statSync: () => ({ dev: 1, ino: 1 }) };
    const mac = new FsCapabilities({
        fsImpl: fakeFs,
        pathImpl: path.posix,
        platform: "darwin",
        seedRoots: ["/Users/x/Data"],
        protectedFiles: ["/Users/x/Data/settings.json"],
    });
    assert.equal(mac.canList("/users/x/data/sub").grant, true);
    assert.equal(mac.isProtected("/USERS/X/DATA/SETTINGS.JSON"), true);

    const linux = new FsCapabilities({
        fsImpl: fakeFs,
        pathImpl: path.posix,
        platform: "linux",
        seedRoots: ["/home/x/Data"],
    });
    assert.equal(linux.canList("/home/x/data/sub").ok, false);
    assert.equal(linux.canList("/home/x/Data/sub").grant, true);
});

test("mount helpers: absolute filter and longest-match usage", () => {
    assert.equal(isAbsoluteMountPath("/home", "linux"), true);
    assert.equal(isAbsoluteMountPath("", "linux"), false);
    assert.equal(isAbsoluteMountPath("sda1", "linux"), false);
    assert.equal(isAbsoluteMountPath(null, "linux"), false);
    assert.equal(isAbsoluteMountPath("C:\\", "win32"), true);
    assert.equal(isAbsoluteMountPath("\\\\server\\share", "win32"), true);
    assert.equal(isAbsoluteMountPath("C:rel", "win32"), false);
    assert.equal(isAbsoluteMountPath("/home", "win32"), false);

    const blocks = [{ mount: "/" }, { mount: "/home" }, { mount: "/home/user/data" }, { mount: "" }];
    // Longest wins regardless of order ("/" first or last).
    assert.equal(longestMountMatch("/home/user/data/file", blocks, "linux").mount, "/home/user/data");
    assert.equal(longestMountMatch("/home/user/data/file", [...blocks].reverse(), "linux").mount, "/home/user/data");
    assert.equal(longestMountMatch("/home/other", blocks, "linux").mount, "/home");
    // Boundary: /home does not claim /home2.
    assert.equal(longestMountMatch("/home2/file", blocks, "linux").mount, "/");
    assert.equal(longestMountMatch("/etc", [{ mount: "" }, { mount: "relative" }], "linux"), null);
    // Windows: bare drive mount, case-insensitive.
    const winBlocks = [{ mount: "C:" }, { mount: "D:\\Data" }];
    assert.equal(longestMountMatch("c:\\Users\\t", winBlocks, "win32").mount, "C:");
    assert.equal(longestMountMatch("d:\\data\\x", winBlocks, "win32").mount, "D:\\Data");
    assert.equal(longestMountMatch("D:\\Database\\x", winBlocks, "win32"), null);
    // macOS: APFS case-insensitive by default, so mount matching
    // folds case like Windows (boundary still applies); Linux
    // stays case-sensitive.
    const macBlocks = [{ mount: "/" }, { mount: "/Volumes/Data" }];
    assert.equal(longestMountMatch("/volumes/data/file", macBlocks, "darwin").mount, "/Volumes/Data");
    assert.equal(longestMountMatch("/Volumes/Database/file", macBlocks, "darwin").mount, "/");
    assert.equal(longestMountMatch("/HOME/user/file", blocks, "linux").mount, "/");
});

test("stripProxyEnv removes both cases, leaves the rest", () => {
    const env = {
        http_proxy: "a",
        https_proxy: "b",
        all_proxy: "c",
        HTTP_PROXY: "d",
        HTTPS_PROXY: "e",
        ALL_PROXY: "f",
        no_proxy: "localhost",
        PATH: "/usr/bin",
    };
    stripProxyEnv(env);
    assert.deepEqual(env, { no_proxy: "localhost", PATH: "/usr/bin" });
});
