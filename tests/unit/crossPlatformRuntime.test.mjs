// Cross-platform runtime behaviour: win32 terminal kill/probes, editor rename-over,
// Cpuinfo placeholder, credential-store sensitivity, capability alias revocation, APFS
// mount offering, CEF prune scoping, login-shell env reading.
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerFsBridge } from "../../src/bridge/fs.ts";
import { dispatchInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { ensureComponents } from "./componentMount.mjs";
import { waitFor } from "./waitFor.mjs";
import { tmpDir } from "./fsHelpers.mjs";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { TerminalServer } from "../../src/main/terminalServer.ts";
import { findFreePort } from "../../src/lib/portProbe.ts";

test("terminalServer win32: probes disabled from the start, detached fallback pushed", async () => {
    const port = await findFreePort(32000 + Math.floor(Math.random() * 2000));
    const pushes = [];
    const server = new TerminalServer({
        shell: "powershell.exe",
        params: [],
        cwd: "C:\\Users\\t",
        env: { ...process.env },
        port,
        platform: "win32",
        onPush: (channel, ...args) => pushes.push([channel, ...args]),
    });
    try {
        await server.whenListening;
        assert.equal(server._disableCWDtracking, true);
        server.handleRendererMessage(["Renderer startup"]);
        assert.deepEqual(pushes, [["Fallback cwd", "C:\\Users\\t"]]);
    } finally {
        server.close();
    }
});

test(
    "terminalServer win32 kill terminates without SIGHUP and closes the terminal",
    // Simulation needs a POSIX host (bash trap/sleep, signal
    // numbers); on real Windows there is no bash to arm.
    { skip: process.platform === "win32" ? "win32: simulation needs a POSIX host" : false },
    async () => {
        const port = await findFreePort(34000 + Math.floor(Math.random() * 2000));
        // win32 simulated on POSIX: interactive bash ignores SIGTERM once initialized, so kill() only worked via
        // close()'s SIGHUP when bash won the startup race. Use a SIGHUP-ignoring child that dies on SIGTERM and
        // wait until armed, so the signal can only come from kill(), never the PTY closing.
        const dir = tmpDir("edex-win32-kill-");
        const ready = path.join(dir, "ready");
        const server = new TerminalServer({
            shell: "bash",
            params: ["--norc", "-c", 'trap "" HUP; : > "$1"; exec sleep 60', "bash", ready],
            cwd: os.tmpdir(),
            env: { ...process.env, TERM: "xterm-256color" },
            port,
            platform: "win32",
            onPush: () => {},
        });
        try {
            await server.whenListening;
            const closed = new Promise((resolve) => {
                server.onclosed = (code, signal) => resolve([code, signal]);
            });
            server.handleRendererMessage(["Resize", "80", "24"]);
            assert.ok(server.pid > 0);
            await waitFor(() => fs.existsSync(ready), "child armed its SIGHUP ignore", 5000);
            server.kill();
            const [code, signal] = await Promise.race([
                closed,
                new Promise((_, reject) => {
                    setTimeout(() => reject(new Error("terminal did not close after kill")), 5000).unref?.();
                }),
            ]);
            assert.equal(typeof code, "number");
            // SIGTERM, not SIGHUP (1): kill() with no signal here,
            // TerminateProcess on Windows.
            assert.equal(signal, 15);
        } finally {
            // A regressed SIGHUP-only kill would leave the child
            // alive; do not let it outlive the test.
            if (!server._ttyExited && server.pid > 0) {
                try {
                    process.kill(server.pid, "SIGKILL");
                } catch {
                    // Already exited.
                }
            }
            server.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

// Behaviour guards for branches whose failure mode needs a
// Windows/macOS host: the ordering/placeholder is exercised
// directly here so a refactor cannot silently drop it.
test("editor save closes the pinned handle before rename-over", async () => {
    // Windows: an open handle without FILE_SHARE_DELETE makes rename-over fail, so the pinned handle must
    // close (exactly once) before the rename; record the real fs call order through the bridge.
    const dir = tmpDir("edex-editor-close-");
    const note = path.join(dir, "note.txt");
    fs.writeFileSync(note, "old");
    const caps = new FsCapabilities({ seedRoots: [dir] });
    caps.recordRead(note);
    resetRPCRegistry();
    registerFsBridge({
        fsCaps: caps,
        requireAbsolutePath: (value) => value,
        reject: (message) => {
            throw new Error(message);
        },
        confirmInMain: async () => ({ allowed: true }),
        log: { warn: () => {} },
        win: null,
        pushToRenderer: () => false,
    });
    const events = [];
    const origOpen = fs.promises.open;
    const origRename = fs.promises.rename;
    fs.promises.open = async (file, flags, ...rest) => {
        const handle = await origOpen(file, flags, ...rest);
        const close = handle.close.bind(handle);
        handle.close = async () => {
            events.push(`close:${flags}:${path.basename(String(file))}`);
            return close();
        };
        return handle;
    };
    fs.promises.rename = async (from, to) => {
        events.push(`rename:${path.basename(String(to))}`);
        return origRename(from, to);
    };
    try {
        await dispatchInvoke({ ns: "fs", method: "writeFile", args: [note, "new content"] });
    } finally {
        fs.promises.open = origOpen;
        fs.promises.rename = origRename;
    }
    assert.equal(fs.readFileSync(note, "utf8"), "new content");
    const pinnedClose = events.indexOf("close:r+:note.txt");
    const renameAt = events.indexOf("rename:note.txt");
    assert.ok(pinnedClose !== -1, `pinned handle closed: ${events.join(", ")}`);
    assert.ok(renameAt !== -1, `rename happened: ${events.join(", ")}`);
    assert.ok(pinnedClose < renameAt, `pinned close before rename: ${events.join(", ")}`);
    assert.equal(events.filter((e) => e === "close:r+:note.txt").length, 1, "pinned handle closed exactly once");
    fs.rmSync(dir, { recursive: true, force: true });
});

test("Cpuinfo renders the placeholder for a null temperature", { timeout: 60000 }, async () => {
    const { dom, bundle, mountInto, unmountInto } = await ensureComponents();
    const w = dom.window;
    let temperature = { max: null };
    w.edexAppInfo = { platform: "linux" };
    w.theme = { r: 170, g: 207, b: 209, colors: {}, terminal: {} };
    w.TimeSeries = class {
        append() {}
    };
    w.SmoothieChart = class {
        addTimeSeries() {}
        streamTo() {}
        stop() {}
        start() {}
    };
    w.si = {
        cpu: async () => ({ cores: 4, manufacturer: "Test ", brand: "CPU" }),
        currentLoad: async () => ({ cpus: [{ load: 1 }, { load: 2 }, { load: 3 }, { load: 4 }] }),
        cpuTemperature: async () => temperature,
        cpuCurrentSpeed: async () => ({ avg: 2.5, max: 3.5 }),
        processesCount: async () => ({ all: 42 }),
    };
    const mounted = mountInto(bundle.Cpuinfo);
    try {
        await waitFor(() => {
            bundle.flushSync(() => {});
            return mounted.target.querySelector("#mod_cpuinfo_temp")?.textContent === "--°C";
        }, "cpuinfo placeholder paints");
        const temp = mounted.target.querySelector("#mod_cpuinfo_temp");
        assert.ok(temp, "cpuinfo rendered");
        // max: null (no sensor, common on macOS/VMs) keeps the
        // placeholder instead of rendering "null°C".
        assert.equal(temp.textContent, "--°C");
        temperature = { max: 55 };
        mounted.instance.updateCPUtemp();
        await waitFor(() => {
            bundle.flushSync(() => {});
            return temp.textContent === "55°C";
        }, "temperature paints");
        assert.equal(temp.textContent, "55°C");
        temperature = {};
        mounted.instance.updateCPUtemp();
        await waitFor(() => {
            bundle.flushSync(() => {});
            return temp.textContent === "--°C";
        }, "placeholder returns");
        assert.equal(temp.textContent, "--°C", "undefined max also placeholder");
    } finally {
        await unmountInto(mounted);
    }
});

test("sensitive: macOS/Windows credential stores denied", () => {
    const fakeFs = { realpathSync: (p) => p, statSync: () => ({ dev: 1, ino: 1 }) };
    const mac = new FsCapabilities({ fsImpl: fakeFs, pathImpl: path.posix, platform: "darwin" });
    for (const p of [
        "/Users/x/Library/Keychains/login.keychain-db",
        "/Users/x/Library/Application Support/Google/Chrome/Default/Cookies",
        "/Users/x/Library/Application Support/Firefox/Profiles/a.default/key4.db",
        "/Users/x/Library/Application Support/Chromium/Default/Cookies",
        "/Users/x/Library/Application Support/GitHub CLI/hosts.yml",
    ]) {
        assert.equal(mac.isSensitive(p), true, p);
    }
    assert.equal(mac.isSensitive("/Users/x/Library/Application Support/OtherApp/config.toml"), false);
    assert.equal(mac.isSensitive("/Users/x/Documents/Keychains-notes.txt"), false);

    const win = new FsCapabilities({ fsImpl: fakeFs, pathImpl: path.win32, platform: "win32" });
    for (const p of [
        "C:\\Users\\x\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cookies",
        "C:\\Users\\x\\AppData\\Roaming\\GitHub CLI\\hosts.yml",
        "C:\\Users\\x\\AppData\\Local\\Microsoft\\Credentials\\abc",
        "C:\\Users\\x\\AppData\\Roaming\\Microsoft\\Credentials\\abc",
        "C:\\Users\\x\\AppData\\Local\\Microsoft\\Vault\\abc",
        "C:\\Users\\x\\AppData\\Roaming\\Microsoft\\Protect\\S-1-5-21\\masterkey",
        "C:\\Users\\x\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\Cookies",
        "C:\\Users\\x\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\a.default\\key4.db",
    ]) {
        assert.equal(win.isSensitive(p), true, p);
    }
    assert.equal(win.isSensitive("C:\\Users\\x\\Documents\\note.txt"), false);
});

test("canOpen/canExists: listed entry dies with its root grant; alias re-listing revokes stale", () => {
    // Fake fs where /root/link aliases /root/real.
    const fakeFs = {
        realpathSync: (p) => p.replace("/root/link", "/root/real"),
        statSync: () => ({ dev: 1, ino: 1 }),
    };
    const caps = new FsCapabilities({ fsImpl: fakeFs, pathImpl: path.posix, platform: "linux", seedRoots: ["/root"] });
    caps.recordListing(
        "/root/link",
        [
            { path: "/root/link/a.txt", isFile: true },
            { path: "/root/link/gone.txt", isFile: true },
        ],
        true
    );
    assert.equal(caps.canOpen("/root/link/a.txt"), true);
    assert.equal(caps.canExists("/root/link/a.txt"), true);
    // Re-listing the same dir under its real spelling replaces
    // the alias spelling's entries: gone.txt loses its capability.
    caps.recordListing("/root/real", [{ path: "/root/real/a.txt", isFile: true }], true);
    assert.equal(caps.canOpen("/root/link/gone.txt"), false);
    assert.equal(caps.canRead("/root/link/gone.txt"), false);
    assert.equal(caps.canOpen("/root/real/a.txt"), true);

    // Root eviction: grant 300 mounts (browsed cap 256) after
    // listing a file under the first; its row survives in
    // listedEntries but must no longer open/exist.
    const mounts = Array.from({ length: 300 }, (_, i) => `/mnt${i}`);
    const evicting = new FsCapabilities({
        fsImpl: fakeFs,
        pathImpl: path.posix,
        platform: "linux",
        mountRoots: mounts,
    });
    assert.equal(evicting.grantMount("/mnt0", true), true);
    evicting.recordListing("/mnt0", [{ path: "/mnt0/note.txt", isFile: true }], true);
    assert.equal(evicting.canOpen("/mnt0/note.txt"), true);
    for (let i = 1; i < 300; i++) evicting.grantMount(`/mnt${i}`, true);
    assert.equal(evicting.canList("/mnt0").ok, false, "oldest mount evicted");
    assert.equal(evicting.canOpen("/mnt0/note.txt"), false);
    assert.equal(evicting.canExists("/mnt0/note.txt"), false);
    assert.equal(evicting.canRead("/mnt0/note.txt"), false);
});

test("canExists: APFS system volume above cwd is not offered to the disk view", () => {
    const fakeFs = { realpathSync: (p) => p, statSync: () => ({ dev: 1, ino: 1 }) };
    const caps = new FsCapabilities({
        fsImpl: fakeFs,
        pathImpl: path.posix,
        platform: "darwin",
        seedRoots: ["/System/Volumes/Data/Users/x"],
        mountRoots: ["/", "/Volumes/Backup Disk"],
    });
    // Ancestor of the cwd root: display-only listing, but not a
    // known mount, so the disk view must not offer it.
    assert.equal(caps.canList("/System/Volumes/Data").ok, true);
    assert.equal(caps.canExists("/System/Volumes/Data"), false);
    assert.equal(caps.grantMount("/System/Volumes/Data", true), false);
    // Known mounts and already-granted dirs still show.
    assert.equal(caps.canExists("/"), true);
    assert.equal(caps.canExists("/Volumes/Backup Disk"), true);
    assert.equal(caps.canExists("/System/Volumes/Data/Users/x"), true);
});

test("prune-cef-duplicates: linux bundles only, win/mac untouched", async () => {
    const { execFileSync } = await import("node:child_process");
    const base = tmpDir("edex-prune-");
    try {
        for (const env of ["stable-linux-x64", "stable-win32-x64", "stable-darwin-arm64"]) {
            const bin = path.join(base, "build-output", env, "App", "bin");
            fs.mkdirSync(path.join(bin, "cef"), { recursive: true });
            fs.writeFileSync(path.join(bin, "cef", ".cef-complete"), "");
            fs.writeFileSync(path.join(bin, "resources.pak"), "12345");
            fs.writeFileSync(path.join(bin, "cef", "resources.pak"), "12345");
        }
        const script = fileURLToPath(new URL("../../tools/prune-cef-duplicates.ts", import.meta.url));
        execFileSync(process.execPath, [script], { cwd: base, stdio: "pipe" });
        const cefPak = (env) => path.join(base, "build-output", env, "App", "bin", "cef", "resources.pak");
        assert.equal(fs.existsSync(cefPak("stable-linux-x64")), false, "linux duplicate pruned");
        assert.equal(fs.existsSync(cefPak("stable-win32-x64")), true, "win duplicate kept");
        assert.equal(fs.existsSync(cefPak("stable-darwin-arm64")), true, "mac duplicate kept");
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("readShellEnv: parses login env, win32 passthrough, timeout kills the shell", async (t) => {
    const { readShellEnv } = await import("../../src/lib/shellEnv.ts");
    // Windows env blocks spell it "Path": process.env.PATH resolves
    // case-insensitively there, but the plain-object copy keeps the
    // stored key, so compare under whichever spelling is present.
    const winEnv = await readShellEnv("powershell.exe", 1000, "win32");
    const pathKey = Object.keys(winEnv).find((key) => key.toLowerCase() === "path");
    assert.equal(winEnv[pathKey], process.env.PATH);
    if (process.platform === "win32") return t.skip("win32: fake POSIX shell script remainder not run");
    const dir = tmpDir("edex-shellenv-");
    try {
        // Basename must be a readable shell name: readShellEnv refuses unknown shells up front.
        const fakeShell = path.join(dir, "bash");
        fs.writeFileSync(
            fakeShell,
            [
                "#!/bin/sh",
                // Banner noise + ANSI around a value, "=" in a value.
                'printf "banner\\n"',
                'printf "_SHELL_ENV_DELIMITER_"',
                'printf "FOO=bar=baz\\n"',
                'printf "\\033[31mCOLORED=red\\033[0m\\n"',
                'printf "_SHELL_ENV_DELIMITER_"',
                "",
            ].join("\n"),
            { mode: 0o755 }
        );
        const env = await readShellEnv(fakeShell, 5000, "linux");
        assert.equal(env.FOO, "bar=baz");
        assert.equal(env.COLORED, "red");

        fs.mkdirSync(path.join(dir, "hang"));
        const hangShell = path.join(dir, "hang", "bash");
        const pidFile = path.join(dir, "pid");
        fs.writeFileSync(hangShell, `#!/bin/sh\necho $$ > ${pidFile}\nsleep 60\n`, { mode: 0o755 });
        await assert.rejects(readShellEnv(hangShell, 300, "linux"), /timed out/);
        const pid = Number(fs.readFileSync(pidFile, "utf8"));
        await waitFor(() => {
            try {
                process.kill(pid, 0);
                return false;
            } catch {
                return true;
            }
        }, "hung shell was killed");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
