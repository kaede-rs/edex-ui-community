import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { quoteShellArg } from "../../src/lib/shellQuote.ts";
import { generateTerminalToken, isAuthorizedTerminalClient, isLoopbackAddress } from "../../src/lib/terminalAuth.ts";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { assertPayload } from "../../src/lib/ipcGuard.ts";
import { safeParseSysinfoCall } from "../../src/lib/sysinfoSchema.ts";
import { normalizeEnv, normalizeShellArgs } from "../../src/lib/settingsNormalize.ts";
import { safeParseSettings } from "../../src/lib/settingsSchema.ts";
import { makeTree as makeHomeTree } from "./fsHelpers.mjs";

function sysinfoArgs(type, args) {
    const result = safeParseSysinfoCall(type, args);
    return result.success ? result.output.args : result.issues[0].message;
}
function settingsError(input) {
    const result = safeParseSettings(input);
    return result.success ? null : result.issues[0].message;
}

test("terminal token is high-entropy hex and unique", () => {
    const a = generateTerminalToken();
    const b = generateTerminalToken();
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.notEqual(a, b);
});

test("terminal client without/with wrong token is rejected, with token accepted", () => {
    const token = generateTerminalToken();
    assert.equal(isAuthorizedTerminalClient({ remoteAddress: "127.0.0.1", protocols: "edex-terminal" }, token), false);
    assert.equal(
        isAuthorizedTerminalClient(
            { remoteAddress: "127.0.0.1", protocols: `edex-terminal, ${"0".repeat(64)}` },
            token
        ),
        false
    );
    assert.equal(
        isAuthorizedTerminalClient({ remoteAddress: "127.0.0.1", protocols: `edex-terminal, ${token}` }, token),
        true
    );
    assert.equal(
        isAuthorizedTerminalClient({ remoteAddress: "::1", protocols: `edex-terminal, ${token}` }, token),
        true
    );
});

test("terminal client from a non-loopback address is rejected even with the token", () => {
    const token = generateTerminalToken();
    assert.equal(
        isAuthorizedTerminalClient({ remoteAddress: "192.168.1.10", protocols: `edex-terminal, ${token}` }, token),
        false
    );
    assert.equal(
        isAuthorizedTerminalClient({ remoteAddress: "203.0.113.7", protocols: `edex-terminal, ${token}` }, token),
        false
    );
    assert.equal(isLoopbackAddress("127.0.0.53"), true);
    assert.equal(isLoopbackAddress("10.0.0.1"), false);
});

test("shell quoting neutralizes command substitution and quotes (POSIX)", () => {
    assert.equal(quoteShellArg("$(touch /tmp/pwned)", "linux"), "'$(touch /tmp/pwned)'");
    assert.equal(quoteShellArg("a'; rm -rf ~; echo '", "linux"), "'a'\\''; rm -rf ~; echo '\\'''");
    assert.equal(quoteShellArg('dir "quoted" name', "linux"), "'dir \"quoted\" name'");
    assert.equal(quoteShellArg("back`tick`", "linux"), "'back`tick`'");
});

test("shell quoting doubles single quotes for PowerShell", () => {
    assert.equal(quoteShellArg("a'; Remove-Item x; '", "win32"), "'a''; Remove-Item x; '''");
    assert.equal(quoteShellArg("$(evil)", "win32"), "'$(evil)'");
});

const makeTree = () =>
    makeHomeTree("edex-caps-", {
        outside: true,
        files: { "home/note.txt": "hello", "home/sub/inner.txt": "inner", "outside/secret.txt": "secret" },
        links: [
            ["outside/secret.txt", "home/link.txt", "file"],
            ["outside", "home/linkdir", "dir"],
        ],
    });

test("fs capabilities: listing a seed root grants its entries for read", () => {
    const { home } = makeTree();
    const caps = new FsCapabilities({ seedRoots: [home] });
    assert.equal(caps.canList(home).ok, true);
    caps.recordListing(
        home,
        [
            { path: path.join(home, "note.txt"), isFile: true },
            { path: path.join(home, "sub"), isDirectory: true },
        ],
        true
    );
    assert.equal(caps.canRead(path.join(home, "note.txt")), true);
    assert.equal(caps.canList(path.join(home, "sub")).ok, true);
});

test("fs capabilities: arbitrary paths outside granted roots are denied", () => {
    const { home, outside } = makeTree();
    const caps = new FsCapabilities({ seedRoots: [home] });
    assert.equal(caps.canList(outside).ok, false);
    assert.equal(caps.canRead(path.join(outside, "secret.txt")), false);
    assert.equal(caps.canRead("/etc/passwd"), false);
    assert.equal(caps.canWrite(path.join(home, "note.txt")), false);
});

test(
    "fs capabilities: symlink escape is denied, in-root symlink reads exact target",
    { skip: process.platform === "win32" ? "win32: symlink creation needs privilege" : false },
    () => {
        const { home, outside } = makeTree();
        const caps = new FsCapabilities({ seedRoots: [home] });
        caps.recordListing(home, [{ path: path.join(home, "link.txt"), isFile: true }], true);
        // link.txt resolves outside every granted root, so
        // listing it grants nothing (escape via terminal cd / confirmed
        // mount grant instead).
        assert.equal(caps.canRead(path.join(home, "link.txt")), false);
        assert.equal(caps.canRead(path.join(outside, "secret.txt")), false);
        // A symlink to a file inside the root reads only the exact
        // displayed target; swapping it after listing is denied.
        fs.symlinkSync(path.join(home, "note.txt"), path.join(home, "inner-link.txt"), "file");
        caps.recordListing(home, [{ path: path.join(home, "inner-link.txt"), isFile: true }], true);
        assert.equal(caps.canRead(path.join(home, "inner-link.txt")), true);
        fs.unlinkSync(path.join(home, "inner-link.txt"));
        fs.symlinkSync(path.join(home, "sub", "inner.txt"), path.join(home, "inner-link.txt"), "file");
        assert.equal(caps.canRead(path.join(home, "inner-link.txt")), false);
    }
);

test("fs capabilities: write only to a file previously read as text", () => {
    const { home } = makeTree();
    const caps = new FsCapabilities({ seedRoots: [home] });
    const note = path.join(home, "note.txt");
    caps.recordListing(home, [{ path: note, isFile: true }], true);
    assert.equal(caps.canWrite(note), false);
    caps.recordRead(note);
    assert.equal(caps.canWrite(note), true);
    assert.equal(caps.canWrite(path.join(home, "sub", "inner.txt")), false);
    assert.equal(caps.canWrite(path.join(home, "..", "outside", "secret.txt")), false);
});

test("fs capabilities: ancestors may be listed but are not granted as roots", () => {
    const { base, home, outside } = makeTree();
    const caps = new FsCapabilities({ seedRoots: [home] });
    const verdict = caps.canList(base);
    assert.equal(verdict.ok, true);
    assert.equal(verdict.grant, false);
    caps.recordListing(base, [{ path: outside, isDirectory: true }], verdict.grant);
    // The sibling dir was displayed in the ancestor listing, so opening
    // it is a user-visible navigation; its contents were not displayed
    // before that listing, so direct reads stay denied until listed.
    assert.equal(caps.canRead(path.join(outside, "secret.txt")), false);
});

test("ipc payload caps reject oversized strings, arrays and nesting", () => {
    assert.throws(() => assertPayload(["x".repeat(11 * 1024 * 1024)]), /too large/);
    // Array cap is 20000 so a full listDir listing's names can go
    // back to matchIcons in one call (see ipcGuard).
    assertPayload([new Array(20000).fill(0)]);
    assert.throws(() => assertPayload([new Array(20001).fill(0)]), /array too large/);
    const deep = {};
    let cursor = deep;
    for (let i = 0; i < 12; i++) {
        cursor.next = {};
        cursor = cursor.next;
    }
    assert.throws(() => assertPayload([deep]), /too deeply nested/);
    assertPayload(["ok", 42, { nested: [1, 2, 3] }]);
});

test("sysinfo allowlist accepts UI methods and rejects inherited/unknown names", () => {
    assert.deepEqual(sysinfoArgs("cpu", []), []);
    assert.deepEqual(sysinfoArgs("networkStats", ["eth0"]), ["eth0"]);
    assert.deepEqual(sysinfoArgs("networkStats", []), []);
    assert.match(sysinfoArgs("constructor", []), /not allowed/);
    assert.match(sysinfoArgs("__proto__", []), /not allowed/);
    assert.match(sysinfoArgs("getStaticData", []), /not allowed/);
    assert.match(sysinfoArgs("cpu", ["x"]), /takes no arguments/);
    assert.match(sysinfoArgs("networkStats", ["eth0; rm -rf /"]), /interface name/);
});

test("normalizeShellArgs handles string, quoted and array forms", () => {
    assert.deepEqual(normalizeShellArgs(""), []);
    assert.deepEqual(normalizeShellArgs("--login"), ["--login"]);
    assert.deepEqual(normalizeShellArgs('-c "echo hi"'), ["-c", "echo hi"]);
    assert.deepEqual(normalizeShellArgs(["--login", "-i"]), ["--login", "-i"]);
    assert.throws(() => normalizeShellArgs('"unterminated'), /unterminated quote/);
    assert.throws(() => normalizeShellArgs(42), /must be a string or an array/);
});

test("normalizeEnv handles object, JSON string and empty forms; rejects bad keys", () => {
    assert.deepEqual(normalizeEnv(undefined), {});
    assert.deepEqual(normalizeEnv(""), {});
    assert.deepEqual(normalizeEnv({ FOO: "bar" }), { FOO: "bar" });
    assert.deepEqual(normalizeEnv('{"FOO":"bar"}'), { FOO: "bar" });
    assert.throws(() => normalizeEnv("[object Object]"), /JSON object/);
    assert.throws(() => normalizeEnv({ "BAD-KEY": "x" }), /not a valid environment variable name/);
    assert.throws(() => normalizeEnv({ "1FOO": "x" }), /not a valid environment variable name/);
});

test("normalizeEnv drops denylisted keys with a warning, keeps the rest (settings migration)", () => {
    // An existing settings file carrying a now-denylisted key
    // (PATH/HOME were settable in older builds) must not lose
    // its whole env: only the denied keys go, each warned.
    const dropped = [];
    const collect = (key) => dropped.push(key);
    assert.deepEqual(normalizeEnv({ PATH: "/evil", FOO: "bar", home: "/evil", BAR: "baz" }, collect), {
        FOO: "bar",
        BAR: "baz",
    });
    assert.deepEqual(dropped, ["PATH", "home"]);
    // JSON-string form (the settings editor shape) behaves the same.
    dropped.length = 0;
    assert.deepEqual(normalizeEnv('{"LD_PRELOAD":"/evil.so","FOO":"bar"}', collect), { FOO: "bar" });
    assert.deepEqual(dropped, ["LD_PRELOAD"]);
    // Non-denylist violations still reject the whole env.
    assert.throws(() => normalizeEnv({ PATH: "/evil", "BAD-KEY": "x" }, collect), /not a valid/);
    assert.throws(() => normalizeEnv({ PATH: "/evil", FOO: 42 }, collect), /must be a string/);
});

test("settings schema enforces semantic ranges", () => {
    assert.match(settingsError({ termFontSize: 200 }) ?? "", /termFontSize must be a number 6-72/);
    assert.match(settingsError({ clockHours: 13 }) ?? "", /clockHours must be 12 or 24/);
    assert.match(settingsError({ monitor: -1 }) ?? "", /monitor must be an integer 0-15/);
    assert.match(settingsError({ theme: "../etc/passwd" }) ?? "", /theme must match/);
    assert.match(settingsError({ pingAddr: "1.1.1.1; rm" }) ?? "", /pingAddr must be/);
    assert.equal(
        settingsError({ termFontSize: 15, clockHours: 12, monitor: 0, theme: "tron", pingAddr: "one.one.one.one" }),
        null
    );
});
