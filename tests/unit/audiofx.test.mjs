// Audio sound table + lazy-load path: feedback/intro preload; the rest are preload:false but MUST load() on
// first play (Howler play() alone queues unloaded, staying silent), plus serialized idle preload. Audio
// disabled must not load howler.
import { test, afterEach } from "node:test";
import { installFakeDom, restoreFakeDom } from "./audioHarness.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { sounds, lazySounds, AudioManager } = require("../../src/renderer/audiofx.ts");

test("only lazy sounds disable preload, immediate sounds preload", () => {
    for (const [name, opts] of Object.entries(sounds)) {
        assert.ok(Array.isArray(opts.src) && opts.src.length > 0, `${name} has a src`);
        if (lazySounds.includes(name)) {
            assert.equal(opts.preload, false, `${name} is lazy`);
        } else {
            assert.equal(opts.preload, undefined, `${name} preloads by default`);
        }
    }
    // Feedback + intro sounds preload: idle preload cannot be relied on to beat the intro, least of all on
    // the nointro path.
    for (const name of ["stdout", "stdin", "folder", "granted", "theme", "expand", "panels", "keyboard"]) {
        assert.ok(!lazySounds.includes(name), `${name} stays immediate`);
    }
    // denied is modal-close only, so it lazy-loads like the other modal sounds.
    for (const name of ["scan", "denied", "info", "alarm", "error"]) {
        assert.ok(lazySounds.includes(name), `${name} (rare) is lazy`);
    }
    // lazySounds derives from the table: exactly the
    // preload:false entries, no second list to drift.
    assert.deepEqual(
        [...lazySounds].sort(),
        Object.entries(sounds)
            .filter(([, opts]) => opts.preload === false)
            .map(([name]) => name)
            .sort()
    );
});

// Fake window/document must not leak into later files.
afterEach(restoreFakeDom);

test("audio disabled: howler script is never requested", async () => {
    const { scripts } = installFakeDom({ audio: false, disableFeedbackAudio: false, audioVolume: 1 });
    const manager = new AudioManager();
    await manager._ready;
    assert.equal(scripts.length, 0);
    assert.equal(manager.scan.play(), true);
});

test("every sound plays; lazy sounds load() before first play and at idle", async () => {
    const { scripts, idleCallbacks, idleOptions } = installFakeDom({
        audio: true,
        disableFeedbackAudio: false,
        audioVolume: 1,
    });
    const howls = new Map();
    globalThis.window.Howl = class {
        constructor(opts) {
            this.opts = opts;
            this.calls = [];
            this._state = opts.preload === false ? "unloaded" : "loaded";
            howls.set(opts.src[0], this);
        }
        load() {
            this.calls.push("load");
            this._state = "loading";
        }
        state() {
            return this._state;
        }
        play() {
            this.calls.push("play");
            return true;
        }
    };
    globalThis.window.Howler = { volume: () => {}, ctx: { resume: async () => {} } };

    const manager = new AudioManager();
    // loadScriptOnce caches per src across test files in a
    // shared process: when another file already loaded howler
    // (file order varies under load; CI 2026-12-20 build job),
    // no script is appended here and _ready is already
    // resolved. Either shape is correct; asserting exactly
    // one script made this test order-dependent.
    assert.ok(scripts.length <= 1, `at most one howler script appended, got ${scripts.length}`);
    if (scripts.length === 1) assert.match(scripts[0].src, /howler\.js$/);
    // Play before howler arrives: queued onto _ready, not dropped.
    manager.scan.play();
    scripts[0]?.onload();
    await manager._ready;
    // Condition-wait for the queued scan replay to land
    // (microtask order differs between the cached and
    // fresh-load paths).
    for (let i = 0; i < 100 && !howls.get(sounds.scan.src[0])?.calls.includes("play"); i++) {
        await Promise.resolve();
    }
    assert.ok(howls.get(sounds.scan.src[0])?.calls.includes("play"), "queued scan play replayed after load");

    for (const [name, opts] of Object.entries(sounds)) {
        const howl = howls.get(opts.src[0]);
        assert.ok(howl, `${name} constructed`);
        manager[name].play();
        if (lazySounds.includes(name)) {
            assert.deepEqual(howl.calls.slice(0, 2), ["load", "play"], `${name} loads before first play`);
            const loads = howl.calls.filter((c) => c === "load").length;
            manager[name].play();
            assert.equal(howl.calls.filter((c) => c === "load").length, loads, `${name} loads only once`);
        } else {
            assert.ok(howl.calls.includes("play"), `${name} plays`);
            assert.ok(!howl.calls.includes("load"), `${name} preloads in constructor, no wrapper load`);
        }
    }
    // Idle preload is serialized (each slice schedules the next) so one idle period never starts every
    // fetch+decode at once; draining runs one slice per lazy sound, no-ops after play.
    assert.equal(idleCallbacks.length, 1, "only the first idle slice scheduled");
    let slices = 0;
    while (idleCallbacks.length > 0) {
        idleCallbacks.shift()();
        slices++;
        assert.ok(idleCallbacks.length <= 1, "never more than one idle slice pending");
    }
    assert.equal(slices, lazySounds.length, "one idle slice per lazy sound");
    // No rIC timeout: it would force fetch+decode while the
    // main thread is busy, defeating the lazy load.
    assert.ok(
        idleOptions.every((opts) => opts === undefined || opts.timeout === undefined),
        `idle slices carry no timeout: ${JSON.stringify(idleOptions)}`
    );
    for (const name of lazySounds) {
        const howl = howls.get(sounds[name].src[0]);
        assert.equal(howl.calls.filter((c) => c === "load").length, 1, `${name} loaded exactly once`);
    }
});

test("lazy sound load failure clears the latch; next play retries load()", async () => {
    const { scripts } = installFakeDom({
        audio: true,
        disableFeedbackAudio: false,
        audioVolume: 1,
    });
    const howls = new Map();
    globalThis.window.Howl = class {
        constructor(opts) {
            this.opts = opts;
            this.loads = 0;
            this._state = opts.preload === false ? "unloaded" : "loaded";
            this._once = {};
            howls.set(opts.src[0], this);
        }
        load() {
            this.loads++;
            // howler 2.2.4 sets "loading" synchronously and
            // leaves it there on an HTTP/decode loaderror.
            this._state = "loading";
        }
        state() {
            return this._state;
        }
        once(event, fn) {
            this._once[event] = fn;
        }
        emitLoadError() {
            const fn = this._once.loaderror;
            delete this._once.loaderror;
            fn?.();
        }
        play() {
            return true;
        }
    };
    globalThis.window.Howler = { volume: () => {}, ctx: { resume: async () => {} } };

    const manager = new AudioManager();
    // loadScriptOnce caches per src: in a full-file run the
    // earlier test already loaded howler, so no script is
    // appended here and _ready resolves on its own.
    scripts[0]?.onload();
    await manager._ready;
    const scan = howls.get(sounds.scan.src[0]);

    manager.scan.play();
    assert.equal(scan.loads, 1, "first play loads");
    manager.scan.play();
    assert.equal(scan.loads, 1, "no duplicate load while loading");

    // Load fails: state stays "loading" in real howler, so the
    // latch alone would queue every later play onto a dead
    // sound. The next play must retry load().
    scan.emitLoadError();
    manager.scan.play();
    assert.equal(scan.loads, 2, "play after loaderror retries load()");
    manager.scan.play();
    assert.equal(scan.loads, 2, "retry is latched while loading again");

    // unload()/failure paths that do return state to
    // "unloaded" also re-arm the load.
    scan._state = "unloaded";
    manager.scan.play();
    assert.equal(scan.loads, 3, "unloaded state re-arms load()");
});

test("repeated loaderror: plays coalesce to one queued entry and retries stop", async () => {
    const { scripts } = installFakeDom({
        audio: true,
        disableFeedbackAudio: false,
        audioVolume: 1,
    });
    const howls = new Map();
    globalThis.window.Howl = class {
        constructor(opts) {
            this.opts = opts;
            this.loads = 0;
            this.plays = 0;
            this._state = opts.preload === false ? "unloaded" : "loading";
            this._once = {};
            this._queue = [];
            howls.set(opts.src[0], this);
        }
        load() {
            this.loads++;
            this._state = "loading";
        }
        state() {
            return this._state;
        }
        once(event, fn) {
            (this._once[event] ??= []).push(fn);
        }
        emit(event) {
            for (const fn of this._once[event] ?? []) fn();
            delete this._once[event];
        }
        play() {
            // Real Howler queues this while not loaded; count the
            // queue entries the wrapper lets through.
            this.plays++;
            if (this._state !== "loaded") this._queue.push({ event: "play" });
            return true;
        }
    };
    globalThis.window.Howler = { volume: () => {}, ctx: { resume: async () => {} } };

    const manager = new AudioManager();
    scripts[0]?.onload();
    await manager._ready;
    const scan = howls.get(sounds.scan.src[0]);
    const keyboard = howls.get(sounds.keyboard.src[0]);

    // Mashing play during a failing load must not pile entries
    // into Howler's queue: each loaderror discards the queued
    // play, so at most one entry exists and none survives to
    // fire stale after a later retry succeeds.
    for (let attempt = 0; attempt < 10; attempt++) {
        manager.scan.play();
        manager.scan.play();
        manager.scan.play();
        scan.emit("loaderror");
    }
    assert.equal(scan.plays, 3, "one fresh queued play per attempt until the cap");
    assert.equal(scan._queue.length, 0, "queued play discarded on loaderror");
    assert.equal(scan.loads, 3, "load retries capped");
    manager.scan.play();
    assert.equal(scan.loads, 3, "no refetch after the cap");
    assert.equal(scan.plays, 3, "no queue growth after the cap");

    // Preload sounds get the same guard: keyboard queues once
    // while loading, drops after repeated loaderrors.
    manager.keyboard.play();
    manager.keyboard.play();
    assert.equal(keyboard.plays, 1, "preload play coalesced while loading");
    for (let attempt = 0; attempt < 5; attempt++) {
        keyboard.emit("loaderror");
        manager.keyboard.play();
    }
    assert.equal(keyboard.plays, 3, "one fresh queued play per attempt until the cap");
    assert.equal(keyboard._queue.length, 0, "preload queue discarded on loaderror");
    assert.ok(keyboard.loads <= 3, "preload retries capped");
});

test("stub plays queued while howler loads coalesce to one replay per sound", async () => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    try {
        const { scripts } = installFakeDom({
            audio: true,
            disableFeedbackAudio: false,
            audioVolume: 1,
        });
        const howls = new Map();
        globalThis.window.Howl = class {
            constructor(opts) {
                this.opts = opts;
                this.plays = 0;
                this._state = "loaded";
                howls.set(opts.src[0], this);
            }
            load() {}
            state() {
                return this._state;
            }
            once() {}
            play() {
                this.plays++;
                return true;
            }
        };
        globalThis.window.Howler = { volume: () => {}, ctx: { resume: async () => {} } };

        const manager = new AudioManager();
        // Typing through the boot log: many plays before howler
        // arrives must replay as one per sound, not a burst.
        for (let i = 0; i < 20; i++) manager.keyboard.play();
        for (let i = 0; i < 5; i++) manager.stdout.play();
        scripts[0]?.onload();
        await manager._ready;
        // Condition-wait for the queued replays to land.
        for (let i = 0; i < 100 && howls.get(sounds.keyboard.src[0]).plays === 0; i++) {
            await Promise.resolve();
        }
        assert.equal(howls.get(sounds.keyboard.src[0]).plays, 1, "keyboard replays once");
        assert.equal(howls.get(sounds.stdout.src[0]).plays, 1, "stdout replays once");
        // After load, plays are immediate again (no coalescing).
        manager.keyboard.play();
        manager.keyboard.play();
        assert.equal(howls.get(sounds.keyboard.src[0]).plays, 3, "post-load plays are not coalesced");
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});
