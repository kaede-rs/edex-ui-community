import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { tmpDir } from "./fsHelpers.mjs";

const require = createRequire(import.meta.url);
const { openPathVerdict } = require("../../src/lib/openPathPolicy.ts");

// Security core: openPath allowlist, userData
// seed narrowing + protected dirs, confirmation queue, cwd grant
// cap, sensitive-name additions, write inode pinning, icon subset.

test("openPath: allowlisted document/media types open directly", () => {
    for (const name of [
        "report.pdf",
        "note.txt",
        "README.md",
        "data.json",
        "photo.JPG",
        "pic.webp",
        "song.flac",
        "movie.mkv",
        "archive.tar.gz",
        "font.woff2",
        "sheet.xlsx",
        "book.epub",
    ]) {
        assert.equal(openPathVerdict({ name, isDirectory: false }).action, "allow", name);
    }
    assert.equal(openPathVerdict({ name: "Documents", isDirectory: true }).action, "allow");
    assert.equal(openPathVerdict({ name: "photos.2024", isDirectory: true }).action, "allow");
});

test("openPath: executable/script/shortcut types are refused, incl. old denylist misses", () => {
    for (const name of [
        "evil.lnk",
        "evil.url",
        "evil.hta",
        "evil.js",
        "evil.vbs",
        "evil.wsf",
        "evil.reg",
        "evil.msc",
        "evil.cpl",
        "evil.scf",
        "evil.html",
        "evil.htm",
        "evil.svg",
        "evil.exe",
        "evil.ps1",
        "evil.sh",
        "evil.desktop",
        "evil.appimage",
        "evil.msi",
        "evil.jar",
        "evil.command",
        "evil.workflow",
        "setup.pkg",
        "disk.dmg",
        "report.pdf.exe",
    ]) {
        assert.equal(openPathVerdict({ name, isDirectory: false }).action, "deny", name);
    }
});

test("openPath: app bundles refused as directories, plain folders allowed", () => {
    for (const name of ["Safari.app", "App.APPX", "Bundle.msixbundle"]) {
        assert.equal(openPathVerdict({ name, isDirectory: true }).action, "deny", name);
    }
    // Bundle hiding behind a plain name: Contents/Info.plist marker.
    assert.equal(openPathVerdict({ name: "Innocent", isDirectory: true, hasInfoPlist: true }).action, "deny");
    assert.equal(openPathVerdict({ name: "Innocent", isDirectory: true, hasInfoPlist: false }).action, "allow");
});

test("openPath: unknown and extensionless types need confirmation", () => {
    for (const name of ["data.xyz123", "main.py", "script.rb", "LICENSE", ".bashrc", "Makefile"]) {
        const verdict = openPathVerdict({ name, isDirectory: false });
        assert.equal(verdict.action, "confirm", name);
    }
    assert.equal(openPathVerdict({ name: "data.xyz123", isDirectory: false }).extension, ".xyz123");
    assert.equal(openPathVerdict({ name: "LICENSE", isDirectory: false }).extension, "");
});

test("openPath: executable bit refused on POSIX even when allowlisted", () => {
    assert.equal(
        openPathVerdict({ name: "note.txt", isDirectory: false, executableBit: true, platform: "linux" }).action,
        "deny"
    );
    assert.equal(
        openPathVerdict({ name: "note.txt", isDirectory: false, executableBit: true, platform: "win32" }).action,
        "allow"
    );
    assert.equal(
        openPathVerdict({ name: "note.txt", isDirectory: false, executableBit: false, platform: "linux" }).action,
        "allow"
    );
});

const { FsCapabilities } = require("../../src/lib/fsCapabilities.ts");

function makeUserData() {
    const base = tmpDir("edex-caps13-");
    const userData = path.join(base, "userData");
    const themes = path.join(userData, "themes");
    const keyboards = path.join(userData, "keyboards");
    const fonts = path.join(userData, "fonts");
    for (const dir of [themes, keyboards, fonts]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(themes, "custom.json"), "{}");
    fs.writeFileSync(path.join(userData, "settings.json"), "{}");
    fs.writeFileSync(path.join(userData, "lastWindowState.json"), "{}");
    fs.writeFileSync(path.join(userData, "versions_log.json"), "{}");
    return { base, userData, themes, keyboards, fonts };
}

test("userData seed narrowing: subdirs granted, userData display-only, writes prompt", () => {
    const { userData, themes, keyboards, fonts } = makeUserData();
    const settings = path.join(userData, "settings.json");
    const caps = new FsCapabilities({
        seedRoots: [themes, keyboards, fonts],
        protectedFiles: [settings],
        sealedFiles: [path.join(userData, "lastWindowState.json"), path.join(userData, "versions_log.json")],
        protectedDirs: [themes, keyboards, fonts],
    });
    // Ancestor listing of userData is display-only; cd into the
    // themes dir itself is a granted listing.
    assert.deepEqual(caps.canList(userData), { ok: true, grant: false });
    assert.deepEqual(caps.canList(themes), { ok: true, grant: true });
    // Theme reads still work when listed (editor UX)...
    const theme = path.join(themes, "custom.json");
    caps.recordListing(themes, [{ path: theme, isFile: true }], true);
    assert.equal(caps.canRead(theme), true);
    caps.recordRead(theme);
    assert.equal(caps.canWrite(theme), true);
    // ...but the write prompts, as do keyboard/font writes.
    assert.equal(caps.requiresWriteConfirmation(theme), true);
    assert.equal(caps.requiresWriteConfirmation(path.join(keyboards, "x.json")), true);
    assert.equal(caps.requiresWriteConfirmation(path.join(fonts, "x.ttf")), true);
    assert.equal(caps.requiresWriteConfirmation(path.join(userData, "other.txt")), false);
    // Settings still open externally; sealed files do not open,
    // read, or write via the bridge at all.
    assert.equal(caps.canOpen(settings), true);
    for (const sealed of ["lastWindowState.json", "versions_log.json"]) {
        const file = path.join(userData, sealed);
        caps.recordListing(userData, [{ path: file, isFile: true }], true);
        assert.equal(caps.canRead(file), false, sealed);
        caps.recordRead(file);
        assert.equal(caps.canWrite(file), false, sealed);
        assert.equal(caps.canOpen(file), false, sealed);
    }
});

test("protectedDirs prompt on mac/win-shaped userData (no .config segment)", () => {
    const fakeFs = { realpathSync: (p) => p };
    for (const [pathImpl, userData] of [
        [path.posix, "/Users/x/Library/Application Support/eDEX-UI"],
        [path.win32, "C:\\Users\\x\\AppData\\Roaming\\eDEX-UI"],
    ]) {
        const themes = pathImpl.join(userData, "themes");
        const caps = new FsCapabilities({
            fsImpl: fakeFs,
            pathImpl,
            seedRoots: [themes],
            protectedDirs: [themes],
            sealedFiles: [pathImpl.join(userData, "lastWindowState.json")],
        });
        assert.equal(caps.requiresWriteConfirmation(pathImpl.join(themes, "custom.json")), true, userData);
        assert.equal(caps.canWrite(pathImpl.join(userData, "lastWindowState.json")), false, userData);
        assert.equal(caps.canOpen(pathImpl.join(userData, "lastWindowState.json")), false, userData);
    }
});

test("cwd grant cap: only current + 4 recent kept, browsed/seed unaffected", () => {
    const base = tmpDir("edex-cwd13-");
    const seed = path.join(base, "seed");
    fs.mkdirSync(seed);
    const dirs = [];
    for (let i = 0; i < 10; i++) {
        const dir = path.join(base, `cwd${i}`);
        fs.mkdirSync(dir);
        dirs.push(dir);
    }
    const caps = new FsCapabilities({ seedRoots: [seed] });
    // Browse cwd0 before it ages out: browsed dirs are not revoked.
    caps.grantRoot(dirs[0]);
    caps.recordListing(dirs[0], [], true);
    for (const dir of dirs.slice(1)) caps.grantRoot(dir);
    // cwd1..cwd4 revoked (never browsed), cwd5..cwd9 kept.
    for (const dir of dirs.slice(1, 5)) assert.equal(caps.canList(dir).grant, false, dir);
    for (const dir of dirs.slice(5)) assert.equal(caps.canList(dir).grant, true, dir);
    assert.equal(caps.canList(dirs[0]).grant, true); // browsed
    assert.equal(caps.canList(seed).grant, true); // exempt seed
    // Re-granting an old cwd makes it current again.
    caps.grantRoot(dirs[1]);
    assert.equal(caps.canList(dirs[1]).grant, true);
    assert.equal(caps.canList(dirs[5]).grant, false);
});

test("sensitive additions: envrc/yarnrc/tfvars/tfstate/kdbx/browser profiles", () => {
    const home = "/home/x";
    const caps = new FsCapabilities({ seedRoots: [home] });
    for (const rel of [
        ".envrc",
        "project/.envrc",
        ".yarnrc",
        ".yarnrc.yml",
        "infra/prod.tfvars",
        "infra/terraform.tfstate",
        "infra/terraform.tfstate.backup",
        "vault/passwords.kdbx",
        ".thunderbird/profile.default/key4.db",
        ".config/BraveSoftware/Brave-Browser/Default/Cookies",
        ".config/microsoft-edge/Default/Cookies",
        ".config/vivaldi/Default/Cookies",
        ".config/1Password/settings.json",
        "Library/Application Support/BraveSoftware/Brave-Browser/Default/Cookies",
        "Library/Application Support/Microsoft Edge/Default/Cookies",
        "Library/Application Support/Vivaldi/Default/Cookies",
        ".CONFIG/BRAVESOFTWARE/x",
    ]) {
        assert.equal(caps.isSensitive(path.posix.join(home, rel)), true, rel);
    }
    for (const rel of ["Documents/note.txt", ".config/other-app/config.toml", "infra/main.tf", "yarn.lock"]) {
        assert.equal(caps.isSensitive(path.posix.join(home, rel)), false, rel);
    }
});

test("write inode pinning: replaced file denied, normal + save-after-delete ok", () => {
    const base = tmpDir("edex-ino13-");
    const note = path.join(base, "note.txt");
    fs.writeFileSync(note, "hello");
    const caps = new FsCapabilities({ seedRoots: [base] });
    caps.recordRead(note);
    assert.equal(caps.canWrite(note), true);
    assert.equal(caps.matchesRecordedIdentity(note, fs.statSync(note)), true);
    // Replace via rename-over: same path, different inode.
    const tmp = path.join(base, "tmp.txt");
    fs.writeFileSync(tmp, "swapped");
    fs.renameSync(tmp, note);
    assert.equal(caps.canWrite(note), false);
    assert.equal(caps.matchesRecordedIdentity(note, fs.statSync(note)), false);
    // Re-reading the new file re-pins it.
    caps.recordRead(note);
    assert.equal(caps.canWrite(note), true);
    // Save-after-delete: parent still inside a root.
    fs.unlinkSync(note);
    assert.equal(caps.canWrite(note), true);
});

test("save-after-delete denied when the root was revoked", () => {
    const base = tmpDir("edex-ino13b-");
    const dirs = [];
    for (let i = 0; i < 6; i++) {
        const dir = path.join(base, `d${i}`);
        fs.mkdirSync(dir);
        dirs.push(dir);
    }
    const note = path.join(dirs[0], "note.txt");
    fs.writeFileSync(note, "hello");
    const caps = new FsCapabilities({});
    caps.grantRoot(dirs[0]);
    caps.recordRead(note);
    fs.unlinkSync(note);
    assert.equal(caps.canWrite(note), true);
    for (const dir of dirs.slice(1)) caps.grantRoot(dir); // evicts d0
    assert.equal(caps.canWrite(note), false);
});

const { ConfirmQueue } = require("../../src/lib/confirmQueue.ts");

test("confirmQueue: serializes dialogs, one at a time in order", async () => {
    const shown = [];
    const resolvers = [];
    const queue = new ConfirmQueue((title) => {
        shown.push(title);
        return new Promise((resolve) => resolvers.push(resolve));
    });
    const a = queue.confirm("A", "1");
    const b = queue.confirm("B", "2");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(shown, ["A"]); // B not shown while A is open
    resolvers[0](true);
    assert.equal(await a, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(shown, ["A", "B"]);
    resolvers[1](false);
    assert.equal(await b, false);
});

test("confirmQueue: pending requests coalesce only for the same contentKey", async () => {
    let calls = 0;
    const resolvers = [];
    const queue = new ConfirmQueue(() => {
        calls++;
        return new Promise((resolve) => resolvers.push(resolve));
    });
    // Same title+detail, different content (two saves to one
    // path): one Allow must not approve both.
    const first = queue.confirm("Write?", "/x/.bashrc", "hash-a");
    const second = queue.confirm("Write?", "/x/.bashrc", "hash-b");
    // Truly the same operation coalesces onto the first dialog.
    const dupe = queue.confirm("Write?", "/x/.bashrc", "hash-a");
    // No contentKey: never coalesces, even with identical detail.
    const unkeyed = queue.confirm("Write?", "/x/.bashrc");
    const unkeyed2 = queue.confirm("Write?", "/x/.bashrc");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1);
    resolvers[0](true);
    assert.equal(await first, true);
    assert.equal(await dupe, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 2); // different content: its own dialog
    resolvers[1](false);
    assert.equal(await second, false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 3);
    resolvers[2](true);
    assert.equal(await unkeyed, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 4);
    resolvers[3](true);
    assert.equal(await unkeyed2, true);
});

test("confirmQueue: identical request after Cancel auto-cancels during cooldown", async () => {
    let now = 1000;
    let calls = 0;
    const queue = new ConfirmQueue(
        async () => {
            calls++;
            return false;
        },
        { now: () => now, cancelCooldownMs: 2000 }
    );
    assert.equal(await queue.confirm("Open?", "/x/file.py"), false);
    assert.equal(calls, 1);
    now += 1000; // inside cooldown: no dialog
    assert.equal(await queue.confirm("Open?", "/x/file.py"), false);
    assert.equal(calls, 1);
    // A different request is not rate-limited.
    assert.equal(await queue.confirm("Open?", "/x/other.py"), false);
    assert.equal(calls, 2);
    now += 2001; // cooldown expired: dialog shows again
    assert.equal(await queue.confirm("Open?", "/x/file.py"), false);
    assert.equal(calls, 3);
});

test("confirmQueue: Allow does not rate-limit, dialog errors fail closed", async () => {
    let calls = 0;
    const queue = new ConfirmQueue(async () => {
        calls++;
        if (calls === 2) throw new Error("dialog failed");
        return true;
    });
    assert.equal(await queue.confirm("T", "d"), true);
    assert.equal(await queue.confirm("T", "d"), false); // error -> Cancel, shown again
    assert.equal(calls, 2);
});

test("confirmQueue: global pending cap and rate limit auto-cancel excess", async () => {
    // Pending cap: distinct details cannot queue without bound.
    const resolvers = [];
    const capped = new ConfirmQueue(() => new Promise((resolve) => resolvers.push(resolve)), { maxPending: 2 });
    const a = capped.confirm("T", "1");
    const b = capped.confirm("T", "2");
    assert.equal(await capped.confirm("T", "3"), false); // over cap: no dialog
    await new Promise((resolve) => setImmediate(resolve));
    resolvers[0](true);
    assert.equal(await a, true);
    await new Promise((resolve) => setImmediate(resolve));
    resolvers[1](true);
    assert.equal(await b, true);

    // Rate limit: varying the detail does not reset the budget.
    let now = 1000;
    let calls = 0;
    const limited = new ConfirmQueue(
        async () => {
            calls++;
            return true;
        },
        { now: () => now, maxPerWindow: 3, rateWindowMs: 60000 }
    );
    for (let i = 0; i < 3; i++) assert.equal(await limited.confirm("T", `d${i}`), true);
    assert.equal(await limited.confirm("T", "d3"), false);
    assert.equal(calls, 3);
    now += 60001; // window slides: dialogs allowed again
    assert.equal(await limited.confirm("T", "d4"), true);
    assert.equal(calls, 4);
});

const { displayOnlyEntries } = require("../../src/lib/fsCapabilities.ts");
const { registerAssetsBridge } = require("../../src/bridge/assets.ts");
const { dispatchInvoke, resetRPCRegistry } = require("../../src/main/rpcRegistry.ts");

test("displayOnlyEntries: exact keys, no size/mtime metadata", () => {
    const [entry] = displayOnlyEntries([
        {
            name: "etc",
            path: "/etc",
            isDirectory: true,
            isFile: false,
            isSymbolicLink: false,
            targetIsDirectory: false,
            size: 4096,
            mtimeMs: 123,
        },
    ]);
    // No path either: direct-child entries rebuild dirpath + name
    // in the renderer, so the wire form drops the duplicated prefix.
    assert.deepEqual(Object.keys(entry).sort(), ["kind", "name"]);
    assert.equal(entry.kind, 1);
});

test("getIcons: returns only the requested subset, no whole-object channel", async () => {
    const allIcons = {
        file: { width: 24, height: 24, svg: "<path/>" },
        dir: { width: 24, height: 24, svg: "<path/>" },
        python: { width: 24, height: 24, svg: "<path/>" },
    };
    resetRPCRegistry();
    registerAssetsBridge({
        paths: { themesDir: "/nonexistent", kblayoutsDir: "/nonexistent", assetsDir: "/nonexistent" },
        mirrorReady: Promise.resolve(),
        requireName: (value) => value,
        readJsonFile: () => ({}),
        reject: (message) => {
            throw new Error(message);
        },
        loadFileIcons: () => allIcons,
        matchIcon: () => undefined,
    });
    const getIcons = (names) => dispatchInvoke({ ns: "assets", method: "getIcons", args: [names] });
    await assert.rejects(
        dispatchInvoke({ ns: "assets", method: "getFileIcons", args: [] }),
        /unknown method/,
        "no whole-object icon channel"
    );
    assert.deepEqual(Object.keys(await getIcons(["file", "python", "nope"])).sort(), ["file", "python"]);
    await assert.rejects(getIcons("file"), /at most 2048/);
    await assert.rejects(getIcons([42]), /at most 128/);
});

test("filesystem fixed icon names all exist in file-icons.json", () => {
    const source = fs.readFileSync(
        new URL("../../src/renderer/components/filesystemState.ts", import.meta.url),
        "utf8"
    );
    const block = source.match(/FIXED_ICON_NAMES = \[([\s\S]*?)\];/)[1];
    const names = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const allIcons = JSON.parse(
        fs.readFileSync(new URL("../../src/assets/icons/file-icons.json", import.meta.url), "utf8")
    );
    assert.ok(names.length >= 18);
    for (const name of names) assert.ok(Object.hasOwn(allIcons, name), name);
});

const { registerFsBridge } = require("../../src/bridge/fs.ts");

function fsBridge(caps) {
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
    return {
        get: (channel) => {
            const [, ns, method] = channel.split(":");
            return (_event, ...args) => dispatchInvoke({ ns, method, args });
        },
    };
}

test("writeFile bridge: atomic rename save preserves mode, hardlink/symlink keep inode semantics", async () => {
    const base = tmpDir("edex-write13b-");
    const caps = new FsCapabilities({ seedRoots: [base] });
    const writeFile = fsBridge(caps).get("edex:fs:writeFile");

    // Normal save: temp+rename (new inode), mode carried over, no
    // temp left behind, next save matches the refreshed identity.
    const note = path.join(base, "note.txt");
    fs.writeFileSync(note, "old", { mode: 0o640 });
    const inoBefore = fs.statSync(note).ino;
    caps.recordRead(note);
    await writeFile(null, note, "new content");
    assert.equal(fs.readFileSync(note, "utf-8"), "new content");
    assert.notEqual(fs.statSync(note).ino, inoBefore);
    if (process.platform !== "win32") assert.equal(fs.statSync(note).mode & 0o777, 0o640);
    assert.deepEqual(fs.readdirSync(base), ["note.txt"]);
    await writeFile(null, note, "again");
    assert.equal(fs.readFileSync(note, "utf-8"), "again");

    // Hardlinked file: rename would leave the alias with stale
    // content, so the save goes through the pinned handle and both
    // names see the new content on the same inode.
    const alias = path.join(base, "alias.txt");
    fs.linkSync(note, alias);
    const linkedIno = fs.statSync(note).ino;
    caps.recordRead(note);
    await writeFile(null, note, "linked save");
    assert.equal(fs.statSync(note).ino, linkedIno);
    assert.equal(fs.readFileSync(alias, "utf-8"), "linked save");
    fs.unlinkSync(alias);

    // Symlink: rename would replace the link itself; the save must
    // write through to the target and leave the link a link.
    // (Skipped on Windows: symlink creation needs privilege.)
    if (process.platform !== "win32") {
        const target = path.join(base, "target.txt");
        const link = path.join(base, "link.txt");
        fs.writeFileSync(target, "target old");
        fs.symlinkSync(target, link, "file");
        caps.recordRead(link);
        await writeFile(null, link, "target new");
        assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
        assert.equal(fs.readFileSync(target, "utf-8"), "target new");
    }

    // Read-only directory, writable file: rename is impossible, so
    // the save falls back to the pinned handle write.
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
        const roDir = path.join(base, "ro");
        fs.mkdirSync(roDir);
        const roFile = path.join(roDir, "ro.txt");
        fs.writeFileSync(roFile, "ro old");
        caps.recordRead(roFile);
        fs.chmodSync(roDir, 0o555);
        try {
            await writeFile(null, roFile, "ro new");
            assert.equal(fs.readFileSync(roFile, "utf-8"), "ro new");
        } finally {
            fs.chmodSync(roDir, 0o755);
        }
    }
});

test("writeFile bridge: handle write, swap denied, save-after-delete recreates", async () => {
    const base = tmpDir("edex-write13-");
    const note = path.join(base, "note.txt");
    fs.writeFileSync(note, "a much longer original content");
    const caps = new FsCapabilities({ seedRoots: [base] });
    const handlers = fsBridge(caps);
    const writeFile = handlers.get("edex:fs:writeFile");
    caps.recordRead(note);
    await writeFile(null, note, "short");
    assert.equal(fs.readFileSync(note, "utf-8"), "short"); // truncated, no tail
    // Second save still works (identity refreshed after write).
    await writeFile(null, note, "second save");
    assert.equal(fs.readFileSync(note, "utf-8"), "second save");
    // Swap the file for a different inode: save is denied and
    // the swapped-in file is untouched.
    const tmp = path.join(base, "tmp.txt");
    fs.writeFileSync(tmp, "attacker");
    fs.renameSync(tmp, note);
    await assert.rejects(writeFile(null, note, "pwned"), /writeFile denied/);
    assert.equal(fs.readFileSync(note, "utf-8"), "attacker");
    // Save-after-delete recreates, and the next save matches the
    // new inode.
    caps.recordRead(note);
    fs.unlinkSync(note);
    await writeFile(null, note, "recreated");
    assert.equal(fs.readFileSync(note, "utf-8"), "recreated");
    await writeFile(null, note, "recreated again");
    assert.equal(fs.readFileSync(note, "utf-8"), "recreated again");
});
