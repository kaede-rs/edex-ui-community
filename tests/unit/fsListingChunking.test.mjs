// Listing recording: chunked yield (main stays responsive, result
// identical to sync), symlink hints, name-only entries (payload
// path dropped), and the write-confirmation/sensitive additions.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { registerFsBridge } from "../../src/bridge/fs.ts";
import { dispatchInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { tmpDir, trySymlink } from "./fsHelpers.mjs";

function entries(dir, count, extra = {}) {
    return Array.from({ length: count }, (_, i) => ({
        name: `file-${i}.txt`,
        path: path.join(dir, `file-${i}.txt`),
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
        ...extra,
    }));
}

test("recordListingChunked yields to the event loop and records identically to sync", async (t) => {
    const base = fs.realpathSync(tmpDir("edex-chunk-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    // Symlink entries take the general recording path; 20000 of
    // them exceed the ~8ms slice budget on any machine, so the
    // yield assertion below cannot pass by finishing in one slice.
    const list = entries(base, 20000, { isSymbolicLink: true }).map((entry) => ({
        ...entry,
        realPath: entry.path,
    }));

    const syncCaps = new FsCapabilities({ seedRoots: [base] });
    syncCaps.recordListing(base, list, true);

    const chunkCaps = new FsCapabilities({ seedRoots: [base] });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
        await chunkCaps.recordListingChunked(base, list, true);
    } finally {
        clearInterval(timer);
    }
    assert.ok(ticks > 0, "event loop turned during chunked recording");
    for (const i of [0, 1023, 1024, 19999]) {
        const file = path.join(base, `file-${i}.txt`);
        assert.equal(chunkCaps.canRead(file), syncCaps.canRead(file), `entry ${i} verdict matches sync`);
    }
    assert.equal(chunkCaps.canRead(path.join(base, "file-0.txt")), true);
});

test("concurrent chunked recordings serialize: last listing wins whole", async (t) => {
    const base = fs.realpathSync(tmpDir("edex-chunk-race-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const caps = new FsCapabilities({ seedRoots: [base] });
    const first = entries(base, 3000);
    const second = [{ name: "only.txt", path: path.join(base, "only.txt"), isFile: true, isSymbolicLink: false }];
    await Promise.all([caps.recordListingChunked(base, first, true), caps.recordListingChunked(base, second, true)]);
    assert.equal(caps.canRead(path.join(base, "only.txt")), true);
    assert.equal(caps.canRead(path.join(base, "file-0.txt")), false, "first listing fully replaced, not interleaved");
});

test("name-only entries record direct children and symlinks (payload path dropped)", async (t) => {
    const base = tmpDir("edex-nameonly-");
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    fs.writeFileSync(path.join(base, "real.txt"), "x");
    const linked = trySymlink(path.join(base, "real.txt"), path.join(base, "link.txt"));
    const caps = new FsCapabilities({ seedRoots: [base] });
    caps.recordListing(
        base,
        [
            { name: "real.txt", isFile: true, isSymbolicLink: false },
            ...(linked
                ? [
                      {
                          name: "link.txt",
                          isFile: true,
                          isSymbolicLink: true,
                          realPath: fs.realpathSync(path.join(base, "real.txt")),
                      },
                  ]
                : []),
            { name: "../escape.txt", isFile: true, isSymbolicLink: false },
        ],
        true
    );
    assert.equal(caps.canRead(path.join(base, "real.txt")), true);
    if (linked) assert.equal(caps.canRead(path.join(base, "link.txt")), true);
    assert.equal(caps.canRead(path.join(path.dirname(base), "escape.txt")), false, "separator name never records");
});

test("symlink escape and sensitive target stay unrecorded with hints", async (t) => {
    const base = tmpDir("edex-hint-");
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const outside = tmpDir("edex-hint-out-");
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    fs.writeFileSync(path.join(outside, "secret.txt"), "s");
    fs.mkdirSync(path.join(base, ".ssh"));
    fs.writeFileSync(path.join(base, ".ssh", "id_rsa"), "k");
    const caps = new FsCapabilities({ seedRoots: [base] });
    caps.recordListing(
        base,
        [
            {
                name: "escape.txt",
                path: path.join(base, "escape.txt"),
                isFile: true,
                isSymbolicLink: true,
                realPath: path.join(outside, "secret.txt"),
            },
            {
                name: "key.txt",
                path: path.join(base, "key.txt"),
                isFile: true,
                isSymbolicLink: true,
                realPath: path.join(base, ".ssh", "id_rsa"),
            },
            {
                name: "dangling.txt",
                path: path.join(base, "dangling.txt"),
                isFile: false,
                isSymbolicLink: true,
                targetMissing: true,
            },
        ],
        true
    );
    assert.equal(caps.canRead(path.join(base, "escape.txt")), false, "escape target outside roots unrecorded");
    assert.equal(caps.canRead(path.join(base, "key.txt")), false, "sensitive target unrecorded");
    assert.equal(caps.canOpen(path.join(base, "dangling.txt")), true, "dangling link recorded as before");
});

test("listDir payload carries no path/hints; recording still grants reads", async (t) => {
    const base = tmpDir("edex-payload-");
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    fs.writeFileSync(path.join(base, "a.txt"), "hello");
    trySymlink(path.join(base, "a.txt"), path.join(base, "b.txt"));
    const caps = new FsCapabilities({ seedRoots: [base] });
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
    const list = await dispatchInvoke({ ns: "fs", method: "listDir", args: [base] });
    assert.ok(list.length >= 1);
    for (const entry of list) {
        assert.equal("path" in entry, false, "no path on the wire");
        assert.equal("realPath" in entry, false, "no realpath hint on the wire");
        assert.equal("targetMissing" in entry, false, "no dangling hint on the wire");
    }
    const a = list.find((e) => e.name === "a.txt");
    assert.equal(a.kind, 2, "file kind bit, no boolean fields");
    for (const entry of list) {
        assert.deepEqual(
            Object.keys(entry).filter((key) => key !== "name" && key !== "kind" && key !== "size" && key !== "mtimeMs"),
            [],
            "payload carries only name/kind/size/mtimeMs"
        );
    }
    assert.equal(a.size, 5);
    // Capability recorded before the payload returned.
    assert.equal(caps.canRead(path.join(base, "a.txt")), true);
    const data = await dispatchInvoke({ ns: "fs", method: "readFile", args: [path.join(base, "a.txt"), "utf-8"] });
    assert.equal(data, "hello");
});

test("write confirmation covers PowerShell profiles and build recipes, not ordinary files", () => {
    const caps = new FsCapabilities();
    const confirm = (p) => caps.requiresWriteConfirmation(p);
    assert.equal(confirm("/home/u/Documents/PowerShell/Microsoft.PowerShell_profile.ps1"), true);
    assert.equal(confirm("/home/u/Documents/WindowsPowerShell/profile.ps1"), true);
    assert.equal(confirm("/home/u/Documents/PowerShell/Microsoft.VSCode_profile.ps1"), true);
    const winCaps = new FsCapabilities({ pathImpl: path.win32, platform: "win32" });
    assert.equal(
        winCaps.requiresWriteConfirmation("C:\\Users\\u\\Documents\\PowerShell\\Microsoft.PowerShell_profile.ps1"),
        true
    );
    assert.equal(confirm("/home/u/project/CMakeLists.txt"), true);
    assert.equal(confirm("/home/u/project/Dockerfile"), true);
    assert.equal(confirm("/home/u/project/Dockerfile.dev"), true);
    assert.equal(confirm("/home/u/project/app.dockerfile"), true);
    assert.equal(confirm("/home/u/project/Containerfile"), true);
    // Ordinary files stay prompt-free.
    assert.equal(confirm("/home/u/project/profile.ps1"), false, "profile.ps1 outside PowerShell dirs is a script");
    assert.equal(confirm("/home/u/project/notes.txt"), false);
    assert.equal(confirm("/home/u/project/dockerfile-notes.md"), false);
    assert.equal(confirm("/home/u/project/CMakeLists.txt.bak"), false);
});

test("sensitive additions: vault token, solana keypair, flatpak chat profiles", () => {
    const caps = new FsCapabilities();
    const sensitive = (p) => caps.isSensitive(p);
    assert.equal(sensitive("/home/u/.vault-token"), true);
    assert.equal(sensitive("/home/u/.config/solana/id.json"), true);
    assert.equal(sensitive("/home/u/.var/app/org.signal.Signal/config/Signal/sql/db.sqlite"), true);
    assert.equal(sensitive("/home/u/.var/app/org.telegram.desktop/data/tdata/key"), true);
    assert.equal(sensitive("/home/u/.var/app/com.discordapp.Discord/config/discord/Local Storage/leveldb/x"), true);
    // Ordinary neighbours stay readable.
    assert.equal(sensitive("/home/u/project/id.json"), false);
    assert.equal(sensitive("/home/u/.var/app/org.gimp.GIMP/config/gimprc"), false);
    assert.equal(sensitive("/home/u/Documents/vault-notes.txt"), false);
    assert.equal(os.platform() === "win32" || sensitive("/home/u/.config/solana/cli/config.yml"), false);
});

test("recordListing escape verdict memoizes per target dir; root-exact and sibling-prefix edges hold", () => {
    const caps = new FsCapabilities({ seedRoots: ["/home/u"] });
    const link = (name, realPath, isDirectory = false) => ({
        name,
        path: `/home/u/dir/${name}`,
        isSymbolicLink: true,
        isDirectory,
        isFile: !isDirectory,
        realPath,
    });
    caps.recordListing(
        "/home/u/dir",
        [
            link("esc-1", "/elsewhere/one.txt"),
            link("esc-2", "/elsewhere/two.txt"),
            link("sibling", "/home/u2/secret.txt"),
            link("inside", "/home/u/docs/ok.txt"),
            link("root-itself", "/home/u", true),
        ],
        true
    );
    const recorded = (name) => caps.listedEntries.has(`/home/u/dir/${name}`);
    assert.equal(recorded("esc-1"), false, "escape target unrecorded");
    assert.equal(recorded("esc-2"), false, "memoized escape verdict still denies");
    assert.equal(recorded("sibling"), false, "prefix sibling /home/u2 is not inside /home/u");
    assert.equal(recorded("inside"), true);
    assert.equal(recorded("root-itself"), true, "target exactly a root records");
    // canList prefix form: ancestor display-only, sibling denied.
    assert.deepEqual(caps.canList("/home"), { ok: true, grant: false });
    assert.deepEqual(caps.canList("/home/u2"), { ok: false, grant: false });
    assert.deepEqual(caps.canList("/home/u/sub"), { ok: true, grant: true });
});
