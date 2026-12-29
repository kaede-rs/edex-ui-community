// Round-11 main/bridge/lib regressions: pending terminal wedge,
// editor-save mutex/mode, geo DB replacement, confirm/settings
// revalidation, icon sanitizer allowlist, sensitive-path tails,
// sanitized logging, bridge path bounds, shortcut logging.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { registerFsBridge } from "../../src/bridge/fs.ts";
import { registerSettingsBridge } from "../../src/bridge/settings.ts";
import { registerShortcutsBridge } from "../../src/bridge/shortcuts.ts";
import { dispatchInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { TerminalServer } from "../../src/main/terminalServer.ts";
import { ensureGeoDb, pruneExpiredGeoDb, sha256Hex, REFRESH_INTERVAL_MS } from "../../src/lib/geoDbDownload.ts";
import { ConfirmQueue } from "../../src/lib/confirmQueue.ts";
import { httpsJson } from "../../src/lib/httpsJson.ts";
import { sanitizeIcon } from "../../src/lib/fileIcons.ts";
import { normalizeEnv } from "../../src/lib/settingsNormalize.ts";
import { readShellEnv } from "../../src/lib/shellEnv.ts";
import { createGeoLookup } from "../../src/lib/geoLookup.ts";
import { fakeCtx, invoke } from "./bridgeHelpers.mjs";
import { tmpDir } from "./fsHelpers.mjs";

function fsBridge(caps, confirmInMain = async () => ({ allowed: true })) {
    resetRPCRegistry();
    registerFsBridge({
        fsCaps: caps,
        requireAbsolutePath: (value) => value,
        reject: (message) => {
            throw new Error(message);
        },
        confirmInMain,
        log: { warn: () => {} },
        win: null,
        pushToRenderer: () => false,
    });
    return (method, ...args) => dispatchInvoke({ ns: "fs", method, args });
}

test("terminalServer: upgrade aborted before open does not wedge pending", async (t) => {
    if (process.platform === "win32") return t.skip("POSIX shell fixture");
    const server = new TerminalServer({
        shell: "bash",
        params: ["--norc", "-c", "sleep 10"],
        cwd: os.tmpdir(),
        env: { ...process.env, TERM: "xterm-256color" },
        port: 0,
        onPush: () => {},
    });
    try {
        await server.whenListening;
        // Raw upgrade request, socket destroyed immediately: the
        // server may see close without open. Either way a later
        // legitimate client must not be refused as "busy" forever.
        const key = Buffer.from("0123456789abcdef").toString("base64");
        await new Promise((resolve) => {
            const socket = net.connect(server.port, "127.0.0.1", () => {
                socket.write(
                    `GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
                        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
                        `Sec-WebSocket-Protocol: edex-terminal, ${server.token}\r\n\r\n`
                );
                socket.destroy();
                resolve();
            });
            socket.on("error", resolve);
        });
        // Token rotates if the aborted client is cleaned up; read
        // it fresh per attempt. Poll briefly for the close to land.
        let connected = false;
        for (let attempt = 0; attempt < 20 && !connected; attempt++) {
            connected = await new Promise((resolve) => {
                const ws = new WebSocket(`ws://127.0.0.1:${server.port}`, ["edex-terminal", server.token]);
                const timer = setTimeout(() => {
                    ws.close();
                    resolve(false);
                }, 500);
                ws.addEventListener("open", () => {
                    clearTimeout(timer);
                    ws.close();
                    resolve(true);
                });
                ws.addEventListener("error", () => {
                    clearTimeout(timer);
                    resolve(false);
                });
            });
            if (!connected) await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.equal(connected, true, "legitimate client connects after aborted upgrade");
    } finally {
        server.close();
    }
});

test("editor save: hardlink alias spellings serialize on one mutex", async () => {
    // Runs on win32 too: NTFS hardlinks need no privilege.
    const home = tmpDir("edex-save-alias-");
    const target = path.join(home, "note.txt");
    const alias = path.join(home, "alias.txt");
    fs.writeFileSync(target, "orig");
    fs.linkSync(target, alias);
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordRead(target);
    caps.recordRead(alias);
    const call = fsBridge(caps);
    // nlink>1 confirms; both saves approve. Different spelled
    // paths, same inode: without an inode mutex key the second
    // save can observe the first's rename and spuriously reject.
    for (let i = 0; i < 5; i++) {
        const a = `A${i}-` + "a".repeat(49152);
        const b = `B${i}-` + "b".repeat(49152);
        const results = await Promise.allSettled([call("writeFile", target, a), call("writeFile", alias, b)]);
        assert.deepEqual(
            results.map((r) => (r.status === "rejected" ? r.reason.message : "ok")),
            ["ok", "ok"],
            `iteration ${i}`
        );
    }
});

test("editor save: rename preserves setuid/sticky bits on own file", async (t) => {
    if (process.platform === "win32") return t.skip("POSIX mode bits");
    const home = tmpDir("edex-save-mode-");
    const target = path.join(home, "helper");
    fs.writeFileSync(target, "#!/bin/sh\ntrue\n");
    fs.chmodSync(target, 0o4755);
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordRead(target);
    const call = fsBridge(caps);
    await call("writeFile", target, "#!/bin/sh\nexit 0\n");
    assert.equal(fs.statSync(target).mode & 0o7777, 0o4755);
});

test("editor save: save-after-delete restores recorded mode", async (t) => {
    if (process.platform === "win32") return t.skip("POSIX mode bits");
    const home = tmpDir("edex-save-recreate-mode-");
    const target = path.join(home, "note.txt");
    fs.writeFileSync(target, "orig");
    fs.chmodSync(target, 0o640);
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordRead(target);
    const call = fsBridge(caps);
    fs.unlinkSync(target);
    await call("writeFile", target, "recreated");
    assert.equal(fs.statSync(target).mode & 0o7777, 0o640);
});

function tarEntry(name, data) {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "utf8");
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
    data.copy(padded);
    return Buffer.concat([header, padded]);
}

test("geoDb: checksum-file write failure after DB replacement keeps the new DB", async () => {
    const dir = tmpDir("edex-geo-replaced-");
    const NOW = 1_800_000_000_000;
    fs.writeFileSync(path.join(dir, "GeoLite2-City.mmdb"), "old-db");
    fs.writeFileSync(
        path.join(dir, "GeoLite2-City.meta.json"),
        JSON.stringify({ downloadedAt: NOW - 40 * REFRESH_INTERVAL_MS, lastCheckedAt: NOW - 40 * REFRESH_INTERVAL_MS })
    );
    // A directory where the tarball-checksum file belongs: the
    // atomic write of that sidecar fails after the DB rename.
    fs.mkdirSync(path.join(dir, "GeoLite2-City.sha256"));
    const newDb = Buffer.from("new-db-contents".repeat(50));
    const tarball = zlib.gzipSync(Buffer.concat([tarEntry("GeoLite2-City.mmdb", newDb), Buffer.alloc(1024)]));
    const fetchImpl = async (url) =>
        url.includes("suffix=tar.gz.sha256")
            ? { ok: true, status: 200, arrayBuffer: async () => Buffer.from(`${sha256Hex(tarball)}  x\n`) }
            : { ok: true, status: 200, arrayBuffer: async () => tarball };
    const dbPath = await ensureGeoDb(dir, { accountId: "1", licenseKey: "k", fetchImpl, now: NOW });
    assert.deepEqual(fs.readFileSync(dbPath), newDb, "fresh DB is not deleted by the sidecar failure");
});

test("geoDb: future-dated meta is invalid, not fresh forever", async () => {
    const dir = tmpDir("edex-geo-future-");
    const NOW = 1_800_000_000_000;
    fs.writeFileSync(path.join(dir, "GeoLite2-City.mmdb"), "db");
    fs.writeFileSync(
        path.join(dir, "GeoLite2-City.meta.json"),
        JSON.stringify({
            downloadedAt: NOW + 365 * REFRESH_INTERVAL_MS,
            lastCheckedAt: NOW + 365 * REFRESH_INTERVAL_MS,
        })
    );
    assert.equal(await pruneExpiredGeoDb(dir, NOW), true, "future meta prunes as unknown age");
    assert.equal(fs.existsSync(path.join(dir, "GeoLite2-City.mmdb")), false);
});

test("settings save: semantic validation re-runs immediately before write", async () => {
    let validations = 0;
    let writes = 0;
    const ctx = fakeCtx({
        readJsonFile: () => ({}),
        validateSettingsSemantics: async () => {
            validations++;
            if (validations > 1) throw new Error("settings.cwd is not an existing directory: /gone");
        },
        writeFileAtomicSync: () => writes++,
    });
    registerSettingsBridge(ctx);
    await assert.rejects(invoke("settings", "saveSettings", [{ cwd: "/gone" }]), /not an existing directory/);
    assert.equal(writes, 0);
    assert.ok(validations >= 2);
});

test("confirmQueue: rate counted at dialog start, not enqueue", async () => {
    let now = 1000;
    const resolvers = [];
    const queue = new ConfirmQueue(() => new Promise((resolve) => resolvers.push(resolve)), {
        now: () => now,
        maxPerWindow: 1,
        rateWindowMs: 60000,
        maxPending: 4,
    });
    const first = queue.confirmDetailed("T", "a");
    const second = queue.confirmDetailed("T", "b");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(resolvers.length, 1, "first dialog showing");
    // The second request was enqueued inside the window but only
    // shows after it slides: it must not be rate-limited by its
    // enqueue time.
    now += 60001;
    resolvers[0](true);
    assert.deepEqual(await first, { allowed: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(resolvers.length, 2, "second dialog shows after window slid");
    resolvers[1](true);
    assert.deepEqual(await second, { allowed: true });
});

test("httpsJson: non-200 destroys the request instead of draining", async () => {
    let destroyed = false;
    let resumed = false;
    const { EventEmitter } = await import("node:events");
    const get = (options, onResponse) => {
        const req = new EventEmitter();
        req.destroy = () => {
            destroyed = true;
        };
        const res = new EventEmitter();
        res.statusCode = 500;
        res.resume = () => {
            resumed = true;
        };
        queueMicrotask(() => onResponse(res));
        return req;
    };
    await assert.rejects(
        httpsJson({ host: "example.com", path: "/", timeoutMs: 1000, maxBytes: 1024, label: "test", get }),
        /HTTP 500/
    );
    assert.equal(destroyed, true);
    assert.equal(resumed, false);
});

test("fileIcons sanitizer: HTML breakout and active attrs rejected, bundled set intact", () => {
    const icon = (svg) => sanitizeIcon({ width: 16, height: 16, svg });
    assert.ok(icon('<path d="M0 0h16v16H0z"/>'));
    assert.ok(icon('<!-- license --><path style="fill-rule:evenodd;clip-rule:evenodd;" d="M0 0z"/>'));
    for (const svg of [
        "</svg><img src=x onerror=alert(1)>",
        '</svg><div onclick="x()">hi</div>',
        '<path d="M0 0z" href="javascript:alert(1)"/>',
        '<path d="M0 0z" xlink:href="#x"/>',
        '<path d="M0 0z" style="fill:url(javascript:alert(1))"/>',
        '<path d="M0 0z" style="position:fixed;inset:0"/>',
        "<details open ontoggle=alert(1)>x</details>",
        "<input autofocus onfocus=alert(1)>",
        '<button formaction="javascript:alert(1)">x</button>',
        '<map><area href="javascript:alert(1)"></map>',
        '<meta http-equiv="refresh" content="0;javascript:alert(1)">',
        "<form><math><mtext><script>alert(1)</script>",
        "<video><source onerror=alert(1)></video>",
        '<link rel=stylesheet href="https://evil.example/x.css">',
        '<base href="https://evil.example/">',
        '<title>x</title><path d="M0 0z"/>',
        '<plaintext><path d="M0 0z"/>',
        '<path d="M0 0z" class="app-overlay"/>',
        '<path d="M0 0z" fill="url(https://evil.example/x)"/>',
        `<path d="${"M0 0".repeat(40000)}"/>`,
    ]) {
        assert.equal(icon(svg), null, svg.slice(0, 60));
    }
    const raw = fs.readFileSync(new URL("../../src/assets/icons/file-icons.json", import.meta.url), "utf8");
    const icons = JSON.parse(raw);
    const rejected = Object.entries(icons)
        .filter(([, value]) => sanitizeIcon(value) === null)
        .map(([name]) => name);
    assert.equal(Object.keys(icons).length, 1664);
    assert.equal(
        rejected.length,
        86,
        `only pre-existing fallbacks (56 styled + 30 null-dimension), got ${rejected.length}: ${rejected.slice(0, 8)}`
    );
});

test("fsSensitivePaths: credential file tails and CLI auth homes denied", () => {
    const caps = new FsCapabilities({ seedRoots: ["/home/u"] });
    for (const p of [
        "/home/u/.curlrc",
        "/home/u/.wgetrc",
        "/home/u/.authinfo",
        "/home/u/.authinfo.gpg",
        "/home/u/.sentryclirc",
        "/home/u/.config/helm/registry/config.json",
        "/home/u/.config/pypoetry/auth.toml",
        "/home/u/.local/share/com.vercel.cli/auth.json",
        "/home/u/.config/tea/config.yml",
        "/home/u/.config/hub",
        "/home/u/.config/yandex-browser/Default/Cookies",
        "/home/u/.config/iridium/Default/Cookies",
        "/home/u/.config/ungoogled-chromium/Default/Cookies",
    ]) {
        assert.equal(caps.isSensitive(p), true, p);
    }
    // bunfig.toml stays readable: ordinary project config, write
    // already confirms (WRITE_CONFIRM_FILES).
    assert.equal(caps.isSensitive("/home/u/project/bunfig.toml"), false);
});

test("logging: env key length capped, defaults sanitize forged lines", async () => {
    assert.throws(() => normalizeEnv({ ["LD_" + "A".repeat(5000)]: "x" }), /not a valid environment variable name/);
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
        await readShellEnv("evil\n[info] forged", 100, "linux");
        const lookup = createGeoLookup(async () => {
            throw new Error("boom\n[info] forged");
        });
        await lookup.lookup("1.2.3.4");
    } finally {
        console.warn = originalWarn;
    }
    assert.ok(warnings.length >= 2);
    for (const line of warnings) assert.ok(!line.includes("\n"), `one line: ${JSON.stringify(line)}`);
    // No direct console output left in the listed modules.
    for (const file of [
        "src/lib/settingsNormalize.ts",
        "src/lib/shellEnv.ts",
        "src/lib/geoLookup.ts",
        "src/main/terminalServer.ts",
        "src/main/rpcRegistry.ts",
    ]) {
        const source = fs.readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
        assert.ok(!/\bconsole\./.test(source), `${file} must log via the sanitized logger`);
    }
});

test("shortcuts registerAll logs counts plus the failed trigger names", async () => {
    const infos = [];
    const warns = [];
    const ctx = fakeCtx({
        readJsonFile: () => [],
        log: { info: (message) => infos.push(message), warn: (message) => warns.push(message) },
        registerGlobalShortcut: (accel) => accel !== "Ctrl+Alt+B",
    });
    registerShortcutsBridge(ctx);
    const result = await invoke("shortcuts", "registerAll", [
        [
            { type: "app", trigger: "Ctrl+Alt+A", action: "COPY", enabled: true },
            { type: "app", trigger: "Ctrl+Alt+B", action: "COPY", enabled: true },
        ],
    ]);
    assert.equal(result.registered.length, 1);
    assert.equal(result.failed.length, 1);
    assert.deepEqual(infos, ["Global shortcuts registered: 1 (failed: 1)"]);
    // A platform-only refusal must be diagnosable from the main
    // log alone (the renderer console line never reaches it).
    assert.deepEqual(warns, ["Global shortcut registration failed: Ctrl+Alt+B"]);
});

test("bridge path bounds: requireAbsolutePath/requireName reject NUL and overlong", async () => {
    // boot.ts needs the Electrobun mock; pin the guard shape in
    // source like other boot-only invariants.
    const source = fs.readFileSync(new URL("../../src/main/boot.ts", import.meta.url), "utf8");
    assert.match(source, /requireAbsolutePath:[\s\S]{0,400}includes\("\\0"\)/);
    assert.match(source, /requireAbsolutePath:[\s\S]{0,400}length > 32768/);
    assert.match(source, /requireName:[\s\S]{0,300}length > 255/);
});
