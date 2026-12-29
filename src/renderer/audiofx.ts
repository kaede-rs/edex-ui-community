import { loadScriptOnce } from "../lib/lazyAssetLoader.js";

type SoundLike = { play: () => boolean; _isStub?: boolean };
type HowlInstance = SoundLike & {
    load: () => void;
    state: () => string;
    once?: (event: string, fn: () => void) => void;
    // Howler's pre-load action queue (private; no public clear).
    _queue?: unknown[];
};

// Intro-preloaded sounds (first play must not fetch+decode): feedback (~250KB), theme 530KB
// (intro only; see installSounds for the nointro split), expand 228KB, panels 95KB, keyboard
// 218KB (typing starts during intro; idle preload cannot beat the nointro path). The rest
// (~1.1MB, incl. denied: modal-close only) are preload:false, loading on first play/idle —
// preload:false alone stays silent forever (Howler play() only queues, never loads), so the
// wrapper calls load() before play(). This table is the single source; lazySounds derives.
export const sounds = {
    stdout: { src: ["assets/audio/stdout.wav"], volume: 0.4 },
    stdin: { src: ["assets/audio/stdin.wav"], volume: 0.4 },
    folder: { src: ["assets/audio/folder.wav"] },
    granted: { src: ["assets/audio/granted.wav"] },
    keyboard: { src: ["assets/audio/keyboard.wav"] },
    theme: { src: ["assets/audio/theme.wav"] },
    expand: { src: ["assets/audio/expand.wav"] },
    panels: { src: ["assets/audio/panels.wav"] },
    scan: { src: ["assets/audio/scan.wav"], preload: false },
    denied: { src: ["assets/audio/denied.wav"], preload: false },
    info: { src: ["assets/audio/info.wav"], preload: false },
    alarm: { src: ["assets/audio/alarm.wav"], preload: false },
    error: { src: ["assets/audio/error.wav"], preload: false },
};

export const lazySounds: string[] = Object.entries(sounds)
    .filter(([, opts]) => "preload" in opts && opts.preload === false)
    .map(([name]) => name);
const lazy = new Set<string>(lazySounds);

// One queued play at a time: shared by the pre-howler stub (replay once on load) and the
// wrapper (Howler holds one queued entry while unloaded), so neither piles up plays.
function createPlayGate(): { tryHold: () => boolean; release: () => void } {
    let held = false;
    return {
        tryHold: () => {
            if (held) return false;
            held = true;
            return true;
        },
        release: () => {
            held = false;
        },
    };
}

const MAX_LOAD_FAILURES = 3;

// Every sound goes through the wrapper. Lazy: first play/idle starts load (Howler play()
// alone only queues). A failed load must neither latch nor accumulate queue entries:
// howler 2.2.4 leaves state "loading" on HTTP/decode error (only unload() resets) and
// keeps every play() queued, so unguarded plays pile up and would all fire if a retry
// succeeded. Wrapper coalesces plays while unloaded to the one queued entry Howler holds
// (gate; loaderror discards the queue and frees it), retries load() on next play
// after loaderror, gives up after MAX_LOAD_FAILURES (drop silently).
export function createSoundWrapper(howl: HowlInstance, isLazy: boolean): SoundLike & { ensureLoaded: () => void } {
    let loadStarted = !isLazy;
    let loadFailed = false;
    let failures = 0;
    const queueGate = createPlayGate();
    // Armed per event: creation arm covers first load; ensureLoaded re-arms only the
    // handler the last attempt consumed (loaderror leaves the load handler pending;
    // re-arming it would double-count the next failure).
    let loadArmed = false;
    let errorArmed = false;
    const armLoadHandlers = (): void => {
        if (!loadArmed) {
            loadArmed = true;
            howl.once?.("load", () => {
                loadArmed = false;
                failures = 0;
                queueGate.release();
            });
        }
        if (!errorArmed) {
            errorArmed = true;
            howl.once?.("loaderror", () => {
                errorArmed = false;
                loadStarted = false;
                loadFailed = true;
                failures++;
                // Discard the queued play and free the gate: Howler keeps the
                // queue across loaderror (unload() leaves it too), so a later
                // retry succeeding would fire the stale play unprompted, and
                // the held gate would swallow the next real play.
                if (Array.isArray(howl._queue)) howl._queue.length = 0;
                queueGate.release();
            });
        }
    };
    armLoadHandlers();
    const ensureLoaded = (): void => {
        if (failures >= MAX_LOAD_FAILURES) return;
        if (loadStarted && howl.state() === "unloaded") loadStarted = false;
        if (!loadStarted && (loadFailed || howl.state() === "unloaded")) {
            loadStarted = true;
            loadFailed = false;
            armLoadHandlers();
            howl.load();
        }
    };
    return {
        ensureLoaded,
        play: () => {
            if (failures >= MAX_LOAD_FAILURES) return true;
            ensureLoaded();
            if (howl.state() !== "loaded" && !queueGate.tryHold()) return true;
            return howl.play();
        },
    };
}

// Warm lazy sounds at idle, strictly one per idle slice (next scheduled from previous),
// so one idle period never starts every fetch+decode at once. No rIC timeout: it forces
// the ~1MB fetch+decode even while busy, exactly what lazy loading avoids; first play
// loads on demand (scan included: globe init queues through the wrapper if unwarmed).
// No-rIC fallback is a long delay for the same reason.
function scheduleIdleLoads(idleLoaders: Array<() => void>): void {
    const scheduleIdle = (fn: () => void): void => {
        if (typeof window.requestIdleCallback === "function") {
            window.requestIdleCallback(fn);
        } else {
            setTimeout(fn, 30000);
        }
    };
    let nextIdle = 0;
    const loadNextAtIdle = (): void => {
        const load = idleLoaders[nextIdle++];
        if (!load) return;
        scheduleIdle(() => {
            load();
            loadNextAtIdle();
        });
    };
    loadNextAtIdle();
}

const FEEDBACK_ONLY = new Set(["stdout", "stdin", "folder", "granted"]);

function installSounds(manager: AudioManager, feedback: boolean, nointro: boolean): void {
    const { Howl, Howler } = window;
    const idleLoaders: Array<() => void> = [];
    for (const [name, opts] of Object.entries(sounds)) {
        if (FEEDBACK_ONLY.has(name) && !feedback) continue;
        // theme only plays on the intro title screen: under nointro it must not
        // fetch+decode 530KB at all, so it goes lazy and stays out of the idle
        // warm-up (a stray play still loads through the wrapper).
        const themeSkipped = name === "theme" && nointro;
        const isLazy = lazy.has(name) || themeSkipped;
        const howl = new Howl(isLazy ? { ...opts, preload: false } : opts) as HowlInstance;
        const wrapper = createSoundWrapper(howl, isLazy);
        if (isLazy && !themeSkipped) idleLoaders.push(wrapper.ensureLoaded);
        manager[name] = wrapper;
    }
    Howler.volume(window.settings.audioVolume);
    // Belt to the autoplay flag's braces: if the context still starts suspended,
    // resume now; Howler's unlock listeners cover the first real gesture.
    // A rejected resume (still locked) is covered by Howler's
    // unlock listeners on the first gesture; nothing to do here.
    void Howler.ctx?.resume?.().catch(() => {});
    scheduleIdleLoads(idleLoaders);
}

export class AudioManager {
    // Sound stubs / Howl wrappers are attached by name at runtime.
    [key: string]: SoundLike | Promise<void>;
    declare _ready: Promise<void>;

    constructor() {
        // howler (~106KB) loads lazily, not blocking first paint; sounds are stubs
        // until it arrives and play() during the boot log queues onto the load
        // promise. Audio disabled: never loaded, stubs stay silent no-ops. Only
        // play() is used by callers. Settings (incl. nointro) are settled by boot()
        // before construction, so the preload split is decided here.
        const enabled = window.settings.audio === true;
        const feedback = window.settings.disableFeedbackAudio === false;
        const nointro = window.settings.nointro === true || window.settings.nointroOverride === true;
        // A failed howler load retries on the next play (the loader
        // evicts failures), capped so a missing bundle does not
        // re-fetch on every keystroke sound all session.
        let loadAttempts = 0;
        let loadFailed = false;
        const startLoad = (): void => {
            loadAttempts++;
            loadFailed = false;
            this._ready = loadScriptOnce("node_modules/howler/dist/howler.js")
                .then(() => installSounds(this, feedback, nointro))
                .catch(() => {
                    // No audio library yet: stubs stay silent; the
                    // next play retries while attempts remain.
                    loadFailed = true;
                });
        };
        this._ready = Promise.resolve();
        if (enabled) startLoad();
        for (const name of Object.keys(sounds)) {
            // Coalesce plays queued while howler loads to one replay per sound:
            // typing through the boot log would otherwise fire every queued
            // keystroke sound at once on load.
            const stubGate = createPlayGate();
            this[name] = {
                play: () => {
                    if (loadFailed && loadAttempts < MAX_LOAD_FAILURES) startLoad();
                    if (!stubGate.tryHold()) return true;
                    this._ready.then(() => {
                        stubGate.release();
                        const real = this[name] as SoundLike;
                        if (real && typeof real.play === "function" && !real._isStub) real.play();
                    });
                    return true;
                },
                _isStub: true,
            };
        }
        return new Proxy(this, {
            get: (target, sound) => {
                if (sound in target) {
                    return target[sound as string];
                } else {
                    return {
                        play: () => {
                            return true;
                        },
                    };
                }
            },
        });
    }
}
