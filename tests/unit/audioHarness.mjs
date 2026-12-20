// Shared fake window/document for the audiofx tests: script appends and idle
// callbacks are recorded, never executed. Each importing file registers its
// own afterEach(restoreFakeDom): a hook registered here would only apply to
// the first file that imports this module in a shared test process.
let restoreGlobals;

export function restoreFakeDom() {
    restoreGlobals?.();
    restoreGlobals = undefined;
}

// With { howl: true } a counting Howl/Howler pair is installed up front;
// without it the test installs its own variant on window.Howl.
export function installFakeDom(settings, { howl = false } = {}) {
    const scripts = [];
    const idleCallbacks = [];
    const idleOptions = [];
    const howls = new Map();
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    restoreGlobals = () => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    };
    globalThis.document = {
        createElement: () => ({ remove() {} }),
        head: { appendChild: (script) => scripts.push(script) },
    };
    globalThis.window = {
        settings,
        requestIdleCallback: (fn, opts) => {
            idleCallbacks.push(fn);
            idleOptions.push(opts);
        },
    };
    if (howl) {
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
                this._state = "loading";
            }
            state() {
                return this._state;
            }
            once(event, fn) {
                (this._once[event] ??= []).push(fn);
            }
            play() {
                return true;
            }
        };
        globalThis.window.Howler = { volume: () => {}, ctx: { resume: async () => {} } };
    }
    return { scripts, idleCallbacks, idleOptions, howls };
}
