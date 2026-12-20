// Regressions: confirm coalescing wired in production (fs bridge
// contentKey), lazy script/CSS load failure retry, howler retry on
// next play, icon memo cap above one full listing, UNC mount
// candidates.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ConfirmQueue } from "../../src/lib/confirmQueue.ts";
import { FsCapabilities, isUncShareRoot } from "../../src/lib/fsCapabilities.ts";
import { loadScriptOnce, loadCssOnce } from "../../src/lib/lazyAssetLoader.ts";
import { registerFsBridge } from "../../src/bridge/fs.ts";
import { registerAssetsBridge } from "../../src/bridge/assets.ts";
import { dispatchInvoke, resetRPCRegistry } from "../../src/main/rpcRegistry.ts";
import { AudioManager } from "../../src/renderer/audiofx.ts";
import { installFakeDom, restoreFakeDom } from "./audioHarness.mjs";
import { tmpDir } from "./fsHelpers.mjs";
import { waitFor } from "./waitFor.mjs";

afterEach(restoreFakeDom);

test("confirm coalesce: identical write shares one dialog, different same-size content does not", async (t) => {
    if (process.platform === "win32") return t.skip("hardlink setup is POSIX here");
    const home = tmpDir("edex-confirm-coalesce-");
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const target = path.join(home, "note.txt");
    fs.writeFileSync(target, "orig");
    fs.linkSync(target, path.join(home, "alias.txt"));
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordRead(target);
    assert.equal(caps.canWrite(target), true);

    // Real ConfirmQueue behind the fs bridge, dialog held open by
    // the test: this is the production wiring (boot passes the
    // contentKey through to confirmDetailed).
    const dialogResolvers = [];
    const queue = new ConfirmQueue(
        () =>
            new Promise((resolve) => {
                dialogResolvers.push(resolve);
            })
    );
    const contentKeys = [];
    resetRPCRegistry();
    registerFsBridge({
        fsCaps: caps,
        requireAbsolutePath: (value) => value,
        reject: (message) => {
            throw new Error(message);
        },
        confirmInMain: (title, detail, contentKey) => {
            contentKeys.push(contentKey);
            return queue.confirmDetailed(title, detail, contentKey);
        },
        log: { warn: () => {} },
        win: null,
        pushToRenderer: () => false,
    });
    const writeFile = (content) => dispatchInvoke({ ns: "fs", method: "writeFile", args: [target, content] });

    // Identical operation double-invoked: one dialog, both writes land.
    const first = writeFile("AAAA");
    const second = writeFile("AAAA");
    await waitFor(() => dialogResolvers.length === 1, "first dialog shown");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(dialogResolvers.length, 1, "identical writes coalesced into one dialog");
    dialogResolvers[0](true);
    await Promise.all([first, second]);
    assert.equal(fs.readFileSync(target, "utf-8"), "AAAA");

    // Different content, same size (same dialog detail): a second
    // dialog must be shown; one Allow must not approve both.
    const third = writeFile("BBBB");
    const fourth = writeFile("CCCC");
    await waitFor(() => dialogResolvers.length === 2, "dialog for first differing write");
    dialogResolvers[1](true);
    await waitFor(() => dialogResolvers.length === 3, "second dialog for differing content");
    dialogResolvers[2](true);
    await Promise.all([third, fourth]);
    assert.equal(contentKeys.length, 4);
    assert.equal(contentKeys[0], contentKeys[1], "identical content shares the key");
    assert.notEqual(contentKeys[2], contentKeys[3], "different content, different key");
    assert.ok(
        contentKeys.every((key) => typeof key === "string" && key.length === 64),
        "keys are hashes"
    );

    // Boot wiring: the contentKey reaches confirmDetailed.
    const boot = fs.readFileSync(new URL("../../src/main/boot.ts", import.meta.url), "utf-8");
    assert.match(boot, /confirmDetailed\(sanitizeConfirmText\(title\), sanitizeConfirmDetail\(detail\), contentKey\)/);
});

test("lazy loaders: failed script/CSS loads are evicted and retry on next call", async () => {
    const appended = [];
    const previousDocument = globalThis.document;
    globalThis.document = {
        createElement: (tag) => ({
            tag,
            removed: false,
            remove() {
                this.removed = true;
            },
        }),
        head: { appendChild: (el) => appended.push(el) },
    };
    try {
        const failed = loadScriptOnce("retry-test.js");
        assert.equal(appended.length, 1);
        appended[0].onerror(new Error("boom"));
        await assert.rejects(failed);
        assert.equal(appended[0].removed, true, "failed script element removed");
        const retried = loadScriptOnce("retry-test.js");
        assert.equal(appended.length, 2, "next call appends a fresh script");
        appended[1].onload(new Event("load"));
        await retried;
        // Success stays cached.
        await loadScriptOnce("retry-test.js");
        assert.equal(appended.length, 2);

        const css = loadCssOnce("retry-test.css");
        assert.equal(appended.length, 3);
        appended[2].onerror();
        assert.equal(await css, false, "CSS failure resolves false (never gates boot)");
        const cssRetried = loadCssOnce("retry-test.css");
        assert.equal(appended.length, 4, "failed CSS retries on next call");
        appended[3].onload();
        assert.equal(await cssRetried, true);
    } finally {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test("howler load failure retries on next play instead of staying silent", async () => {
    const { scripts } = installFakeDom({ audio: true, disableFeedbackAudio: false, audioVolume: 1 });
    globalThis.window.Howl = class {
        constructor(opts) {
            this.opts = opts;
            this._state = opts.preload === false ? "unloaded" : "loaded";
        }
        load() {
            this._state = "loading";
        }
        state() {
            return this._state;
        }
        play() {
            return true;
        }
    };
    globalThis.window.Howler = { volume: () => {}, ctx: { resume: async () => {} } };

    const manager = new AudioManager();
    if (scripts.length === 0) {
        // Shared test process: an earlier file already loaded
        // howler successfully and the loader cache serves it.
        // The failure-retry path is covered when this file runs
        // first/standalone; here just pin the cached success.
        await manager._ready;
        assert.notEqual(manager.scan._isStub, true);
        return;
    }
    assert.equal(scripts.length, 1);
    scripts[0].onerror(new Error("howler missing"));
    await manager._ready;
    assert.equal(manager.scan._isStub, true, "stubs stay while howler is missing");

    manager.scan.play();
    assert.equal(scripts.length, 2, "next play retries the howler load");
    scripts[1].onload();
    await manager._ready;
    assert.notEqual(manager.scan._isStub, true, "real sounds installed after retry");
});

test("icon memo holds a full 20000-name listing: re-listing is all hits", async () => {
    let matcherCalls = 0;
    resetRPCRegistry();
    registerAssetsBridge({
        paths: { themesDir: "/nonexistent", kblayoutsDir: "/nonexistent", assetsDir: "/nonexistent" },
        mirrorReady: Promise.resolve(),
        requireName: (value) => value,
        reject: (message) => {
            throw new Error(message);
        },
        loadFileIcons: () => ({}),
        matchIcon: () => {
            matcherCalls++;
            return "file";
        },
    });
    const matchIcons = (names) => dispatchInvoke({ ns: "assets", method: "matchIcons", args: [names] });
    const names = Array.from({ length: 20000 }, (_, i) => `file-${i}.txt`);
    await matchIcons(names);
    assert.equal(matcherCalls, 20000);
    await matchIcons(names);
    assert.equal(matcherCalls, 20000, "second listing served entirely from the memo");
});

test("icon memo holds two alternating 20000-name listings without thrash", async () => {
    let matcherCalls = 0;
    resetRPCRegistry();
    registerAssetsBridge({
        paths: { themesDir: "/nonexistent", kblayoutsDir: "/nonexistent", assetsDir: "/nonexistent" },
        mirrorReady: Promise.resolve(),
        requireName: (value) => value,
        reject: (message) => {
            throw new Error(message);
        },
        loadFileIcons: () => ({}),
        matchIcon: () => {
            matcherCalls++;
            return "file";
        },
    });
    const matchIcons = (names) => dispatchInvoke({ ns: "assets", method: "matchIcons", args: [names] });
    const dirA = Array.from({ length: 20000 }, (_, i) => `alpha-${i}.txt`);
    const dirB = Array.from({ length: 20000 }, (_, i) => `beta-${i}.md`);
    await matchIcons(dirA);
    await matchIcons(dirB);
    assert.equal(matcherCalls, 40000);
    await matchIcons(dirA);
    await matchIcons(dirB);
    assert.equal(matcherCalls, 40000, "alternating re-listings served entirely from the memo");
});

test("UNC share roots are grantable mount candidates on win32, subpaths/devices are not", () => {
    assert.equal(isUncShareRoot("\\\\server\\share"), true);
    assert.equal(isUncShareRoot("\\\\server\\share\\"), true);
    assert.equal(isUncShareRoot("\\\\server\\share\\dir"), false);
    assert.equal(isUncShareRoot("\\\\server"), false);
    assert.equal(isUncShareRoot("\\\\.\\pipe\\x"), false);
    assert.equal(isUncShareRoot("\\\\?\\C:\\"), false);
    assert.equal(isUncShareRoot("C:\\"), false);

    const caps = new FsCapabilities({ pathImpl: path.win32, platform: "win32" });
    const verdict = caps.mountGrantVerdict("\\\\server\\share");
    assert.deepEqual(verdict, { known: true, needsConfirmation: true, alreadyGranted: false });
    assert.equal(caps.grantMount("\\\\server\\share", false), false, "unconfirmed grant refused");
    assert.equal(caps.grantMount("\\\\server\\share", true), true, "confirmed UNC grant lands");
    assert.equal(caps.mountGrantVerdict("\\\\server\\share").alreadyGranted, true);
    assert.equal(caps.mountGrantVerdict("\\\\server\\share\\dir").known, false, "subpath is not a candidate");
    assert.equal(caps.mountGrantVerdict("\\\\.\\pipe").known, false, "device path is not a candidate");
});

test("lazy loaders: hung script/CSS time out, evict, and retry on next call", async () => {
    const appended = [];
    const previousDocument = globalThis.document;
    globalThis.document = {
        createElement: (tag) => ({
            tag,
            removed: false,
            remove() {
                this.removed = true;
            },
        }),
        head: { appendChild: (el) => appended.push(el) },
    };
    try {
        // Script never fires load/error: timeout rejects and
        // evicts instead of caching the hang for the session.
        const hung = loadScriptOnce("hang-test.js", 20);
        assert.equal(appended.length, 1);
        await assert.rejects(hung, /timed out/);
        assert.equal(appended[0].removed, true, "timed-out script element removed");
        const retried = loadScriptOnce("hang-test.js", 20);
        assert.equal(appended.length, 2, "next call appends a fresh script");
        appended[1].onload(new Event("load"));
        await retried;

        // CSS timeout resolves false (boot not gated), keeps the
        // link (it may still apply) but evicts the cache entry.
        const cssHung = loadCssOnce("hang-test.css", 20);
        assert.equal(appended.length, 3);
        assert.equal(await cssHung, false);
        assert.equal(appended[2].removed, false, "timed-out link stays, may still apply");
        const cssRetried = loadCssOnce("hang-test.css", 20);
        assert.equal(appended.length, 4, "timed-out CSS retries on next call");
        appended[3].onload();
        assert.equal(await cssRetried, true);
        // Loaded CSS stays cached.
        assert.equal(await loadCssOnce("hang-test.css", 20), true);
        assert.equal(appended.length, 4);
    } finally {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});
