// Round-9 main/bridge/lib hardening: SVG active-content tails,
// file-bytes response headers/HEAD, sensitive browser profiles,
// env denylist tails, sysinfo fail-closed views, win32 executable
// allowlist, instance-lock focus replay, relaunch shape, and the
// Linux foreground-process leader fast path.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeIcon } from "../../src/lib/fileIcons.ts";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { isDeniedSettingsEnvKey } from "../../src/lib/settingsNormalize.ts";
import { resolveExecutable } from "../../src/lib/resolveExecutable.ts";
import { acquireInstanceLock } from "../../src/lib/instanceLock.ts";
import { classifyRelaunchShape, describeProcessShape } from "../../src/lib/relaunchShape.ts";
import { registerFileBytes, registerMediaFile, fontsBaseUrl } from "../../src/main/fileBytesServer.ts";
import { SysinfoService } from "../../src/main/sysinfo.ts";
import { foregroundProcessName } from "../../src/main/terminalServer.ts";

test("sanitizeIcon: quote-adjacent handlers and embedding elements rejected", () => {
    const icon = (svg) => sanitizeIcon({ width: 16, height: 16, svg });
    // Handler right after a quoted attribute value is valid markup
    // the whitespace/slash separator class missed.
    assert.equal(icon(`<path d="M0 0"onload="x()"/>`), null);
    assert.equal(icon(`<path d='M0 0'onclick='x()'/>`), null);
    assert.equal(icon("<path d=`M0 0`onmouseover=`x()`/>"), null);
    for (const tag of ["image", "use", "feImage", "iframe", "object", "embed", "math", "form"]) {
        assert.equal(icon(`<${tag} href="https://example.invalid/x"/>`), null, tag);
        assert.equal(icon(`<${tag.toUpperCase()} href="x"/>`), null, tag);
    }
    // Plain paint markup still passes, including a path whose data
    // merely contains the letters of a handler name.
    assert.ok(icon(`<path d="M0 0L1 1" fill="#fff"/>`));
    assert.ok(icon(`<circle cx="1" cy="1" r="1"/>`));
    // <style> stays rejected whole (document-global .stN rules
    // collide across icons; see fileIcons.ts).
    assert.equal(icon(`<style>.st0{fill:#111}</style><path class="st0" d="M0 0"/>`), null);
});

test("file bytes server: security headers, attachment, HEAD keeps single-use entry", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edex-bytes-"));
    try {
        const file = path.join(dir, "doc.bin");
        fs.writeFileSync(file, "hello-bytes");
        const stat = fs.statSync(file);
        const identity = { dev: stat.dev, ino: stat.ino, nlink: stat.nlink };
        const marker = registerFileBytes(file, stat.size, 1024, identity);

        const head = await fetch(marker.__edexBytesUrl, { method: "HEAD" });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get("x-content-type-options"), "nosniff");
        assert.equal(head.headers.get("content-security-policy"), "default-src 'none'; sandbox");
        assert.equal(head.headers.get("content-disposition"), "attachment");
        assert.equal(head.headers.get("content-length"), String(stat.size));
        assert.equal(await head.text(), "");

        // HEAD must not consume the single-use entry.
        const get = await fetch(marker.__edexBytesUrl);
        assert.equal(get.status, 200);
        assert.equal(get.headers.get("content-disposition"), "attachment");
        assert.equal(await get.text(), "hello-bytes");

        // Error routes carry the same headers; non-GET/HEAD is refused.
        const gone = await fetch(marker.__edexBytesUrl);
        assert.equal(gone.status, 410);
        assert.equal(gone.headers.get("x-content-type-options"), "nosniff");
        assert.equal(gone.headers.get("content-security-policy"), "default-src 'none'; sandbox");

        const mediaUrl = registerMediaFile(file, "video/mp4", identity);
        const mediaHead = await fetch(mediaUrl, { method: "HEAD" });
        assert.equal(mediaHead.status, 200);
        assert.equal(mediaHead.headers.get("content-length"), String(stat.size));
        assert.equal(mediaHead.headers.get("x-content-type-options"), "nosniff");
        assert.equal(await mediaHead.text(), "");
        const mediaRangeHead = await fetch(mediaUrl, { method: "HEAD", headers: { range: "bytes=0-4" } });
        assert.equal(mediaRangeHead.status, 206);
        assert.equal(mediaRangeHead.headers.get("content-length"), "5");
        assert.equal(await mediaRangeHead.text(), "");
        const post = await fetch(mediaUrl, { method: "POST" });
        assert.equal(post.status, 405);
        assert.equal(post.headers.get("x-content-type-options"), "nosniff");

        const fontsDir = path.join(dir, "fonts");
        fs.mkdirSync(fontsDir);
        fs.writeFileSync(path.join(fontsDir, "test.woff2"), "font-bytes");
        const fontUrl = `${fontsBaseUrl(fontsDir)}/test.woff2`;
        const fontHead = await fetch(fontUrl, { method: "HEAD" });
        assert.equal(fontHead.status, 200);
        assert.equal(fontHead.headers.get("content-length"), "10");
        assert.equal(fontHead.headers.get("content-security-policy"), "default-src 'none'; sandbox");
        assert.equal(await fontHead.text(), "");
        const fontGet = await fetch(fontUrl);
        assert.equal(await fontGet.text(), "font-bytes");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("sensitive paths: epiphany/qutebrowser/falkon profiles and Windows Arc", () => {
    const caps = new FsCapabilities();
    for (const target of [
        "/home/x/.config/epiphany/cookies.sqlite",
        "/home/x/.var/app/org.gnome.Epiphany/config/epiphany/cookies.sqlite",
        "/home/x/.config/qutebrowser/cookies",
        "/home/x/.qutebrowser/cookies",
        "/Users/x/Library/Application Support/qutebrowser/cookies",
        "/home/x/.config/falkon/profiles/default/Cookies",
        "/Users/x/Library/Application Support/falkon/profiles/default/Cookies",
        "C:/Users/x/AppData/Local/Arc/User Data/Default/Cookies",
        "C:/Users/x/AppData/Roaming/qutebrowser/cookies",
        "C:/Users/x/AppData/Roaming/falkon/profiles/default/Cookies",
    ]) {
        assert.equal(caps.isSensitive(target), true, target);
    }
    for (const target of ["/home/x/project/epiphany/notes.md", "/home/x/project/arc/notes.md"]) {
        assert.equal(caps.isSensitive(target), false, target);
    }
});

test("env denylist tails: ANT_OPTS/TCL_LIBRARY/R_HOME/CMAKE_GENERATOR/USER/LOGNAME", () => {
    for (const key of ["ANT_OPTS", "TCL_LIBRARY", "R_HOME", "CMAKE_GENERATOR", "USER", "LOGNAME"]) {
        assert.equal(isDeniedSettingsEnvKey(key), true, key);
        assert.equal(isDeniedSettingsEnvKey(key.toLowerCase()), true, key);
    }
    // Neighbours stay settable.
    for (const key of ["ANT_HOME_X", "CMAKE_BUILD_TYPE", "MY_USER", "USERNAME_X"]) {
        assert.equal(isDeniedSettingsEnvKey(key), false, key);
    }
});

test("sysinfo processes views fail closed on a non-array list", async () => {
    const malformed = { all: 3, list: { 0: { pid: 1, name: "x", command: "secret" } } };
    const svc = new SysinfoService(() => {}, { execute: async () => malformed });
    try {
        assert.deepEqual(await svc.call("processes"), { all: 0, list: [] });
        assert.deepEqual(await svc.call("processesTop"), { all: 0, list: [] });
        assert.deepEqual(await svc.call("processesAggTop"), { all: 0, list: [] });
        // Count keeps a numeric all, drops anything else.
        assert.deepEqual(await svc.call("processesCount"), { all: 3 });
    } finally {
        svc.dispose();
    }
    const svc2 = new SysinfoService(() => {}, {
        execute: async (type) => (type === "networkConnections" ? { nope: true } : { all: "3", list: [] }),
    });
    try {
        assert.deepEqual(await svc2.call("processesCount"), { all: 0 });
        assert.deepEqual(await svc2.call("networkConnections"), []);
    } finally {
        svc2.dispose();
    }
});

test("resolveExecutable win32: only .exe/.com shells pass", () => {
    const deps = {
        platform: "win32",
        accessSync: () => {},
        statSync: () => ({ isFile: () => true }),
    };
    for (const bad of ["myshell.vbs", "myshell.js", "myshell.wsf", "myshell.scr", "myshell.msi", "myshell.lnk"]) {
        assert.equal(resolveExecutable("myshell", { ...deps, which: () => `C:\\tools\\${bad}` }), null, bad);
    }
    assert.equal(resolveExecutable("pwsh", { ...deps, which: () => "C:\\tools\\pwsh.EXE" }), "C:\\tools\\pwsh.EXE");
    assert.equal(resolveExecutable("cmd", { ...deps, which: () => "C:\\tools\\cmd.com" }), "C:\\tools\\cmd.com");
});

test("instance lock: focus request during startup replays on registration", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edex-lock-focus-"));
    const lock = await acquireInstanceLock(dir);
    try {
        assert.ok(lock);
        // Second launch while the first is still booting (no watcher yet).
        const focusFile = path.join(dir, ".instance.focus");
        fs.writeFileSync(focusFile, String(Date.now()));
        const future = new Date(Date.now() + 5000);
        fs.utimesSync(focusFile, future, future);
        let calls = 0;
        lock.onFocusRequest(() => calls++);
        assert.equal(calls, 1, "missed focus request fires once at registration");
        // Re-registering must not replay the same request again.
        lock.onFocusRequest(() => calls++);
        assert.equal(calls, 1);
    } finally {
        lock?.release();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("relaunch shape classification and secret-free description", () => {
    const isFile = (entry) => entry.endsWith(".js");
    assert.equal(classifyRelaunchShape("/opt/app/bun", ["/opt/app/main.js"], isFile), "bun-entry");
    assert.equal(classifyRelaunchShape("C:\\app\\bun.exe", ["--nointro"], isFile), "bun-without-entry");
    assert.equal(classifyRelaunchShape("/opt/app/launcher", ["--nointro"], isFile), "launcher");
    assert.equal(classifyRelaunchShape("/opt/app/launcher.exe", [], isFile), "launcher");
    assert.equal(classifyRelaunchShape("/opt/app/launcher", ["/opt/app/main.js"], isFile), "launcher-with-entry");
    assert.equal(classifyRelaunchShape("/usr/bin/node", ["/opt/app/main.js"], isFile), "unknown");

    const described = describeProcessShape(
        "/home/secret-user/app/bun",
        ["/home/secret-user/app/main.js", "--nointro", "--token=hunter2", "plain-secret"],
        isFile
    );
    assert.match(described, /shape=bun-entry/);
    assert.match(described, /exec=bun/);
    assert.match(described, /--nointro/);
    assert.doesNotMatch(described, /secret-user|hunter2|plain-secret|main\.js/);
});

function statLine(pid, comm, pgrp, session, tpgid) {
    // Fields after ") ": state ppid pgrp session tty_nr tpgid ...
    return `${pid} (${comm}) S 1 ${pgrp} ${session} 0 ${tpgid} 0 0 0`;
}

function fakeProc(entries, reads) {
    return {
        readdir: async () => {
            reads.push("readdir");
            return Object.keys(entries);
        },
        readFile: async (file) => {
            reads.push(file);
            const pid = /^\/proc\/(\d+)\/stat$/.exec(file)?.[1];
            const line = entries[pid];
            if (line === undefined) {
                const err = new Error("gone");
                err.code = "ENOENT";
                throw err;
            }
            return line;
        },
    };
}

test("foregroundProcessName: tpgid leader fast path, full scan only as fallback", async () => {
    // Pipeline sleep|cat: the leader (sleep) is named without a
    // /proc scan. Tradeoff pinned: the old scan named the highest
    // pid member (cat); the fast path names the group leader.
    const reads = [];
    const pipeline = fakeProc(
        {
            100: statLine(100, "bash", 100, 100, 110),
            110: statLine(110, "sleep", 110, 100, 110),
            111: statLine(111, "cat", 110, 100, 110),
        },
        reads
    );
    assert.equal(await foregroundProcessName(100, pipeline), "sleep");
    assert.ok(!reads.includes("readdir"), `no full scan on leader hit: ${reads}`);

    // Leader exited, member remains: fall back to the full scan.
    const orphanReads = [];
    const orphan = fakeProc(
        {
            100: statLine(100, "bash", 100, 100, 110),
            111: statLine(111, "cat", 110, 100, 110),
        },
        orphanReads
    );
    assert.equal(await foregroundProcessName(100, orphan), "cat");
    assert.ok(orphanReads.includes("readdir"));

    // Leader pid reused by another session: not trusted, scan
    // finds the real member and ignores the impostor.
    const reused = fakeProc(
        {
            100: statLine(100, "bash", 100, 100, 110),
            110: statLine(110, "impostor", 110, 999, 110),
            111: statLine(111, "cat", 110, 100, 110),
        },
        []
    );
    assert.equal(await foregroundProcessName(100, reused), "cat");
});
