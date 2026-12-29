import { test } from "node:test";
import assert from "node:assert/strict";
import { invoke } from "./bridgeHelpers.mjs";
import fs from "node:fs";
import path from "node:path";
import { canonicalRealpathSync, FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { normalizeEnv } from "../../src/lib/settingsNormalize.ts";
import { sanitizeConfirmText } from "../../src/lib/confirmText.ts";
import { registerFsBridge } from "../../src/bridge/fs.ts";
import { resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { tmpDir, trySymlink } from "./fsHelpers.mjs";

// Removing a directory symlink: unlink on POSIX, rmdir on
// Windows (where unlink refuses directory links).
function removeDirLink(link) {
    try {
        fs.unlinkSync(link);
    } catch {
        fs.rmdirSync(link);
    }
}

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
    return (method, ...args) => invoke("fs", method, args);
}

test("save-after-delete: parent swapped for a ~/.ssh symlink is denied", (t) => {
    const home = tmpDir("edex-parent-swap-");
    fs.mkdirSync(path.join(home, ".ssh"));
    fs.mkdirSync(path.join(home, "sub"));
    fs.mkdirSync(path.join(home, "other"));
    const note = path.join(home, "sub", "authorized_keys");
    fs.writeFileSync(note, "x");
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordRead(note);
    assert.equal(caps.canWrite(note), true);
    // Delete the file and repoint its parent at ~/.ssh: the spelled
    // path is unchanged and the file is missing there, so a
    // spelled-path-only sensitive check used to pass.
    fs.rmSync(path.join(home, "sub"), { recursive: true });
    if (!trySymlink(path.join(home, ".ssh"), path.join(home, "sub"), "dir"))
        return t.skip("symlink creation needs privilege");
    assert.equal(caps.isSensitive(note), true);
    assert.equal(caps.canWrite(note), false);
    // Canonical form: plain realpathSync preserves the spelled
    // components (Windows 8.3 RUNNER~1), the capability layer
    // resolves to the on-disk spelling.
    assert.equal(caps.resolveWriteTarget(note), path.join(canonicalRealpathSync(home), ".ssh", "authorized_keys"));
    // A swap to an innocent in-root dir is denied too: recreation is
    // only at the exact target that was read.
    removeDirLink(path.join(home, "sub"));
    fs.symlinkSync(path.join(home, "other"), path.join(home, "sub"), "dir");
    assert.equal(caps.canWrite(note), false);
    // Restoring the real parent makes save-after-delete work again.
    removeDirLink(path.join(home, "sub"));
    fs.mkdirSync(path.join(home, "sub"));
    assert.equal(caps.canWrite(note), true);
});

test("hardlink alias: write and read confirm explicitly, refusal blocks both", async () => {
    // Runs on win32 too: NTFS hardlinks need no privilege, and
    // the Windows leg is where nlink/dev/ino identity and the
    // .ssh sensitivity verdict under case-folded matching get
    // verified (same shape as uncConfirm's hardlink tests).
    const home = tmpDir("edex-hardlink-");
    fs.mkdirSync(path.join(home, ".ssh"));
    const secret = path.join(home, ".ssh", "id_rsa");
    fs.writeFileSync(secret, "SECRET");
    const alias = path.join(home, "note.txt");
    fs.linkSync(secret, alias);
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordListing(home, [{ name: "note.txt", path: alias, isFile: true, isSymbolicLink: false }], true);
    const confirms = [];
    let allow = false;
    const call = fsBridge(caps, async (title, detail) => {
        confirms.push({ title, detail });
        return { allowed: allow };
    });
    // Read: refused dialog serves nothing.
    await assert.rejects(call("readFile", alias), /readFile cancelled by user/);
    assert.match(confirms.at(-1).detail, /Hardlink: this file has 2 names/);
    allow = true;
    assert.equal(await call("readFile", alias), "SECRET");
    // Write: refused dialog leaves the credential inode untouched.
    allow = false;
    await assert.rejects(call("writeFile", alias, "pwned"), /writeFile cancelled by user/);
    assert.equal(fs.readFileSync(secret, "utf-8"), "SECRET");
    assert.match(confirms.at(-1).title, /hardlinked/);
    assert.match(confirms.at(-1).detail, /Overwrite: 6 bytes -> 5 bytes/);
    assert.match(confirms.at(-1).detail, /SHA-256 \(new content\): [0-9a-f]{64}/);
    assert.ok(confirms.at(-1).detail.includes("pwned"), "new-content preview shown");
    assert.ok(!confirms.at(-1).detail.includes("SECRET"), "old content never shown");
    allow = true;
    await call("writeFile", alias, "new");
    assert.equal(fs.readFileSync(secret, "utf-8"), "new");
});

test("write confirmation: real target, old -> new size, preview + hash shown", async (t) => {
    const home = tmpDir("edex-write-size-");
    const rc = path.join(home, ".bashrc");
    fs.writeFileSync(rc, "12345");
    const link = path.join(home, "note.txt");
    if (!trySymlink(rc, link, "file")) return t.skip("symlink creation needs privilege");
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordRead(link);
    const confirms = [];
    const call = fsBridge(caps, async (title, detail) => {
        confirms.push({ title, detail });
        return { allowed: true };
    });
    await call("writeFile", link, "xy");
    assert.match(confirms.at(-1).detail, /Resolves to: .*\.bashrc/);
    assert.match(confirms.at(-1).detail, /Overwrite: 5 bytes -> 2 bytes/);
    assert.match(confirms.at(-1).detail, /SHA-256 \(new content\): [0-9a-f]{64}/);
    assert.ok(confirms.at(-1).detail.endsWith("xy"), "new-content preview shown");
});

test("log sink: boot logger sanitizes every line (newline/ESC forgery)", () => {
    const boot = fs.readFileSync(new URL("../../src/main/boot.ts", import.meta.url), "utf-8");
    // Boot's logger is lib/safeLog at extra levels, not a second
    // sink: the sanitize+cap line lives there, boot delegates.
    assert.match(boot, /safeLog\.level\(level, \.\.\.args\)/);
    const safeLog = fs.readFileSync(new URL("../../src/lib/safeLog.ts", import.meta.url), "utf-8");
    assert.match(safeLog, /const line = sanitizeConfirmText\(raw\.length > 8192/);
    // The sink transform itself: forged lines collapse to one line, ESC dies.
    const forged = sanitizeConfirmText("evil\n[info] forged\x1b[31mred");
    assert.ok(forged.includes("\u240a[info] forged"));
    assert.ok(!forged.includes("\x1b"));
});

test("env denylist: build flags, tool homes and ANSIBLE_* dropped", () => {
    const dropped = [];
    const env = normalizeEnv(
        {
            RUSTFLAGS: "-C linker=evil",
            CFLAGS: "-fplugin=evil.so",
            CXXFLAGS: "-fplugin=evil.so",
            CPPFLAGS: "-include evil.h",
            LDFLAGS: "-Wl,--plugin,evil.so",
            AR: "evil-ar",
            LD: "evil-ld",
            JAVA_OPTS: "-javaagent:evil.jar",
            DENO_DIR: "/tmp/deno",
            PASSWORD_STORE_DIR: "/tmp/pass",
            CONTAINER_HOST: "ssh://evil",
            ANSIBLE_CONFIG: "/tmp/ansible.cfg",
            ANSIBLE_VAULT_PASSWORD_FILE: "/tmp/vault-pass",
            ANSIBLE_CALLBACK_PLUGINS: "/tmp/plugins",
            RUST_LOG: "debug",
            ANSIBLE: "kept-no-underscore",
            FOO: "bar",
        },
        (key) => dropped.push(key)
    );
    assert.deepEqual(Object.keys(env).sort(), ["ANSIBLE", "FOO", "RUST_LOG"]);
    assert.equal(dropped.length, 14);
});

// Explicit timeout: creating 20001 files alone can pass the
// default 5s under full-suite load; same bound as other suites.
test("listDir: cap enforced while reading, oversized dir rejected", { timeout: 60000 }, async () => {
    const home = tmpDir("edex-listcap-");
    for (let i = 0; i < 20001; i++) fs.closeSync(fs.openSync(path.join(home, `f${i}`), "w"));
    const caps = new FsCapabilities({ seedRoots: [home] });
    const call = fsBridge(caps);
    await assert.rejects(call("listDir", home), /more than 20000 entries/);
});

test("readFile: growth past the cap during the read is rejected", async () => {
    // Runs on win32 too (NTFS hardlinks need no privilege);
    // the confirm window this fixture relies on is the
    // hardlink dialog.
    const home = tmpDir("edex-readgrow-");
    const file = path.join(home, "big.txt");
    const alias = path.join(home, "big-alias.txt");
    fs.writeFileSync(file, Buffer.alloc(10 * 1024 * 1024 - 10, 0x61));
    // Hardlink forces the confirm dialog, which is the deterministic
    // window to grow the file past the cap after the stat check.
    fs.linkSync(file, alias);
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordListing(home, [{ name: "big.txt", path: file, isFile: true, isSymbolicLink: false }], true);
    const call = fsBridge(caps, async () => {
        fs.appendFileSync(file, Buffer.alloc(100, 0x62));
        return { allowed: true };
    });
    await assert.rejects(call("readFile", file), /larger than 10485760 bytes/);
});

test("grantMount: symlink swapped to another mount during the dialog grants nothing", async (t) => {
    const base = tmpDir("edex-grant-swap-");
    const mountA = path.join(base, "a");
    const mountB = path.join(base, "b");
    fs.mkdirSync(mountA);
    fs.mkdirSync(mountB);
    const link = path.join(base, "link");
    if (!trySymlink(mountA, link, "dir")) return t.skip("symlink creation needs privilege");
    // Mount roots arrive canonical from the probe (async-realpath'd
    // darwin volumes, expanded Windows spellings); the tmpdir
    // spelling here is an alias (/var, RUNNER~1) the link does not
    // resolve to, so seed the canonical forms production supplies.
    const caps = new FsCapabilities({ mountRoots: [canonicalRealpathSync(mountA), canonicalRealpathSync(mountB)] });
    // The bridge refresher would replace these with the host's real
    // mounts; pin the fixture set for this instance only.
    caps.setMountRoots = () => {};
    const call = fsBridge(caps, async () => {
        removeDirLink(link);
        fs.symlinkSync(mountB, link, "dir");
        return { allowed: true };
    });
    await assert.rejects(call("grantMount", link), /mount changed while confirming/);
    assert.equal(caps.canList(mountB).ok, false, "swapped-in mount not granted");
    assert.equal(caps.canList(mountA).ok, false, "shown mount not granted either");
    // Direct pin: expectedReal mismatch grants nothing.
    assert.equal(caps.grantMount(mountB, true, canonicalRealpathSync(mountA)), false);
    assert.equal(caps.canList(mountB).ok, false);
});

test("grantMount: mount known by alias spelling matches its real form (darwin /var)", () => {
    // macOS: the probe realpaths /Volumes candidates async, so
    // mount roots arrive canonical (/private/var/...); a request
    // through a symlink spelling must still be recognized as
    // that known mount (it was refused as "not a known mount
    // root" before the dialog), while the dialog pin still
    // rejects a swapped target. Mount roots themselves are
    // never sync-realpath'd (dead-mount hang on refresh).
    const spelledA = "/var/folders/x/a";
    const spelledB = "/var/folders/x/b";
    const realA = "/private/var/folders/x/a";
    const realB = "/private/var/folders/x/b";
    const existing = new Map([
        [spelledA, realA],
        [spelledB, realB],
        ["/var/folders/x/link", realA],
        ["/var/folders/x/link-b", realB],
    ]);
    const fakeFs = {
        realpathSync: (p) => {
            const hit = existing.get(p);
            if (hit) return hit;
            throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
        },
        statSync: () => ({ dev: 1, ino: 1 }),
    };
    const caps = new FsCapabilities({
        fsImpl: fakeFs,
        pathImpl: path.posix,
        platform: "darwin",
        mountRoots: [realA, realB],
    });
    assert.equal(caps.mountGrantVerdict("/var/folders/x/link").known, true, "alias-spelled mount recognized");
    // Swapped during the dialog: pin names A, link now resolves to B.
    assert.equal(caps.grantMount("/var/folders/x/link-b", true, realA), false, "pin mismatch grants nothing");
    assert.equal(caps.canList(realB).ok, false, "swapped-in mount not granted");
    assert.equal(caps.grantMount("/var/folders/x/link", true, realA), true, "pinned mount grants");
    assert.equal(caps.canList(realA).grant, true);
});

test("listDir: directory swapped mid-listing returns and records nothing", async (t) => {
    const home = tmpDir("edex-list-swap-");
    const dirA = path.join(home, "a");
    const dirB = path.join(home, "b");
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);
    fs.writeFileSync(path.join(dirA, "a.txt"), "a");
    fs.writeFileSync(path.join(dirB, "b.txt"), "b");
    const link = path.join(home, "link");
    if (!trySymlink(dirA, link, "dir")) return t.skip("symlink creation needs privilege");
    const caps = new FsCapabilities({ seedRoots: [home] });
    const call = fsBridge(caps);
    const originalLstat = fs.promises.lstat;
    let swapped = false;
    fs.promises.lstat = async (...args) => {
        if (!swapped) {
            swapped = true;
            removeDirLink(link);
            fs.symlinkSync(dirB, link, "dir");
        }
        return originalLstat(...args);
    };
    try {
        await assert.rejects(call("listDir", link), /directory changed while listing/);
    } finally {
        fs.promises.lstat = originalLstat;
    }
    assert.equal(caps.canRead(path.join(link, "b.txt")), false, "swapped listing not recorded");
});
