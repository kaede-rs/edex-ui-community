import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createComponentHarness } from "./componentMount.mjs";
import { waitFor } from "./waitFor.mjs";

let dom;
let bundle;

const harness = createComponentHarness({
    name: "keyboard-fuzzy-finder",
    entry: ({ component }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { keyboardApi } from ${component("keyboardState.ts")};`,
        `export { default as Keyboard } from ${component("Keyboard.svelte")};`,
        `export { default as FuzzyFinder } from ${component("FuzzyFinder.svelte")};`,
    ],
    setup(w) {
        w.shortcuts = [];
        w.term = [{ term: { focus: () => {} }, write: () => {}, writelr: () => {} }];
        w.currentTerm = 0;
        w.audioManager = Object.fromEntries(
            ["stdin", "granted", "denied", "error", "alarm", "info"].map((name) => [name, { play() {} }])
        );
        w.useAppShortcut = () => {};
        w.keyboard = { detach() {}, attach() {} };
        w.settings = { shell: "/bin/bash" };
        w.edexAppInfo = { platform: "linux", resolvedShell: "/bin/bash" };
        w.edex = { fs: { resolvePath: async (base, file) => `${base}/${file}` } };
        w.fsDisp = { cwd: [], dirpath: "/home" };
    },
});

before(
    async () => {
        const ensured = await harness.ensure();
        dom = ensured.dom;
        bundle = ensured.bundle;
    },
    { timeout: 120000 }
);

function keyEvent(key, code) {
    return { key, code, repeat: false, getModifierState: () => false };
}

test("Keyboard findKey resolves basic/shift/special/enter/quote/backslash via the cache", async () => {
    const { mount, unmount, flushSync, Keyboard, keyboardApi } = bundle;
    const target = document.createElement("div");
    document.body.appendChild(target);
    const layout = {
        row_main: [
            { name: "A", cmd: "a", shift_cmd: "A", shift_name: "A" },
            { name: '"', cmd: '"', shift_name: "'" },
            { name: "\\", cmd: "\\", shift_name: "|" },
            { name: "CTRL", cmd: "ESCAPED|-- CTRL: LEFT" },
            { name: "ENTER", cmd: "\r" },
        ],
    };
    const instance = flushSync(() => mount(Keyboard, { target, props: { layout } }));
    try {
        const keys = [...target.querySelectorAll(".keyboard_key")];
        assert.equal(keys.length, 5);
        const active = () => keys.map((el) => el.getAttribute("class"));

        keyboardApi.keydownHandler(keyEvent("a", "KeyA"));
        assert.match(active()[0], /active/, "basic cmd key activates");
        keyboardApi.keydownHandler(keyEvent("A", "KeyA"));
        assert.match(active()[0], /active/, "shift_cmd key activates");
        // Quote and backslash: the old selector path escaped the
        // quote and threw on the backslash.
        keyboardApi.keydownHandler(keyEvent('"', "Quote"));
        assert.match(active()[1], /active/, "quote key activates");
        keyboardApi.keydownHandler(keyEvent("\\", "Backslash"));
        assert.match(active()[2], /active/, "backslash key activates without throwing");
        keyboardApi.keydownHandler(keyEvent("Control", "ControlLeft"));
        assert.match(active()[3], /active/, "special key by code activates");
        keyboardApi.keydownHandler(keyEvent("Enter", "Enter"));
        assert.match(active()[4], /active keyboard_enter/, "enter elements activate");
        // Unknown key: no throw, nothing changes.
        keyboardApi.keydownHandler(keyEvent("F9", "F9"));
    } finally {
        await unmount(instance);
        target.remove();
    }
});

test("Keyboard cache is rebuilt on remount with a new layout", async () => {
    const { mount, unmount, flushSync, Keyboard, keyboardApi } = bundle;
    const target = document.createElement("div");
    document.body.appendChild(target);
    const first = flushSync(() => mount(Keyboard, { target, props: { layout: { row: [{ name: "A", cmd: "a" }] } } }));
    const firstKey = target.querySelector(".keyboard_key");
    keyboardApi.keydownHandler(keyEvent("a", "KeyA"));
    assert.match(firstKey.getAttribute("class"), /active/);
    await unmount(first);

    const second = flushSync(() => mount(Keyboard, { target, props: { layout: { row: [{ name: "B", cmd: "b" }] } } }));
    try {
        const secondKey = target.querySelector(".keyboard_key");
        // Stale "a" entry must not resolve to the new layout's key.
        keyboardApi.keydownHandler(keyEvent("a", "KeyA"));
        assert.doesNotMatch(secondKey.getAttribute("class"), /active/, "old layout key not in cache");
        keyboardApi.keydownHandler(keyEvent("b", "KeyB"));
        assert.match(secondKey.getAttribute("class"), /active/, "new layout key resolves");
    } finally {
        await unmount(second);
        target.remove();
    }
});

test("FuzzyFinder ranks a prefix match past the first five matches ahead of substring matches, capped at five", async () => {
    const { mount, unmount, flushSync, FuzzyFinder } = bundle;
    const cwd = [
        { name: "..", type: "up" },
        { name: "disks", type: "showDisks" },
        { name: "xalpha-one", type: "file" },
        { name: "Alpha-two", type: "file" },
        { name: "beta-alpha", type: "file" },
        { name: "alpha-three", type: "file" },
        { name: "alpha-four", type: "file" },
        { name: "gamma", type: "file" },
        // Sixth match for search("alpha") in cwd order, but a
        // prefix match: collecting every match before ranking
        // must pull it into the five shown, displacing the last
        // substring match (beta-alpha).
        { name: "alpha-late", type: "file" },
    ];
    dom.window.fsDisp = { cwd, dirpath: "/home" };
    const handle = {};
    dom.window.activeFuzzyFinder = handle;
    const target = document.createElement("div");
    document.body.appendChild(target);
    const instance = flushSync(() => mount(FuzzyFinder, { target, props: { handle } }));
    try {
        const labels = () => [...target.querySelectorAll("#fuzzyFinder-results li")].map((li) => li.textContent);
        // Setup search("") takes the first five real files.
        await waitFor(() => labels()[0] === "xalpha-one", "initial fuzzy results");
        handle.search("alpha");
        await waitFor(() => labels()[0] === "Alpha-two", "alpha search results rendered");
        // Prefix matches first (cwd order inside the group, so
        // alpha-late ranks in despite sitting past the first five
        // matches), then substring matches, capped at five rows:
        // beta-alpha falls off, gamma never matched.
        assert.deepEqual(labels(), ["Alpha-two", "alpha-three", "alpha-four", "alpha-late", "xalpha-one"]);
        handle.search("nomatch-xyz");
        await waitFor(() => labels()[0] === "No results", "empty search results rendered");
        assert.deepEqual(labels(), ["No results", "", "", "", ""]);
        assert.equal(
            target.querySelector("li.fuzzyFinderMatchSelected"),
            null,
            "No results placeholder is never selected"
        );
    } finally {
        await unmount(instance);
        target.remove();
        delete dom.window.activeFuzzyFinder;
    }
});

test("FuzzyFinder ArrowUp wraps first->last and ArrowDown wraps last->first", async () => {
    const { mount, unmount, flushSync, FuzzyFinder } = bundle;
    dom.window.fsDisp = {
        cwd: [
            { name: "alpha.txt", type: "file" },
            { name: "beta.txt", type: "file" },
            { name: "gamma.txt", type: "file" },
        ],
        dirpath: "/home",
    };
    const handle = {};
    dom.window.activeFuzzyFinder = handle;
    const target = document.createElement("div");
    document.body.appendChild(target);
    const instance = flushSync(() => mount(FuzzyFinder, { target, props: { handle } }));
    try {
        const input = document.getElementById("fuzzyFinder");
        assert.ok(input, "fuzzy input mounted");
        const selected = () => document.querySelector("li.fuzzyFinderMatchSelected")?.textContent;
        await waitFor(() => selected() === "alpha.txt", "first row selected initially");
        const press = async (key, expected) => {
            input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true }));
            await waitFor(() => selected() === expected, `${key} selects ${expected}`);
        };
        await press("ArrowUp", "gamma.txt");
        await press("ArrowDown", "alpha.txt");
        await press("ArrowDown", "beta.txt");
        await press("ArrowUp", "alpha.txt");
    } finally {
        await unmount(instance);
        target.remove();
        delete dom.window.activeFuzzyFinder;
    }
});
