// Regression tests for the 2026-12-27 main/bridge review round:
// migration atomicity + segment check, shortcut register/unregister
// race, UNC server-root listing, DT_UNKNOWN listDir kinds, mapped
// IPv6 classification, env denylist additions, atomic-write rename
// retry, and the instance-lock sleep/wake heartbeat probe.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { planUserDataMigration, migrateUserData } from "../../src/lib/migrateUserData.ts";
import { registerShortcutsBridge } from "../../src/bridge/shortcuts.ts";
import { ConfirmQueue } from "../../src/lib/confirmQueue.ts";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { registerFsBridge } from "../../src/bridge/fs.ts";
import { isPublicIp } from "../../src/lib/ipAddress.ts";
import { isDeniedSettingsEnvKey } from "../../src/lib/settingsNormalize.ts";
import { writeFileAtomic, writeFileAtomicSync } from "../../src/lib/atomicWrite.ts";
import { acquireInstanceLock } from "../../src/lib/instanceLock.ts";
import { dispatchInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { tmpDir, trySymlink } from "./fsHelpers.mjs";

const invoke = (ns, method, args = []) => dispatchInvoke({ ns, method, args });
const reject = (message) => {
    throw new Error(message);
};

test("migration plan: '..' is a segment check, my..theme.json copies", () => {
    const { copies, skipped } = planUserDataMigration(
        [
            { rel: "themes/my..theme.json", type: "file" },
            { rel: "themes/../settings.json", type: "file" },
            { rel: "themes/..hidden.json", type: "file" },
        ],
        []
    );
    assert.deepEqual(copies, ["themes/my..theme.json", "themes/..hidden.json"]);
    assert.deepEqual(skipped, ["themes/../settings.json"]);
});

test("migration copy: content and mode land, no temp left, existing dest kept", (t) => {
    const base = tmpDir("edex-migrate-atomic-");
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const oldDir = path.join(base, "old");
    const newDir = path.join(base, "new");
    fs.mkdirSync(path.join(oldDir, "themes"), { recursive: true });
    fs.mkdirSync(path.join(newDir, "themes"), { recursive: true });
    fs.writeFileSync(path.join(oldDir, "settings.json"), '{"shell":"bash"}', { mode: 0o600 });
    fs.writeFileSync(path.join(oldDir, "themes", "my..theme.json"), "{}");
    fs.writeFileSync(path.join(oldDir, "themes", "keep.json"), "old");
    fs.writeFileSync(path.join(newDir, "themes", "keep.json"), "new");
    const copied = migrateUserData(newDir, oldDir, () => {});
    assert.deepEqual(copied.sort(), ["settings.json", "themes/my..theme.json"]);
    assert.equal(fs.readFileSync(path.join(newDir, "settings.json"), "utf-8"), '{"shell":"bash"}');
    if (process.platform !== "win32") {
        assert.equal(fs.statSync(path.join(newDir, "settings.json")).mode & 0o777, 0o600);
    }
    assert.equal(fs.readFileSync(path.join(newDir, "themes", "keep.json"), "utf-8"), "new");
    const leftovers = [
        ...fs.readdirSync(newDir),
        ...fs.readdirSync(path.join(newDir, "themes")).map((name) => `themes/${name}`),
    ].filter((name) => name.includes("tmp"));
    assert.deepEqual(leftovers, [], "no migration temp files left behind");
});

function shortcutsCtx(confirmInMain, registered, unregisters = { count: 0 }) {
    resetRPCRegistry();
    registerShortcutsBridge({
        paths: { shortcutsFile: "shortcuts.json" },
        readJsonFile: () => [],
        confirmInMain,
        reject,
        log: { warn() {} },
        platform: "linux",
        registerGlobalShortcut: (trigger) => {
            registered.push(trigger);
            return true;
        },
        unregisterAllGlobalShortcuts() {
            unregisters.count++;
        },
        pushToRenderer: () => false,
    });
}

test("registerAll: unregisterAll during the confirm dialog discards the registration", async () => {
    const shell = { type: "shell", trigger: "Ctrl+Alt+X", action: "id", enabled: true };
    const registered = [];
    let allowDialog;
    shortcutsCtx(
        () =>
            new Promise((resolve) => {
                allowDialog = () => resolve({ allowed: true });
            }),
        registered
    );
    const pending = invoke("shortcuts", "registerAll", [[shell]]);
    // Blur lands while the dialog is open; Allow afterwards must
    // not resurrect global shortcuts for an unfocused window.
    await invoke("shortcuts", "unregisterAll");
    allowDialog();
    const result = await pending;
    assert.deepEqual(result, { registered: [], failed: [] });
    assert.deepEqual(registered, [], "nothing registered after unregisterAll");
    resetRPCRegistry();
});

test("registerAll: focus spam coalesces to one dialog, only the latest registers", async () => {
    const shell = { type: "shell", trigger: "Ctrl+Alt+X", action: "id", enabled: true };
    const registered = [];
    let dialogs = 0;
    let allowDialog;
    const queue = new ConfirmQueue(
        () =>
            new Promise((resolve) => {
                dialogs++;
                allowDialog = () => resolve(true);
            })
    );
    shortcutsCtx((title, detail, contentKey) => queue.confirmDetailed(title, detail, contentKey), registered);
    const first = invoke("shortcuts", "registerAll", [[shell]]);
    const second = invoke("shortcuts", "registerAll", [[shell]]);
    // ConfirmQueue starts the dialog on its serial tail.
    await new Promise((resolve) => setImmediate(resolve));
    allowDialog();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(dialogs, 1, "identical pending confirmations coalesce via contentKey");
    assert.deepEqual(firstResult, { registered: [], failed: [] }, "superseded registration discarded");
    assert.deepEqual(secondResult.registered, ["Ctrl+Alt+X"]);
    assert.deepEqual(registered, ["Ctrl+Alt+X"], "registered exactly once");
    resetRPCRegistry();
});

test("UNC: granted share does not make the server root listable", () => {
    const caps = new FsCapabilities({
        platform: "win32",
        pathImpl: path.win32,
        fsImpl: {
            realpathSync: (p) => p,
            statSync: () => ({ dev: 1, ino: 1 }),
        },
    });
    const share = "\\\\server\\share";
    assert.equal(caps.grantMount(share, true), true);
    assert.deepEqual(caps.canList(share), { ok: true, grant: true });
    assert.deepEqual(caps.canList(`${share}\\sub`), { ok: true, grant: true });
    // Ancestor display-only listing must not enumerate the
    // server's shares: the server root is not a directory the
    // user opened.
    assert.deepEqual(caps.canList("\\\\server"), { ok: false, grant: false });
    assert.deepEqual(caps.canList("\\\\?\\UNC\\server"), { ok: false, grant: false });
});

test("listDir: entry kinds come from lstat, not Dirent type bits (DT_UNKNOWN)", async (t) => {
    const base = fs.realpathSync(tmpDir("edex-dtunknown-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    fs.writeFileSync(path.join(base, "a.txt"), "hello");
    fs.mkdirSync(path.join(base, "subdir"));
    const linked = trySymlink(path.join(base, "a.txt"), path.join(base, "b.txt"));
    const caps = new FsCapabilities({ seedRoots: [base] });
    resetRPCRegistry();
    registerFsBridge({
        fsCaps: caps,
        requireAbsolutePath: (value) => value,
        reject,
        confirmInMain: async () => ({ allowed: true }),
        log: { warn: () => {} },
        win: null,
        pushToRenderer: () => false,
    });
    // DT_UNKNOWN filesystem: every Dirent type predicate is false.
    const names = ["a.txt", "subdir", ...(linked ? ["b.txt"] : [])];
    const originalOpendir = fs.promises.opendir;
    fs.promises.opendir = async () => ({
        [Symbol.asyncIterator]: async function* () {
            for (const name of names) {
                yield { name, isDirectory: () => false, isFile: () => false, isSymbolicLink: () => false };
            }
        },
        close: async () => {},
    });
    try {
        const list = await invoke("fs", "listDir", [base]);
        const byName = new Map(list.map((entry) => [entry.name, entry.kind]));
        assert.equal(byName.get("a.txt"), 2, "file kind from lstat");
        assert.equal(byName.get("subdir"), 1, "directory kind from lstat");
        if (linked) assert.equal(byName.get("b.txt"), 4 | 2, "symlink-to-file kind from lstat + target");
        assert.equal(caps.canRead(path.join(base, "a.txt")), true, "recording still grants the file");
    } finally {
        fs.promises.opendir = originalOpendir;
        resetRPCRegistry();
    }
});

test("isPublicIp: hex IPv4-mapped forms classify by the embedded address", () => {
    for (const ip of [
        "::ffff:7f00:1",
        "::ffff:7f00:0001",
        "0:0:0:0:0:ffff:7f00:1",
        "::ffff:a00:1",
        "::ffff:c0a8:101",
    ]) {
        assert.equal(isPublicIp(ip), false, ip);
    }
    assert.equal(isPublicIp("::ffff:808:808"), true, "8.8.8.8 in hex mapped form is public");
    assert.equal(isPublicIp("::ffff:8.8.8.8"), true);
});

test("env denylist: TLS-verify-off and Vulkan loader keys are denied", () => {
    for (const key of [
        "NODE_TLS_REJECT_UNAUTHORIZED",
        "PYTHONHTTPSVERIFY",
        "GIT_SSL_NO_VERIFY",
        "VK_ICD_FILENAMES",
        "VK_LAYER_PATH",
        "VK_DRIVER_FILES",
        "VK_ADD_LAYER_PATH",
        "CURL_CA_BUNDLE",
        "GIT_SSL_CAINFO",
        "node_tls_reject_unauthorized",
    ]) {
        assert.equal(isDeniedSettingsEnvKey(key), true, key);
    }
    assert.equal(isDeniedSettingsEnvKey("VK_LOADER_DEBUG"), false, "harmless neighbour stays settable");
});

function flakyRenameFs(failures, code = "EPERM") {
    let renames = 0;
    return {
        renames: () => renames,
        openSync: fs.openSync,
        fchmodSync: fs.fchmodSync,
        writeFileSync: fs.writeFileSync,
        fdatasyncSync: fs.fdatasyncSync,
        fsyncSync: fs.fsyncSync,
        closeSync: fs.closeSync,
        unlinkSync: fs.unlinkSync,
        renameSync(from, to) {
            renames++;
            if (renames <= failures) {
                const err = new Error(`rename ${code}`);
                err.code = code;
                throw err;
            }
            return fs.renameSync(from, to);
        },
    };
}

test("atomic write: transient rename EPERM/EBUSY retries, other errors do not", async (t) => {
    const dir = tmpDir("edex-atomic-retry-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, "old");
    const flaky = flakyRenameFs(2, "EPERM");
    writeFileAtomicSync(file, "new", flaky, { renameRetryDelaysMs: [0, 0, 0] });
    assert.equal(fs.readFileSync(file, "utf-8"), "new");
    assert.equal(flaky.renames(), 3);

    let asyncRenames = 0;
    const flakyAsync = {
        promises: {
            open: fs.promises.open,
            unlink: fs.promises.unlink,
            copyFile: fs.promises.copyFile,
            rename: async (from, to) => {
                asyncRenames++;
                if (asyncRenames <= 1) {
                    const err = new Error("rename EBUSY");
                    err.code = "EBUSY";
                    throw err;
                }
                return fs.promises.rename(from, to);
            },
        },
    };
    await writeFileAtomic(file, "async-new", flakyAsync, { renameRetryDelaysMs: [0, 0] });
    assert.equal(fs.readFileSync(file, "utf-8"), "async-new");
    assert.equal(asyncRenames, 2);

    const permanent = flakyRenameFs(99, "EACCES");
    assert.throws(() => writeFileAtomicSync(file, "nope", permanent, { renameRetryDelaysMs: [0, 0] }), /rename EACCES/);
    assert.equal(permanent.renames(), 1, "non-transient rename errors are not retried");
    assert.equal(fs.readFileSync(file, "utf-8"), "async-new", "original kept on failure");
    assert.deepEqual(fs.readdirSync(dir), ["settings.json"], "temp cleaned up");
});

test("instance lock: live holder with stale heartbeat (sleep/wake) is probed, not cleared", async (t) => {
    const dir = tmpDir("edex-lock-wake-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const lockFile = path.join(dir, ".instance.lock");
    const record = JSON.stringify({ pid: process.ppid, token: "holder", startTime: null, createdAt: Date.now() });
    fs.writeFileSync(lockFile, record);
    const stale = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(lockFile, stale, stale);
    // Holder wakes and answers the focus request by refreshing
    // its heartbeat, as the focus watcher now does.
    const toucher = setTimeout(() => {
        const now = new Date();
        fs.utimesSync(lockFile, now, now);
    }, 100);
    try {
        const lock = await acquireInstanceLock(dir, { heartbeatWaitMs: 2000 });
        assert.equal(lock, null, "second launch bows out to the live holder");
        assert.equal(fs.readFileSync(lockFile, "utf-8"), record, "holder lock untouched");
        assert.ok(fs.existsSync(path.join(dir, ".instance.focus")), "focus requested");
    } finally {
        clearTimeout(toucher);
    }
});

test("instance lock: stale heartbeat with recycled pid and no answer clears after the probe", async (t) => {
    const dir = tmpDir("edex-lock-recycled-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const lockFile = path.join(dir, ".instance.lock");
    // ppid is alive but is not the holder (pid recycled after a
    // crash): nobody answers the focus probe, so the lock clears.
    fs.writeFileSync(
        lockFile,
        JSON.stringify({ pid: process.ppid, token: "crashed", startTime: null, createdAt: Date.now() })
    );
    const stale = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(lockFile, stale, stale);
    const lock = await acquireInstanceLock(dir, { heartbeatWaitMs: 300 });
    assert.ok(lock, "unanswered probe: stale lock cleared and acquired");
    lock.release();
});
