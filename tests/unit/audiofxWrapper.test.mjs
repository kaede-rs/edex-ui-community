// createSoundWrapper state machine + nointro preload split: theme (530KB, intro title
// screen only) must not fetch under nointro, and a stray play still loads it.
import { test, afterEach } from "node:test";
import { installFakeDom, restoreFakeDom } from "./audioHarness.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { sounds, lazySounds, AudioManager, createSoundWrapper } = require("../../src/renderer/audiofx.ts");

function fakeHowl(initialState) {
    const howl = {
        loads: 0,
        plays: 0,
        _state: initialState,
        _once: {},
        _queue: [],
        load() {
            howl.loads++;
            howl._state = "loading";
        },
        state() {
            return howl._state;
        },
        once(event, fn) {
            (howl._once[event] ??= []).push(fn);
        },
        emit(event) {
            for (const fn of howl._once[event] ?? []) fn();
            delete howl._once[event];
        },
        play() {
            howl.plays++;
            // Howler queues plays while unloaded and fires them on load.
            if (howl._state !== "loaded") howl._queue.push({ event: "play" });
            return true;
        },
    };
    return howl;
}

test("wrapper: lazy load once, plays coalesce until load, gate releases", () => {
    const howl = fakeHowl("unloaded");
    const wrapper = createSoundWrapper(howl, true);
    wrapper.ensureLoaded();
    wrapper.ensureLoaded();
    assert.equal(howl.loads, 1, "idle ensureLoaded loads once");
    wrapper.play();
    wrapper.play();
    assert.equal(howl.plays, 1, "one queued play while loading");
    howl._state = "loaded";
    howl.emit("load");
    wrapper.play();
    wrapper.play();
    assert.equal(howl.plays, 3, "loaded plays are not coalesced");
    assert.equal(howl.loads, 1, "no reload after load");
});

test("wrapper: loaderror retries on play, cap drops silently, success resets failures", () => {
    const howl = fakeHowl("loading");
    const wrapper = createSoundWrapper(howl, false);
    wrapper.play();
    wrapper.play();
    assert.equal(howl.plays, 1, "preload play coalesced while loading");
    assert.equal(howl.loads, 0, "preload does not wrapper-load before any failure");
    // Two failures then a success: failure count resets, so later failures retry again.
    for (let i = 0; i < 2; i++) {
        howl.emit("loaderror");
        wrapper.play();
    }
    assert.equal(howl.loads, 2, "each play after loaderror retries");
    howl._state = "loaded";
    howl.emit("load");
    howl._state = "loading";
    for (let i = 0; i < 5; i++) {
        howl.emit("loaderror");
        wrapper.play();
    }
    assert.equal(howl.loads, 4, "retries resume after reset, then the 3rd failure caps");
    const plays = howl.plays;
    wrapper.play();
    assert.equal(howl.loads, 4, "no refetch after the cap");
    assert.equal(howl.plays, plays, "plays drop after the cap");
});

test("wrapper: loaderror discards queued play and frees the gate", () => {
    const howl = fakeHowl("unloaded");
    const wrapper = createSoundWrapper(howl, true);
    wrapper.play();
    assert.equal(howl._queue.length, 1, "play queued while loading");
    howl.emit("loaderror");
    assert.equal(howl._queue.length, 0, "stale queued play discarded on loaderror");
    // Gate was freed: a fresh play retries the load and queues anew
    // instead of being swallowed by the pre-error hold.
    wrapper.play();
    assert.equal(howl.loads, 2, "fresh play retries load");
    assert.equal(howl.plays, 2, "fresh play reaches the howl");
    assert.equal(howl._queue.length, 1, "only the fresh play is queued");
    howl._state = "loaded";
    howl.emit("load");
    wrapper.play();
    assert.equal(howl.plays, 3, "loaded plays flow after recovery");
});

// Fake window/document must not leak into later files.
afterEach(restoreFakeDom);

async function bootManager(settings) {
    const env = installFakeDom(settings, { howl: true });
    const manager = new AudioManager();
    // loadScriptOnce caches per src across tests; fire onload only if appended.
    env.scripts[0]?.onload();
    await manager._ready;
    return { manager, ...env };
}

test("nointro: theme is lazy, never idle-warmed, but play still loads it", async () => {
    const { manager, idleCallbacks, howls } = await bootManager({
        audio: true,
        disableFeedbackAudio: false,
        audioVolume: 1,
        nointro: true,
        nointroOverride: false,
    });
    const theme = howls.get(sounds.theme.src[0]);
    assert.equal(theme.opts.preload, false, "theme does not preload under nointro");
    let slices = 0;
    while (idleCallbacks.length > 0) {
        idleCallbacks.shift()();
        slices++;
    }
    assert.equal(slices, lazySounds.length, "idle warm-up covers only the lazy table");
    assert.equal(theme.loads, 0, "theme is not idle-warmed under nointro");
    manager.theme.play();
    assert.equal(theme.loads, 1, "stray theme play loads on demand");
});

test("intro: theme preloads as before", async () => {
    const { howls } = await bootManager({
        audio: true,
        disableFeedbackAudio: false,
        audioVolume: 1,
        nointro: false,
        nointroOverride: false,
    });
    assert.equal(howls.get(sounds.theme.src[0]).opts.preload, undefined, "theme preloads for the intro");
});
