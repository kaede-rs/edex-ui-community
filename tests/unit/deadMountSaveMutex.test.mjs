// Dead-mount realpath hang + editor save mutex (Grill round 5,
// main/bridge/lib): mount-root refresh must not sync-realpath
// every OS mount (one dead network mount wedged main before any
// user action on it), and concurrent editor saves to one file
// must serialize their write phase instead of spuriously
// rejecting, losing a save, or leaving the recorded identity
// pointing at a superseded inode.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { registerFsBridge } from "../../src/bridge/fs.ts";
import { dispatchInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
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

test("mount roots: refresh keys spelled roots only, never sync-realpaths a mount", () => {
    // A dead mount's realpathSync blocks main indefinitely; the
    // fake records every touch so the hang path is observable
    // without an actual dead mount.
    const touched = [];
    const fakeFs = {
        realpathSync: (p) => {
            touched.push(p);
            return p;
        },
        statSync: () => ({ dev: 1, ino: 1 }),
    };
    const caps = new FsCapabilities({
        fsImpl: fakeFs,
        pathImpl: path.posix,
        platform: "linux",
        mountRoots: ["/", "/mnt/dead-nfs"],
    });
    assert.deepEqual(touched, [], "constructor must not realpath mount roots");
    caps.setMountRoots(["/", "/mnt/dead-nfs", "/media/usb"]);
    assert.deepEqual(touched, [], "setMountRoots (refresh apply) must not realpath mount roots");
    assert.equal(caps.isKnownMount("/mnt/dead-nfs"), true, "spelled mount root still known");
    assert.equal(caps.isKnownMount("/media/usb"), true);
    assert.equal(caps.isKnownMount("/mnt/other"), false);
});

test("editor save: concurrent saves to one file serialize, next save still works", async (t) => {
    // win32: rename-over needs the pinned handle closed first
    // (sharing violation otherwise) and identity is dev/ino/nlink
    // as NTFS reports it; that interleaving is not yet exercised
    // on the Windows leg, so this asserts the POSIX shape only.
    if (process.platform === "win32") return t.skip("POSIX rename semantics");
    const home = tmpDir("edex-save-mutex-");
    const target = path.join(home, "note.txt");
    fs.writeFileSync(target, "orig");
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordRead(target);
    const call = fsBridge(caps);
    for (let i = 0; i < 10; i++) {
        const a = `A${i}-` + "a".repeat(49152);
        const b = `B${i}-` + "b".repeat(49152);
        const results = await Promise.allSettled([call("writeFile", target, a), call("writeFile", target, b)]);
        assert.deepEqual(
            results.map((r) => (r.status === "rejected" ? r.reason.message : "ok")),
            ["ok", "ok"],
            `iteration ${i}: neither concurrent save spuriously rejects`
        );
        const final = fs.readFileSync(target, "utf-8");
        assert.ok(final === a || final === b, `iteration ${i}: final content is one whole save, never a mix`);
        // Recorded identity must name the file actually on disk:
        // a following ordinary save must not be refused as changed.
        await call("writeFile", target, `next${i}`);
        assert.equal(fs.readFileSync(target, "utf-8"), `next${i}`);
    }
});

test("editor save: concurrent save-after-delete both land", async (t) => {
    // win32: recreation is temp + link() failing EEXIST if the
    // file reappeared; NTFS hardlinks work, but the link/unlink
    // race against a just-recreated file is unverified there.
    if (process.platform === "win32") return t.skip("POSIX link semantics");
    const home = tmpDir("edex-save-recreate-");
    const target = path.join(home, "note.txt");
    fs.writeFileSync(target, "orig");
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordRead(target);
    const call = fsBridge(caps);
    fs.unlinkSync(target);
    const content = "recreated-" + "x".repeat(49152);
    const results = await Promise.allSettled([call("writeFile", target, content), call("writeFile", target, content)]);
    assert.deepEqual(
        results.map((r) => (r.status === "rejected" ? r.reason.message : "ok")),
        ["ok", "ok"],
        "identical double save-after-delete: second save sees the first's recreated file, not a change refusal"
    );
    assert.equal(fs.readFileSync(target, "utf-8"), content);
    await call("writeFile", target, "after");
    assert.equal(fs.readFileSync(target, "utf-8"), "after");
});

test("editor save: a held confirm for one file does not block saving another", async (t) => {
    // win32: the .bashrc config target is judged under case-folded
    // path matching (and possible 8.3 spellings); per-file
    // serialization itself is platform-neutral, the confirm
    // routing for this fixture is not yet verified there.
    if (process.platform === "win32") return t.skip("POSIX path semantics");
    const home = tmpDir("edex-save-parallel-");
    const config = path.join(home, ".bashrc");
    const note = path.join(home, "note.txt");
    fs.writeFileSync(config, "old\n");
    fs.writeFileSync(note, "orig");
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordRead(config);
    caps.recordRead(note);
    let releaseConfirm;
    const confirmHeld = new Promise((resolve) => (releaseConfirm = resolve));
    let confirmShown = false;
    const call = fsBridge(caps, async () => {
        confirmShown = true;
        await confirmHeld;
        return { allowed: true };
    });
    const configSave = call("writeFile", config, "new\n");
    // Plain-file save completes while the config dialog is held:
    // serialization is per file, not a global save lock.
    await call("writeFile", note, "saved");
    assert.equal(fs.readFileSync(note, "utf-8"), "saved");
    assert.equal(confirmShown, true);
    releaseConfirm();
    await configSave;
    assert.equal(fs.readFileSync(config, "utf-8"), "new\n");
});
