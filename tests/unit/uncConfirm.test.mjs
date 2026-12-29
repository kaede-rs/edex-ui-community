import { test } from "node:test";
import assert from "node:assert/strict";
import { invoke } from "./bridgeHelpers.mjs";
import fs from "node:fs";
import path from "node:path";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { canonicalUncPath, isUncShareRoot } from "../../src/lib/fsPathForms.ts";
import { ConfirmQueue, MAX_CONFIRM_DETAIL_CHARS, confirmRefusalMessage } from "../../src/lib/confirmQueue.ts";
import {
    appShortcutsConfirmationDetail,
    settingsChangeConfirmation,
    shellShortcutsConfirmationDetail,
} from "../../src/lib/confirmPolicy.ts";
import { normalizeEnv } from "../../src/lib/settingsNormalize.ts";
import { quoteShellArg } from "../../src/lib/shellQuote.ts";
import { linkTargetMustNotTouch, registerFsBridge } from "../../src/bridge/fs.ts";
import { registerFileBytes, registerMediaFile } from "../../src/main/fileBytesServer.ts";
import { registerShellBridge } from "../../src/bridge/shell.ts";
import { resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { tmpDir } from "./fsHelpers.mjs";

const reject = (message) => {
    throw new Error(message);
};

test("ungranted UNC verdicts are spelled-only: no realpath/stat before confirm", () => {
    let touches = 0;
    const caps = new FsCapabilities({
        platform: "win32",
        pathImpl: path.win32,
        fsImpl: {
            realpathSync: (p) => {
                touches++;
                return p;
            },
            statSync: () => {
                touches++;
                return { dev: 1, ino: 1 };
            },
        },
    });
    const share = "\\\\evil.example\\share";
    assert.deepEqual(caps.mountGrantVerdict(share), { known: true, needsConfirmation: true, alreadyGranted: false });
    assert.equal(caps.grantMount(share, false), false, "unconfirmed grant refused");
    assert.equal(caps.canExists(share), false, "exists is not a share oracle");
    assert.equal(caps.canExists(`${share}\\file.txt`), false);
    assert.equal(caps.isKnownMount(`${share}\\sub`), false, "subpath is not a mount candidate");
    assert.equal(caps.isSensitive(`${share}\\file.txt`), false);
    assert.equal(caps.isSensitive("\\\\evil.example\\.ssh"), true, "spelled sensitive segment still denied");
    assert.equal(caps.isProtected(`${share}\\settings.json`), false);
    assert.deepEqual(caps.canList(share), { ok: false, grant: false });
    assert.equal(caps.canRead(`${share}\\file.txt`), false);
    assert.equal(caps.canOpen(`${share}\\file.txt`), false);
    assert.equal(touches, 0, "no sync fs touch on an ungranted share");
    // Confirmed grant itself is spelled-only too (bridge probes
    // async after Allow); only later access may touch the share.
    assert.equal(caps.grantMount(share, true), true);
    assert.equal(touches, 0);
    assert.deepEqual(caps.mountGrantVerdict(share), { known: true, needsConfirmation: false, alreadyGranted: true });
    assert.equal(touches, 0, "already-granted verdict still spelled-only");
});

test("grantMount bridge probes the UNC share only after Allow", () => {
    const source = fs.readFileSync(new URL("../../src/bridge/fs.ts", import.meta.url), "utf-8");
    const grantStart = source.indexOf("async function grantMount");
    const grantEnd = source.indexOf("\nasync function ", grantStart + 1);
    const grantMount = source.slice(grantStart, grantEnd === -1 ? undefined : grantEnd);
    const confirmAt = grantMount.indexOf("confirmInMain(");
    const probeAt = grantMount.search(/promises\.stat\(/);
    assert.ok(confirmAt >= 0 && probeAt > confirmAt, "stat probe runs after the confirmation dialog");
});

test("recordListing pinned to the listed dir: swap before recording records nothing", async (t) => {
    if (process.platform === "win32") return t.skip("symlink swap is POSIX here");
    const home = fs.realpathSync(tmpDir("edex-listpin-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    fs.mkdirSync(path.join(home, "a"));
    fs.mkdirSync(path.join(home, "b"));
    fs.writeFileSync(path.join(home, "a", "note.txt"), "a");
    fs.writeFileSync(path.join(home, "b", "note.txt"), "b");
    const link = path.join(home, "link");
    fs.symlinkSync(path.join(home, "a"), link, "dir");
    const realBefore = fs.realpathSync(link);
    const entries = [{ name: "note.txt", path: path.join(link, "note.txt"), isFile: true, isSymbolicLink: false }];
    const caps = new FsCapabilities({ seedRoots: [home] });
    // Swap after listDir's realAfter check, before recording.
    fs.unlinkSync(link);
    fs.symlinkSync(path.join(home, "b"), link, "dir");
    assert.equal(await caps.recordListingChunked(link, entries, true, realBefore), false);
    assert.equal(caps.canRead(path.join(link, "note.txt")), false, "old listing names grant nothing on the new dir");
    assert.equal(caps.recordListing(link, entries, true, realBefore), false);
    // Matching pin records as before.
    assert.equal(await caps.recordListingChunked(link, entries, true, fs.realpathSync(link)), true);
    assert.equal(caps.canRead(path.join(link, "note.txt")), true);
});

test("confirm detail total cap: combined sections refused, normal diffs pass", async () => {
    const shown = [];
    const queue = new ConfirmQueue(async (title, detail) => {
        shown.push(detail);
        return true;
    });
    // Normal bulk diffs: env 40 entries, shell+app shortcuts 25 each.
    const env = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`PLAIN_${i}`, `value-${i}`]));
    const envDetail = `The UI requested a change to: env.\n\n${settingsChangeConfirmation({}, { env }).detail}`;
    assert.equal((await queue.confirmDetailed("t", envDetail)).allowed, true);
    const shell25 = Array.from({ length: 25 }, (_, i) => ({
        type: "shell",
        trigger: `Ctrl+Alt+${i}`,
        action: `command-${i}`,
        enabled: true,
    }));
    const app25 = Array.from({ length: 25 }, (_, i) => ({
        type: "app",
        trigger: `Ctrl+Shift+F${i}`,
        action: "COPY",
        enabled: true,
    }));
    const shortcutsDetail = [
        `shell:\n\n${shellShortcutsConfirmationDetail([], shell25)}`,
        `app:\n\n${appShortcutsConfirmationDetail([], app25, "linux")}`,
    ].join("\n\n");
    assert.equal((await queue.confirmDetailed("t", shortcutsDetail)).allowed, true);
    // At the cap passes; one char past refuses without a dialog.
    assert.equal((await queue.confirmDetailed("t", "x".repeat(MAX_CONFIRM_DETAIL_CHARS))).allowed, true);
    const shownBefore = shown.length;
    const refused = await queue.confirmDetailed("t", "x".repeat(MAX_CONFIRM_DETAIL_CHARS + 1));
    assert.deepEqual(refused, { allowed: false, reason: "detail-too-large" });
    assert.equal(shown.length, shownBefore, "oversized detail never reaches the dialog");
    assert.match(confirmRefusalMessage("shortcut registration", refused), /too large to show in full/);
    // Two individually-legal 10k sections concatenated refuse.
    const combined = `${"a".repeat(10000)}\n\n${"b".repeat(10000)}`;
    assert.equal((await queue.confirmDetailed("t", combined)).reason, "detail-too-large");
});

test("hardlink write: name gained during the dialog refuses the write", async (t) => {
    // Runs on win32 too: NTFS hardlinks need no privilege
    // and stat reports nlink there; the Windows CI leg is
    // the real exercise (not run locally).
    const home = tmpDir("edex-hardlink-nlink-");
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const note = path.join(home, "note.txt");
    fs.writeFileSync(note, "old");
    fs.linkSync(note, path.join(home, "alias.txt"));
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordRead(note);
    resetRPCRegistry();
    registerFsBridge({
        fsCaps: caps,
        requireAbsolutePath: (value) => value,
        reject,
        // Dialog shows 2 names; a third appears before Allow lands.
        confirmInMain: async (title, detail) => {
            assert.match(detail, /has 2 names/);
            fs.linkSync(note, path.join(home, "third.txt"));
            return { allowed: true };
        },
        log: { warn: () => {} },
        win: null,
        pushToRenderer: () => false,
    });
    await assert.rejects(invoke("fs", "writeFile", [note, "new"]), /file changed/);
    assert.equal(fs.readFileSync(note, "utf-8"), "old", "unapproved name count never written");
});

test("openPath re-judges immediately before opening: late swap refused", async (t) => {
    if (process.platform === "win32") return t.skip("inode swap is POSIX here");
    const dir = tmpDir("edex-openpath-final-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const note = path.join(dir, "note.txt");
    fs.writeFileSync(note, "x");
    const opened = [];
    let canOpenCalls = 0;
    resetRPCRegistry();
    registerShellBridge({
        reject,
        requireAbsolutePath: (value) => value,
        fsCaps: {
            // Second canOpen is the final re-inspection: swap the
            // inode under the same name right there.
            canOpen: () => {
                if (++canOpenCalls === 2) {
                    const other = path.join(dir, "other.txt");
                    fs.writeFileSync(other, "y");
                    fs.renameSync(other, note);
                }
                return true;
            },
            isProtected: () => false,
        },
        confirmInMain: async () => ({ allowed: true }),
        openExternal: () => true,
        openPath: (target) => {
            opened.push(target);
            return true;
        },
    });
    await assert.rejects(invoke("shell", "openPath", [note]), /path changed/);
    assert.deepEqual(opened, [], "swapped file never opened");
    // Control: unchanged file opens.
    canOpenCalls = 0;
    resetRPCRegistry();
    registerShellBridge({
        reject,
        requireAbsolutePath: (value) => value,
        fsCaps: { canOpen: () => true, isProtected: () => false },
        confirmInMain: async () => ({ allowed: true }),
        openExternal: () => true,
        openPath: (target) => {
            opened.push(target);
            return true;
        },
    });
    assert.equal(await invoke("shell", "openPath", [note]), "");
    assert.deepEqual(opened, [note]);
});

test("env denylist: RUSTC, TERM and Windows home/system dirs dropped", () => {
    const dropped = [];
    const env = normalizeEnv(
        {
            RUSTC: "/tmp/evil-rustc",
            rustc: "/tmp/evil-rustc",
            TERM: "evil-terminfo",
            term: "evil-terminfo",
            HOMEDRIVE: "Z:",
            HOMEPATH: "\\evil",
            PROGRAMFILES: "Z:\\evil",
            SYSTEMDRIVE: "Z:",
            PLAIN_OK: "kept",
        },
        (key) => dropped.push(key)
    );
    assert.deepEqual(env, { PLAIN_OK: "kept" });
    assert.equal(dropped.length, 8);
});

test("cmd quoting refuses delayed expansion !VAR! like %VAR%", () => {
    assert.throws(() => quoteShellArg("C:\\!PATH!\\x.txt", "win32", "cmd.exe"), /refusing to type/);
    assert.throws(() => quoteShellArg("C:\\bang!\\x.txt", "win32", "cmd.exe"), /refusing to type/);
    assert.equal(quoteShellArg("C:\\My Dir\\x.txt", "win32", "cmd.exe"), '"C:\\My Dir\\x.txt"');
    // Other shells keep ! literal inside single quotes.
    assert.equal(quoteShellArg("/tmp/!PATH!/x.txt", "linux", "/bin/bash"), "'/tmp/!PATH!/x.txt'");
});

test("extended UNC spellings are spelled-only grant candidates, never touched pre-confirm", () => {
    const spellings = [
        String.raw`\\?\UNC\evil.example\share`,
        String.raw`\\.\UNC\evil.example\share`,
        String.raw`\\?\GLOBALROOT\Device\Mup\evil.example\share`,
        String.raw`\\?\GLOBALROOT\Device\LanmanRedirector\evil.example\share`,
        String.raw`\\?\GLOBALROOT\Device\Mup\;LanmanRedirector\evil.example\share`,
        String.raw`\??\UNC\evil.example\share`,
        String.raw`\Device\Mup\evil.example\share`,
    ];
    for (const share of spellings) {
        assert.equal(canonicalUncPath(share), String.raw`\\evil.example\share`, share);
        assert.equal(isUncShareRoot(share), true, share);
        let touches = 0;
        const caps = new FsCapabilities({
            platform: "win32",
            pathImpl: path.win32,
            fsImpl: {
                realpathSync: (p) => {
                    touches++;
                    return p;
                },
                statSync: () => {
                    touches++;
                    return { dev: 1, ino: 1 };
                },
            },
        });
        assert.deepEqual(
            caps.mountGrantVerdict(share),
            { known: true, needsConfirmation: true, alreadyGranted: false },
            share
        );
        assert.equal(caps.grantMount(share, false), false, share);
        assert.equal(caps.canExists(share), false, share);
        assert.equal(caps.canExists(`${share}\\file.txt`), false, share);
        assert.equal(caps.isKnownMount(`${share}\\sub`), false, share);
        assert.equal(caps.isSensitive(`${share}\\.ssh\\id_rsa`), true, share);
        assert.deepEqual(caps.canList(share), { ok: false, grant: false }, share);
        assert.equal(caps.canRead(`${share}\\file.txt`), false, share);
        assert.equal(touches, 0, `no sync fs touch: ${share}`);
        // Confirmed grant stores the canonical root: the plain
        // spelling is already granted, still without a touch.
        assert.equal(caps.grantMount(share, true), true, share);
        assert.equal(touches, 0, share);
        assert.equal(caps.mountGrantVerdict(String.raw`\\evil.example\share`).alreadyGranted, true, share);
        assert.equal(caps.mountGrantVerdict(share).alreadyGranted, true, share);
        assert.equal(touches, 0, share);
    }
    // Server-only and non-network device spellings: spelled-only
    // refusal, never a grant candidate, never touched.
    for (const refused of [
        String.raw`\\evil.example`,
        String.raw`\\?\UNC\evil.example`,
        String.raw`\\?\GLOBALROOT\Device\HarddiskVolume1\file.txt`,
        String.raw`\\?\GLOBALROOT\Device\Mup\evil.example`,
    ]) {
        let touches = 0;
        const caps = new FsCapabilities({
            platform: "win32",
            pathImpl: path.win32,
            fsImpl: {
                realpathSync: (p) => {
                    touches++;
                    return p;
                },
                statSync: () => {
                    touches++;
                    return { dev: 1, ino: 1 };
                },
            },
        });
        assert.equal(caps.mountGrantVerdict(refused).known, false, refused);
        assert.equal(caps.grantMount(refused, true), false, refused);
        assert.equal(caps.canExists(refused), false, refused);
        assert.deepEqual(caps.canList(refused), { ok: false, grant: false }, refused);
        assert.equal(touches, 0, `no sync fs touch: ${refused}`);
    }
    // Drive-letter device prefixes stay local paths, not UNC.
    assert.equal(canonicalUncPath(String.raw`\\?\C:\Users\x`), null);
    assert.equal(canonicalUncPath(String.raw`\\.\pipe\x`), null);
    assert.equal(isUncShareRoot("\\\\?\\C:\\"), false);
});

test("listDir fan-out gate: ungranted UNC / sensitive link targets must not be touched", () => {
    const caps = new FsCapabilities({
        platform: "win32",
        pathImpl: path.win32,
        fsImpl: {
            realpathSync: (p) => p,
            statSync: () => ({ dev: 1, ino: 1 }),
        },
    });
    const link = String.raw`C:\Users\x\link`;
    for (const target of [
        String.raw`\\evil.example\share\dir`,
        String.raw`\\?\UNC\evil.example\share`,
        String.raw`\\?\GLOBALROOT\Device\Mup\evil.example\share`,
        String.raw`\??\UNC\evil.example\share`,
        String.raw`..\.ssh\id_rsa`,
        String.raw`C:\Users\x\.ssh`,
    ]) {
        assert.equal(linkTargetMustNotTouch(caps, link, target), true, target);
    }
    assert.equal(linkTargetMustNotTouch(caps, link, String.raw`C:\Users\x\docs`), false);
    assert.equal(linkTargetMustNotTouch(caps, link, String.raw`..\docs`), false);
    // A granted share may be touched (the user confirmed it).
    assert.equal(caps.grantMount(String.raw`\\evil.example\share`, true), true);
    assert.equal(linkTargetMustNotTouch(caps, link, String.raw`\\?\UNC\evil.example\share\dir`), false);
});

test("listDir: sensitive symlink displays as a link and records nothing", async (t) => {
    if (process.platform === "win32") return t.skip("symlink setup is POSIX here");
    const home = fs.realpathSync(tmpDir("edex-listlink-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    fs.mkdirSync(path.join(home, ".ssh"));
    fs.writeFileSync(path.join(home, ".ssh", "id_rsa"), "SECRET");
    fs.mkdirSync(path.join(home, "docs"));
    fs.symlinkSync(path.join(home, ".ssh"), path.join(home, "ssh-link"), "dir");
    fs.symlinkSync(path.join(home, "docs"), path.join(home, "docs-link"), "dir");
    const caps = new FsCapabilities({ seedRoots: [home] });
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
    const entries = await invoke("fs", "listDir", [home]);
    const byName = new Map(entries.map((entry) => [entry.name, entry.kind]));
    // kind bits: directory=1, file=2, symlink=4; the wire form
    // shows every symlink as a link. The difference is recording:
    // the sensitive link was never stat'd or recorded, the
    // ordinary dir link chains as before.
    assert.equal(byName.get("ssh-link"), 4);
    assert.equal(byName.get("docs-link"), 4);
    assert.equal(caps.canList(path.join(home, "ssh-link")).ok, false);
    assert.equal(caps.canList(path.join(home, "docs-link")).ok, true);
    assert.equal(caps.canRead(path.join(home, "ssh-link", "id_rsa")), false);
});

test("hardlink read: name gained during the dialog refuses read/bytes/media", async (t) => {
    // Runs on win32 too: NTFS hardlinks need no privilege
    // and stat reports nlink there; the Windows CI leg is
    // the real exercise (not run locally).
    const home = tmpDir("edex-hardlink-read-");
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    for (const [name, method] of [
        ["note.txt", "readFile"],
        ["doc.pdf", "readFileBytes"],
        ["pic.png", "mediaUrl"],
    ]) {
        const file = path.join(home, name);
        fs.writeFileSync(file, "data");
        fs.linkSync(file, path.join(home, `${name}.alias`));
        const caps = new FsCapabilities({ seedRoots: [home] });
        caps.recordListing(home, [{ name, path: file, isFile: true, isSymbolicLink: false }], true);
        resetRPCRegistry();
        registerFsBridge({
            fsCaps: caps,
            requireAbsolutePath: (value) => value,
            reject,
            // Dialog shows 2 names; a third appears before Allow.
            confirmInMain: async (title, detail) => {
                assert.match(detail, /has 2 names/);
                fs.linkSync(file, path.join(home, `${name}.third`));
                return { allowed: true };
            },
            log: { warn: () => {} },
            win: null,
            pushToRenderer: () => false,
        });
        await assert.rejects(invoke("fs", method, [file]), /changed while confirming/, method);
    }
});

test("hardlink read confirm key carries inode identity", async (t) => {
    // Runs on win32 too: NTFS hardlinks need no privilege
    // and stat reports nlink there; the Windows CI leg is
    // the real exercise (not run locally).
    const home = tmpDir("edex-hardlink-key-");
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const note = path.join(home, "note.txt");
    const alias = path.join(home, "alias.txt");
    const keys = [];
    const readOnce = async () => {
        const caps = new FsCapabilities({ seedRoots: [home] });
        caps.recordListing(home, [{ name: "note.txt", path: note, isFile: true, isSymbolicLink: false }], true);
        resetRPCRegistry();
        registerFsBridge({
            fsCaps: caps,
            requireAbsolutePath: (value) => value,
            reject,
            confirmInMain: async (title, detail, key) => {
                keys.push(key);
                return { allowed: true };
            },
            log: { warn: () => {} },
            win: null,
            pushToRenderer: () => false,
        });
        assert.equal(await invoke("fs", "readFile", [note]), "data");
    };
    fs.writeFileSync(note, "data");
    fs.linkSync(note, alias);
    await readOnce();
    // Same path, same name count, different inode: no coalescing.
    // Allocate the replacement while the old inode is still alive and
    // rename over both names: unlink-then-recreate lets the filesystem
    // reuse the freed inode, making the identity (and key) identical.
    const next = path.join(home, "next.txt");
    const nextAlias = path.join(home, "next-alias.txt");
    fs.writeFileSync(next, "data");
    fs.linkSync(next, nextAlias);
    fs.renameSync(next, note);
    fs.renameSync(nextAlias, alias);
    await readOnce();
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1]);
});

test("bytes/media serving refuses a hardlink name gained after registration", async (t) => {
    // Runs on win32 too: NTFS hardlinks need no privilege
    // and stat reports nlink there; the Windows CI leg is
    // the real exercise (not run locally).
    const home = tmpDir("edex-serve-nlink-");
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const file = path.join(home, "doc.pdf");
    fs.writeFileSync(file, "data");
    const stat = fs.statSync(file);
    const identity = { dev: stat.dev, ino: stat.ino, nlink: stat.nlink };
    const marker = registerFileBytes(file, stat.size, 1024, identity);
    const mediaUrl = registerMediaFile(file, "image/png", identity);
    assert.equal(await (await fetch(mediaUrl)).text(), "data");
    fs.linkSync(file, path.join(home, "alias.pdf"));
    assert.equal((await fetch(marker.__edexBytesUrl)).status, 410);
    assert.equal((await fetch(mediaUrl)).status, 410);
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
