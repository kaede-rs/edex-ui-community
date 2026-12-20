// Shell/terminal regressions: quoting follows the shell main spawned, relative cd avoids CDPATH/$OLDPWD,
// win32 fallbacks avoid bash/$PWD, config reads size-capped/sanitized, icon cache bounded, boot log literal
// (createTextNode paints it, so HTML entities would show verbatim).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { quoteShellArg, relativeCdCommand, effectiveShellForQuoting } from "../../src/lib/shellQuote.ts";
import { readJsonFile, sanitizeForLog, MAX_JSON_FILE_BYTES } from "../../src/lib/jsonFile.ts";
import { pruneIconCache, ICON_CACHE_MAX } from "../../src/lib/fileIcons.ts";
import { terminalFallbackShell, terminalSpawnCwd } from "../../src/main/terminalServer.ts";
import { registerAppBridge } from "../../src/bridge/app.ts";
import { dispatchInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { tmpDir } from "./fsHelpers.mjs";

function readSource(rel) {
    return fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
}

test("effectiveShellForQuoting: fallback/symlink/wrapper decide the quoting rules", () => {
    const crafted = "x';id;#'"; // fish-quoted, this executes in bash
    // Configured fish is gone; main fell back to bash and passes
    // the resolved path, so quoting is POSIX, not fish.
    const fallback = effectiveShellForQuoting("/bin/bash", []);
    assert.equal(quoteShellArg(crafted, "linux", fallback), "'x'\\'';id;#'\\'''");
    // Symlink named fish -> bash binary quotes as bash; a link
    // under any name -> fish quotes as fish.
    assert.equal(effectiveShellForQuoting("/usr/local/bin/fish", [], "/bin/bash"), "/bin/bash");
    assert.equal(effectiveShellForQuoting("/usr/local/bin/myfish", [], "/usr/bin/fish"), "/usr/bin/fish");
    // busybox dispatches on argv[0]: the link name is the shell.
    assert.equal(effectiveShellForQuoting("/bin/sh", [], "/bin/busybox"), "/bin/sh");
    assert.equal(effectiveShellForQuoting("/bin/busybox", ["sh"]), "sh");
    // Wrappers hand the terminal to the inner shell.
    assert.equal(effectiveShellForQuoting("/usr/bin/env", ["FOO=1", "fish", "-l"]), "fish");
    assert.equal(effectiveShellForQuoting("wsl.exe", ["-d", "Ubuntu", "--", "bash"]), "bash");
    assert.equal(effectiveShellForQuoting("/usr/bin/sudo", ["-u", "root", "/bin/zsh"]), "/bin/zsh");
    // A wrapper with no recognisable inner shell stays unknown:
    // quote-bearing paths are refused, not guessed at.
    assert.throws(
        () => quoteShellArg(crafted, "linux", effectiveShellForQuoting("/usr/bin/env", ["mycmd"])),
        /unrecognised/
    );
    // shellArgs that exec an inner shell switch the rules; a
    // plain startup command that keeps the outer shell does not,
    // and one that replaces it with neither is unknown.
    assert.equal(effectiveShellForQuoting("/bin/bash", ["-c", "exec fish -l"]), "fish");
    assert.equal(effectiveShellForQuoting("cmd.exe", ["/c", "powershell"]), "powershell");
    assert.equal(effectiveShellForQuoting("powershell.exe", ["-NoExit", "-Command", "Set-Location ~"]), "powershell");
    assert.throws(
        () => quoteShellArg(crafted, "linux", effectiveShellForQuoting("/bin/bash", ["-c", "ls; exec fish"])),
        /unrecognised/
    );
    // Ordinary login/interactive args keep the configured shell.
    assert.equal(effectiveShellForQuoting("/usr/bin/fish", ["--login"]), "/usr/bin/fish");
    // fish -C is an init command, not a shell replacement.
    assert.equal(effectiveShellForQuoting("/usr/bin/fish", ["-C", "set -g x 1"]), "/usr/bin/fish");
});

test("getAppInfo carries resolvedShell; renderer quotes with it, not settings.shell", async () => {
    resetRPCRegistry();
    registerAppBridge({
        version: "0.0.0",
        bootTiming: () => {},
        paths: { userDataDir: "/tmp", themesDir: "/tmp", kblayoutsDir: "/tmp", fontsDir: "/tmp" },
        flags: { nointro: false, nocursor: false },
        actualTerminalPort: 3000,
        resolvedShell: "/bin/bash",
        getAllDisplays: () => [],
        quit: () => {},
        relaunch: () => {},
    });
    const info = await dispatchInvoke({ ns: "app", method: "getAppInfo", args: [] });
    assert.equal(info.resolvedShell, "/bin/bash");
    for (const rel of ["src/renderer/components/filesystemState.ts", "src/renderer/components/FuzzyFinder.svelte"]) {
        const source = readSource(rel);
        assert.match(source, /resolvedShell \?\? (window|w)\.settings\.shell/, rel);
        assert.doesNotMatch(source, /quoteShellArg\([^)]*,\s*(window|w)\.settings\.shell\)/, rel);
    }
    // Boot publishes it before the window exists.
    const boot = readSource("src/main/boot.ts");
    assert.ok(
        boot.indexOf("setResolvedShell(effectiveShellForQuoting") < boot.indexOf("createWindow(ctx, settings, deps)")
    );
});

test("relativeCdCommand: ./ prefix defeats CDPATH and the '-' OLDPWD operand", () => {
    assert.equal(relativeCdCommand("-", "linux", "/bin/bash"), "cd './-'");
    assert.equal(relativeCdCommand("My Dir", "linux", "/usr/bin/fish"), "cd './My Dir'");
    assert.equal(relativeCdCommand("-foo", "darwin", "/bin/zsh"), "cd './-foo'");
    assert.equal(relativeCdCommand("-foo", "win32", "cmd.exe"), 'cd ".\\-foo"');
    assert.equal(relativeCdCommand("-foo", "win32", "powershell.exe"), "cd '.\\-foo'");
    assert.equal(relativeCdCommand("-foo", "win32", "bash.exe"), "cd './-foo'");
    assert.throws(() => relativeCdCommand("a\nb", "linux", "/bin/bash"), /control characters/);
});

test("terminal spawn fallbacks: win32 never falls back to bash or a POSIX $PWD", () => {
    assert.equal(terminalFallbackShell("win32"), "powershell.exe");
    assert.equal(terminalFallbackShell("linux"), "bash");
    assert.equal(terminalFallbackShell("darwin"), "/bin/zsh"); // stock macOS shell, as defaultShell
    // Git-Bash/MSYS $PWD form is not a ConPTY cwd.
    assert.equal(terminalSpawnCwd(undefined, "win32", "/c/Users/test", "C:\\Users\\test"), "C:\\Users\\test");
    assert.equal(terminalSpawnCwd("/c/Users/test", "win32", undefined, "C:\\Users\\test"), "C:\\Users\\test");
    assert.equal(terminalSpawnCwd("D:\\Work", "win32", "/c/Users/test", "C:\\Users\\test"), "D:\\Work");
    assert.equal(terminalSpawnCwd("\\\\server\\share", "win32", undefined, "C:\\Users\\test"), "\\\\server\\share");
    // POSIX behaviour unchanged.
    assert.equal(terminalSpawnCwd(undefined, "linux", "/home/test", "/root"), "/home/test");
    assert.equal(terminalSpawnCwd("/srv", "linux", "/home/test", "/root"), "/srv");
});

test("readJsonFile: size cap rejects before parse; sanitizeForLog stays one line", () => {
    const dir = tmpDir("edex-jsonfile-");
    try {
        const ok = path.join(dir, "ok.json");
        fs.writeFileSync(ok, JSON.stringify({ shell: "fish" }));
        assert.deepEqual(readJsonFile(ok), { shell: "fish" });
        const big = path.join(dir, "big.json");
        fs.writeFileSync(big, `{"pad":"${"x".repeat(MAX_JSON_FILE_BYTES)}"}`);
        assert.throws(() => readJsonFile(big), /too large/);
        assert.throws(() => readJsonFile(ok, 4), /too large/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    const forged = sanitizeForLog("evil\n[info] forged log line\r\n" + "x".repeat(200));
    assert.ok(!forged.includes("\n") && !forged.includes("\r"), "no raw newline reaches the log");
    assert.ok(forged.length < 90, "length-bounded");
    assert.equal(sanitizeForLog("theme"), '"theme"');
    // Boot's unknown-key warning goes through the sanitizer.
    assert.match(readSource("src/main/boot.ts"), /Ignoring invalid setting \$\{sanitizeForLog\(key\)\}/);
});

test("pruneIconCache: bounded retention, current listing and fixed icons never evicted", () => {
    const icons = {};
    for (let i = 0; i < ICON_CACHE_MAX + 50; i++) icons[`icon-${i}`] = { svg: "" };
    icons.file = { svg: "" };
    const keep = new Set(["file", `icon-${ICON_CACHE_MAX + 49}`]);
    pruneIconCache(icons, keep);
    assert.equal(Object.keys(icons).length, ICON_CACHE_MAX);
    assert.ok(icons.file, "fixed icon kept");
    assert.ok(icons[`icon-${ICON_CACHE_MAX + 49}`], "current listing icon kept");
    assert.equal(icons["icon-0"], undefined, "oldest evicted first");
    // A single listing wider than the cap still renders whole:
    // keep wins over the cap.
    const wide = {};
    const wideKeep = new Set();
    for (let i = 0; i < ICON_CACHE_MAX + 10; i++) {
        wide[`w-${i}`] = { svg: "" };
        wideKeep.add(`w-${i}`);
    }
    pruneIconCache(wide, wideKeep);
    assert.equal(Object.keys(wide).length, ICON_CACHE_MAX + 10);
});

test("boot log asset is literal text, not HTML entities", () => {
    const log = readSource("src/assets/misc/boot_log.txt");
    assert.doesNotMatch(log, /&(lt|gt|quot|amp|#\d+);/);
    assert.match(log, /Waiting on <dict ID="0">/);
    // Painted as text, never parsed as HTML.
    assert.match(readSource("src/renderer/components/BootLog.svelte"), /createTextNode\(log\[i\]/);
});

test("TerminalClient starts both addon imports before awaiting either", () => {
    const source = readSource("src/renderer/components/TerminalClient.svelte");
    const ligaturesImport = source.indexOf('import("./node_modules/@xterm/addon-ligatures');
    const webglImport = source.indexOf('import("./node_modules/@xterm/addon-webgl');
    const firstAwait = source.indexOf("await ligaturesImport");
    assert.ok(ligaturesImport >= 0 && webglImport > ligaturesImport, "both imports started");
    assert.ok(firstAwait > webglImport, "no await between the import starts");
    // loadAddon order is still ligatures first, WebGL second.
    assert.ok(source.indexOf("new LigaturesAddon()") < source.indexOf("new WebglAddon()"));
});
