// Keyboard boot: window.keyboard must be keyboardApi from module load even with the #keyboard placeholder present
// (named access would expose the section), broken shortcuts/layout keys are skipped, passwordMode syncs at setup.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createComponentHarness } from "./componentMount.mjs";

let dom;
let placeholder;
let mount;
let unmount;
let flushSync;
let Keyboard;
let keyboardApi;
let isUsableKeyboardLayout;
const appShortcuts = [];

const harness = createComponentHarness({
    name: "keyboard-boot",
    entry: ({ component, src }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { keyboardApi } from ${component("keyboardState.ts")};`,
        `export { isUsableKeyboardLayout } from ${src("src/renderer/keyboard.ts")};`,
        `export { default as Keyboard } from ${component("Keyboard.svelte")};`,
    ],
    setup(w) {
        // Broken entries first: non-string trigger, unknown modifier,
        // duplicated modifier, modifier-only, empty key, non-object.
        w.shortcuts = [
            { trigger: 42, type: "app", action: "COPY", enabled: true },
            { trigger: "Ctrl+Meta+T", type: "app", action: "COPY", enabled: true },
            { trigger: "Ctrl+Ctrl+T", type: "app", action: "COPY", enabled: true },
            { trigger: "Ctrl", type: "app", action: "COPY", enabled: true },
            { trigger: "Ctrl+", type: "app", action: "COPY", enabled: true },
            null,
            { trigger: "Ctrl+Alt+T", type: "app", action: "TAB_1", enabled: true },
            // Hand-edited lowercase/mixed-case modifiers normalise.
            { trigger: "ctrl+ALT+u", type: "app", action: "TAB_2", enabled: true },
            // Duplicate after normalisation: skipped, never dispatches.
            { trigger: "Ctrl+ctrl+v", type: "app", action: "TAB_3", enabled: true },
        ];
        w.term = [{ term: { focus: () => {} }, write: () => {}, writelr: () => {} }];
        w.currentTerm = 0;
        w.audioManager = { stdin: { play: () => {} }, granted: { play: () => {} } };
        w.useAppShortcut = (action) => appShortcuts.push(action);

        // The placeholder shell section exists before keyboard.ts loads.
        // eslint-disable-next-line no-restricted-syntax -- static test fixture markup
        document.body.innerHTML = `<section id="keyboard" style="opacity:0; width: 0px; overflow: hidden;"></section>`;
        placeholder = document.getElementById("keyboard");
        assert.equal(w.keyboard, placeholder, "named access exposes the placeholder before the fix loads");
        assert.equal(w.passwordMode, undefined);
    },
});

// Explicit timeout: the bundle build is the slow step and must
// not trip a default hook timeout under full-suite load.
before(
    async () => {
        const ensured = await harness.ensure();
        dom = ensured.dom;
        ({ mount, unmount, flushSync, Keyboard, keyboardApi, isUsableKeyboardLayout } = ensured.bundle);
    },
    { timeout: 120000 }
);

test("window.keyboard is keyboardApi at module load, stubs are safe pre-mount", () => {
    assert.equal(dom.window.keyboard, keyboardApi);
    // Initialized with the section dataset default at module
    // load (was undefined before load, asserted in setup),
    // so TerminalClient's stdout-audio gate is open pre-mount.
    assert.equal(dom.window.passwordMode, "false");
    assert.notEqual(dom.window.keyboard, placeholder);
    for (const name of ["keydownHandler", "detach", "attach", "togglePasswordMode", "pressKey"]) {
        assert.equal(typeof keyboardApi[name], "function", `${name} is a function`);
    }
    assert.doesNotThrow(() => dom.window.keyboard.keydownHandler({}));
    assert.doesNotThrow(() => dom.window.keyboard.detach());
    assert.equal(keyboardApi.linkedToTerm, false);
    assert.doesNotThrow(() => dom.window.keyboard.attach());
    assert.equal(keyboardApi.linkedToTerm, true);
    assert.equal(dom.window.keyboard.togglePasswordMode(), "false");
});

test("isUsableKeyboardLayout rejects wholly broken layouts, keeps partial ones", () => {
    assert.equal(isUsableKeyboardLayout({ row: [{ name: "A", cmd: "a" }] }), true);
    assert.equal(isUsableKeyboardLayout({ row: [{ name: "A", cmd: "a" }, { name: 1 }] }), true);
    assert.equal(isUsableKeyboardLayout({ row: [{ name: "A", cmd: "a", shift_name: "A" }] }), true);
    // Keyboard.svelte drops a key with any non-string field, so
    // a layout whose only key has a numeric width renders zero
    // keys and must fall back, not count as usable.
    assert.equal(isUsableKeyboardLayout({ row: [{ name: "A", cmd: "a", width: 2 }] }), false);
    assert.equal(
        isUsableKeyboardLayout({
            row: [
                { name: "A", cmd: "a", width: 2 },
                { name: "B", cmd: "b" },
            ],
        }),
        true,
        "one renderable key among broken ones is usable"
    );
    for (const bad of [
        null,
        undefined,
        "en-US",
        [],
        {},
        { row: "nope" },
        { row: [] },
        { row: [{ name: 1, cmd: "a" }] },
        { row: [{ name: "A" }] },
        { row: [{ cmd: "a" }] },
        { row: [{}] },
        { row: [{ name: "A", cmd: "a", alt_name: null }] },
    ]) {
        assert.equal(isUsableKeyboardLayout(bad), false, JSON.stringify(bad));
    }
});

test("mount skips broken shortcuts/layout keys, syncs passwordMode, valid shortcut dispatches", async () => {
    const target = document.createElement("div");
    document.body.appendChild(target);
    const layout = {
        row_main: [
            { name: "T", cmd: "t" },
            { name: 7, cmd: "x" },
            { name: "BROKEN", cmd: "b", width: 2 },
            null,
            "nope",
        ],
        row_broken: "not-an-array",
    };
    const instance = flushSync(() => mount(Keyboard, { target, props: { layout } }));

    const keys = target.querySelectorAll(".keyboard_key");
    assert.equal(keys.length, 1, "only the valid key renders");
    assert.equal(keys[0].querySelector("span.kb-label.kb-main").textContent, "T");
    assert.equal(keys[0].querySelector("h1"), null, "key labels are spans, not headings");

    // stdout-audio gate: synced from the dataset at setup, and
    // togglePasswordMode keeps window and dataset in step.
    assert.equal(dom.window.passwordMode, "false");
    assert.equal(keyboardApi.togglePasswordMode(), "true");
    assert.equal(dom.window.passwordMode, "true");
    assert.equal(keyboardApi.container.dataset.passwordMode, "true");
    assert.equal(keyboardApi.togglePasswordMode(), "false");
    assert.equal(dom.window.passwordMode, "false");

    // The one valid shortcut survived the broken entries.
    keyboardApi.container.dataset.isCtrlOn = "true";
    keyboardApi.container.dataset.isAltOn = "true";
    const keyEl = document.createElement("div");
    keyEl.dataset.cmd = "t";
    keyboardApi.pressKey(keyEl);
    assert.deepEqual(appShortcuts, ["TAB_1"]);

    // Lowercase "ctrl+ALT+u" normalised to the CtrlAlt category.
    keyEl.dataset.cmd = "u";
    keyboardApi.pressKey(keyEl);
    assert.deepEqual(appShortcuts, ["TAB_1", "TAB_2"]);

    // "Ctrl+ctrl+v" is a duplicate modifier after
    // normalisation and was skipped at mount.
    keyboardApi.container.dataset.isAltOn = "false";
    keyEl.dataset.cmd = "v";
    keyboardApi.pressKey(keyEl);
    assert.deepEqual(appShortcuts, ["TAB_1", "TAB_2"], "normalised-duplicate shortcut does not dispatch");

    await unmount(instance);
    target.remove();
});

test("mount with a wholly invalid layout does not throw", async () => {
    const target = document.createElement("div");
    document.body.appendChild(target);
    const instance = flushSync(() => mount(Keyboard, { target, props: { layout: { row: "nope" } } }));
    assert.ok(target.querySelector("section#keyboard"));
    assert.equal(target.querySelectorAll(".keyboard_key").length, 0);
    await unmount(instance);
    target.remove();
});
