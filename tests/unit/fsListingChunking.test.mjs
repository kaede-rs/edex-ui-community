import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { registerFsBridge } from "../../src/bridge/fs.ts";
import { dispatchInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { tmpDir, trySymlink } from "./fsHelpers.mjs";
import { makeBridgeCtx } from "./bridgeHelpers.mjs";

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
    // Symlink entries take the general recording path.
    const list = entries(base, 20000, { isSymbolicLink: true }).map((entry) => ({
        ...entry,
        realPath: entry.path,
    }));

    const syncCaps = new FsCapabilities({ seedRoots: [base] });
    syncCaps.recordListing(base, list, true);

    // Zero slice budget forces a yield after every slice, so the
    // assertion cannot depend on machine speed: a fast runner
    // recorded all 20000 entries inside one ~8ms slice and a
    // 1ms interval timer never fired (CI #60). The setImmediate
    // queued before recording only runs if recording yields to
    // the event loop; a fully sync recording would resolve (and
    // resume this test) before it.
    const chunkCaps = new FsCapabilities({ seedRoots: [base], listingSliceBudgetMs: 0 });
    let turns = 0;
    setImmediate(() => turns++);
    await chunkCaps.recordListingChunked(base, list, true);
    assert.ok(turns > 0, "event loop turned during chunked recording");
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
    // Canonical fixture spelling (tmpdir aliases: macOS /var,
    // Windows 8.3), like the chunked-recording tests above.
    const base = fs.realpathSync(tmpDir("edex-payload-"));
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
    // Scripts prompt wherever they live, PowerShell profile or not.
    assert.equal(confirm("/home/u/project/profile.ps1"), true, "profile.ps1 outside PowerShell dirs is a script");
    // Ordinary files stay prompt-free.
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
    assert.equal(sensitive("/home/u/.config/solana/cli/config.yml"), false);
    // Same verdicts under win32 path shaping (injected, so this
    // runs on every host): only the keypair file is sensitive.
    const winCaps = new FsCapabilities({ pathImpl: path.win32, platform: "win32" });
    assert.equal(winCaps.isSensitive("C:\\Users\\u\\.config\\solana\\id.json"), true);
    assert.equal(winCaps.isSensitive("C:\\Users\\u\\.config\\solana\\cli\\config.yml"), false);
});

test("recordListing escape verdict memoizes per target dir; root-exact and sibling-prefix edges hold", () => {
    // Platform-injected variants, identical verdicts on every
    // host: posix/linux, win32 (drive/case/backslash shaping of
    // the same spelled paths), and darwin where /home resolves
    // through the APFS firmlink so roots/hints carry the real
    // /System/Volumes/Data spelling while requests spell /home.
    // The un-injected form failed on macOS (/home realpath) and
    // Windows (posix hints vs drive roots) for spelling reasons
    // alone, not verdict reasons.
    const identityFs = { realpathSync: (p) => p, statSync: () => ({ dev: 1, ino: 1 }) };
    const darwinFs = {
        realpathSync: (p) => {
            if (p === "/home") return "/System/Volumes/Data/home";
            throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
        },
        statSync: () => ({ dev: 1, ino: 1 }),
    };
    const variants = [
        {
            label: "linux",
            options: { fsImpl: identityFs, pathImpl: path.posix, platform: "linux" },
            key: (name) => `/home/u/dir/${name}`,
            hints: {
                esc: (n) => `/elsewhere/${n}.txt`,
                sibling: "/home/u2/secret.txt",
                inside: "/home/u/docs/ok.txt",
                root: "/home/u",
            },
        },
        {
            label: "win32",
            options: { fsImpl: identityFs, pathImpl: path.win32, platform: "win32" },
            key: (name) => path.win32.resolve(`/home/u/dir/${name}`).toLowerCase(),
            hints: {
                esc: (n) => `/elsewhere/${n}.txt`,
                sibling: "/home/u2/secret.txt",
                inside: "/home/u/docs/ok.txt",
                root: "/home/u",
            },
        },
        {
            label: "darwin",
            options: { fsImpl: darwinFs, pathImpl: path.posix, platform: "darwin" },
            key: (name) => `/home/u/dir/${name}`,
            hints: {
                esc: (n) => `/elsewhere/${n}.txt`,
                sibling: "/System/Volumes/Data/home/u2/secret.txt",
                inside: "/System/Volumes/Data/home/u/docs/ok.txt",
                root: "/System/Volumes/Data/home/u",
            },
        },
    ];
    for (const { label, options, key, hints } of variants) {
        const caps = new FsCapabilities({ ...options, seedRoots: ["/home/u"] });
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
                link("esc-1", hints.esc("one")),
                link("esc-2", hints.esc("two")),
                link("sibling", hints.sibling),
                link("inside", hints.inside),
                link("root-itself", hints.root, true),
            ],
            true
        );
        const recorded = (name) => caps.listedEntries.has(key(name));
        assert.equal(recorded("esc-1"), false, `${label}: escape target unrecorded`);
        assert.equal(recorded("esc-2"), false, `${label}: memoized escape verdict still denies`);
        assert.equal(recorded("sibling"), false, `${label}: prefix sibling /home/u2 is not inside /home/u`);
        assert.equal(recorded("inside"), true, `${label}: inside target records`);
        assert.equal(recorded("root-itself"), true, `${label}: target exactly a root records`);
        // canList prefix form: ancestor display-only, sibling denied.
        assert.deepEqual(caps.canList("/home"), { ok: true, grant: false }, `${label}: ancestor display-only`);
        assert.deepEqual(caps.canList("/home/u2"), { ok: false, grant: false }, `${label}: sibling denied`);
        assert.deepEqual(caps.canList("/home/u/sub"), { ok: true, grant: true }, `${label}: inside grants`);
    }
});

test("dangling link under a symlinked alias dir records at its real location (darwin /var)", () => {
    // macOS tmpdir spelling: requests spell /var/folders/... but
    // every realpath lands in /private/var/folders/..., so roots
    // hold the /private form. A dangling link recorded under its
    // spelled path matched no root prefix and vanished.
    const spelled = "/var/folders/x/base";
    const real = "/private/var/folders/x/base";
    const existing = new Map([
        [spelled, real],
        ["/var/folders/x", "/private/var/folders/x"],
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
        seedRoots: [spelled],
    });
    caps.recordListing(
        spelled,
        [
            {
                name: "escape.txt",
                path: `${spelled}/escape.txt`,
                isFile: true,
                isSymbolicLink: true,
                realPath: "/private/var/folders/x/outside/secret.txt",
            },
            {
                name: "key.txt",
                path: `${spelled}/key.txt`,
                isFile: true,
                isSymbolicLink: true,
                realPath: `${real}/.ssh/id_rsa`,
            },
            {
                name: "dangling.txt",
                path: `${spelled}/dangling.txt`,
                isFile: false,
                isSymbolicLink: true,
                targetMissing: true,
            },
        ],
        true
    );
    assert.equal(caps.canRead(`${spelled}/escape.txt`), false, "escape target outside roots unrecorded");
    assert.equal(caps.canRead(`${spelled}/key.txt`), false, "sensitive target unrecorded");
    assert.equal(caps.canOpen(`${spelled}/dangling.txt`), true, "dangling link recorded as before");
});

test("win32 8.3-spelled dir: async-expanded pin/hint record, swapped pin still refused", async () => {
    // Windows CI shape: TEMP spelled C:\Users\RUNNER~1\... Plain
    // realpathSync (JS walk) preserves the 8.3 component, while
    // async fs.realpath / realpathSync.native expand it (and may
    // carry the \\?\ prefix). listDir's pin and symlink hints
    // arrive in the expanded form; recording must not refuse the
    // unchanged dir as "changed while listing", and a pin naming
    // a different dir must still record nothing.
    const spelled = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\edex-payload-x";
    const expanded = "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\edex-payload-x";
    const other = "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\edex-other-x";
    const nativeTargets = new Map([
        [spelled, expanded],
        [expanded, expanded],
        [`${spelled}\\a.txt`, `${expanded}\\a.txt`],
        [`${expanded}\\a.txt`, `${expanded}\\a.txt`],
        [`${spelled}\\link.txt`, `${expanded}\\a.txt`],
        [other, other],
    ]);
    const enoent = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    const fakeFs = {
        // Plain walk: spelling preserved verbatim.
        realpathSync: Object.assign(
            (p) => {
                if (nativeTargets.has(p)) return p;
                throw enoent(p);
            },
            {
                native: (p) => {
                    const hit = nativeTargets.get(p);
                    if (hit) return `\\\\?\\${hit}`;
                    throw enoent(p);
                },
            }
        ),
        statSync: () => ({ dev: 1, ino: 1 }),
    };
    const entries = [
        { name: "a.txt", path: `${spelled}\\a.txt`, isFile: true, isSymbolicLink: false },
        {
            name: "link.txt",
            path: `${spelled}\\link.txt`,
            isFile: true,
            isSymbolicLink: true,
            // Async fan-out hint spelling.
            realPath: `\\\\?\\${expanded}\\a.txt`,
        },
    ];
    const caps = new FsCapabilities({ fsImpl: fakeFs, pathImpl: path.win32, platform: "win32", seedRoots: [spelled] });
    assert.deepEqual(caps.canList(spelled), { ok: true, grant: true });
    // Pin in the async/native expanded form, as listDir captured it.
    assert.equal(await caps.recordListingChunked(spelled, entries, true, `\\\\?\\${expanded}`), true);
    assert.equal(caps.canRead(`${spelled}\\a.txt`), true, "direct child recorded under 8.3 spelling");
    assert.equal(caps.canRead(`${spelled}\\link.txt`), true, "symlink hint form matches re-derived real form");

    // Swap detection unchanged: a pin naming another directory
    // records nothing, even in expanded form.
    const swapped = new FsCapabilities({
        fsImpl: fakeFs,
        pathImpl: path.win32,
        platform: "win32",
        seedRoots: [spelled],
    });
    assert.equal(await swapped.recordListingChunked(spelled, entries, true, `\\\\?\\${other}`), false);
    assert.equal(swapped.canRead(`${spelled}\\a.txt`), false, "swapped pin grants nothing");
    assert.equal(swapped.recordListing(spelled, entries, true, other), false);

    // Runtime without .native: plain-walk forms on both sides
    // (bridge pin falls back to the same resolver) still record.
    const plainFs = { realpathSync: fakeFs.realpathSync, statSync: fakeFs.statSync };
    // Strip .native for this variant.
    plainFs.realpathSync = (p) => fakeFs.realpathSync(p);
    const plainCaps = new FsCapabilities({
        fsImpl: plainFs,
        pathImpl: path.win32,
        platform: "win32",
        seedRoots: [spelled],
    });
    assert.equal(await plainCaps.recordListingChunked(spelled, entries.slice(0, 1), true, spelled), true);
    assert.equal(plainCaps.canRead(`${spelled}\\a.txt`), true);
});

test("win32 8.3-spelled hints/pin (plain realpath form) record; spelled escape still refused", async () => {
    // CI #61 shape: fixtures built hints/pins from plain
    // realpathSync, whose JS walk preserves RUNNER~1, while roots
    // and canRead re-derive the native-expanded form. The hint
    // then failed the escape prefix check against expanded roots
    // and the unchanged entry went unrecorded (canRead false).
    // A plain-spelled hint is a legitimate realpath spelling, so
    // recording canonicalizes it like every other real form;
    // a spelled hint naming a dir outside the roots must still
    // be refused after canonicalization.
    const spelled = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\edex-hint-x";
    const expanded = "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\edex-hint-x";
    const spelledOther = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\edex-other-x";
    const expandedOther = "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\edex-other-x";
    const nativeTargets = new Map([
        [spelled, expanded],
        [expanded, expanded],
        [spelledOther, expandedOther],
        [`${spelled}\\a.txt`, `${expanded}\\a.txt`],
        [`${spelled}\\link.txt`, `${expanded}\\a.txt`],
        [`${spelled}\\case.txt`, `${expanded}\\a.txt`],
        [`${spelled}\\sublink.txt`, `${expanded}\\subdir-long\\file.txt`],
        [`${expanded}\\SUBDIR~1`, `${expanded}\\subdir-long`],
        [`${spelled}\\escape.txt`, `${expandedOther}\\secret.txt`],
    ]);
    const enoent = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    const fakeFs = {
        realpathSync: Object.assign(
            (p) => {
                if (nativeTargets.has(p)) return p;
                throw enoent(p);
            },
            {
                native: (p) => {
                    const hit = nativeTargets.get(p);
                    if (hit) return hit;
                    throw enoent(p);
                },
            }
        ),
        statSync: () => ({ dev: 1, ino: 1 }),
    };
    const caps = new FsCapabilities({ fsImpl: fakeFs, pathImpl: path.win32, platform: "win32", seedRoots: [spelled] });
    const link = (name, realPath) => ({
        name,
        path: `${spelled}\\${name}`,
        isFile: true,
        isSymbolicLink: true,
        realPath,
    });
    // Pin in the plain-spelled form, hints likewise; missing.txt's
    // target does not exist, so only its parent can expand.
    const recorded = await caps.recordListingChunked(
        spelled,
        [
            link("link.txt", `${spelled}\\a.txt`),
            link("missing.txt", `${spelled}\\missing.txt`),
            link("case.txt", `${expanded.toUpperCase()}\\A.TXT`),
            link("sublink.txt", `${expanded}\\SUBDIR~1\\file.txt`),
            link("escape.txt", `${spelledOther}\\secret.txt`),
        ],
        true,
        spelled
    );
    assert.equal(recorded, true, "plain-spelled pin names the same dir");
    assert.equal(caps.canRead(`${spelled}\\link.txt`), true, "plain-spelled hint records");
    assert.equal(caps.canRead(`${spelled}\\missing.txt`), true, "missing-target hint records via parent expansion");
    assert.equal(caps.canRead(`${spelled}\\case.txt`), true, "case-variant hint matches re-derived real form");
    assert.equal(caps.canRead(`${spelled}\\sublink.txt`), true, "8.3 component below the root expands");
    assert.equal(caps.canRead(`${spelled}\\escape.txt`), false, "spelled escape hint still refused");
    assert.equal(caps.listedEntries.has(`${spelled}\\escape.txt`.toLowerCase()), false, "escape hint unrecorded");
});

test("listDir: entry kinds come from lstat, not Dirent type bits (DT_UNKNOWN)", async (t) => {
    const base = fs.realpathSync(tmpDir("edex-dtunknown-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    fs.writeFileSync(path.join(base, "a.txt"), "hello");
    fs.mkdirSync(path.join(base, "subdir"));
    const linked = trySymlink(path.join(base, "a.txt"), path.join(base, "b.txt"));
    const caps = new FsCapabilities({ seedRoots: [base] });
    resetRPCRegistry();
    registerFsBridge(makeBridgeCtx({ fsCaps: caps }));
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
        const list = await dispatchInvoke({ ns: "fs", method: "listDir", args: [base] });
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
