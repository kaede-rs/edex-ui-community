// useAppShortcut ready guards + shell-trigger dispatch: during the intro term/fsDisp/mods/keyboard do not
// exist yet, and a global shortcut must be dropped (false), never throw.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createOpenFuzzyFinder, createUseAppShortcut, handleShortcutTrigger } from "../../src/renderer/appShortcut.ts";
import { APP_SHORTCUT_ACTIONS } from "../../src/lib/shortcutsPolicy.ts";

function withWindow(fake, run) {
    const previous = globalThis.window;
    globalThis.window = fake;
    return Promise.resolve()
        .then(run)
        .finally(() => {
            if (previous === undefined) delete globalThis.window;
            else globalThis.window = previous;
        });
}

test("useAppShortcut: every action returns false (no throw) before term/fsDisp/mods exist", async () => {
    let fuzzyOpened = 0;
    const useAppShortcut = createUseAppShortcut({
        openFuzzyFinder: async () => fuzzyOpened++,
    });
    // Intro window: only currentTerm is set; no term, fsDisp,
    // mods, keyboard, shortcuts, edex or location yet.
    await withWindow({ currentTerm: 0 }, async () => {
        for (const action of APP_SHORTCUT_ACTIONS) {
            assert.equal(await useAppShortcut(action), false, action);
        }
        assert.equal(await useAppShortcut("NOPE"), false, "unknown action");
    });
    assert.equal(fuzzyOpened, 0);
});

test("useAppShortcut: partial readiness only unlocks its own actions", async () => {
    const calls = [];
    const useAppShortcut = createUseAppShortcut({ openFuzzyFinder: async () => calls.push("fuzzy") });
    await withWindow(
        {
            currentTerm: 0,
            term: { 0: { clipboard: { copy: () => calls.push("copy"), paste: () => calls.push("paste") } } },
            // fsDisp/mods/keyboard still missing.
            openSettings: () => calls.push("settings"),
            openShortcutsHelp: () => calls.push("shortcuts"),
            focusShellTab: (i) => calls.push(`tab${i}`),
        },
        async () => {
            assert.equal(await useAppShortcut("COPY"), true);
            assert.equal(await useAppShortcut("PASTE"), true);
            assert.equal(await useAppShortcut("NEXT_TAB"), false, "tab needs fsDisp+audioManager");
            assert.equal(await useAppShortcut("SETTINGS"), false, "settings needs mods.netstat");
            assert.equal(await useAppShortcut("SHORTCUTS"), false, "shortcuts list not loaded");
            assert.equal(await useAppShortcut("FUZZY_SEARCH"), false, "fuzzy needs fsDisp");
            assert.equal(await useAppShortcut("FS_LIST_VIEW"), false);
            assert.equal(await useAppShortcut("KB_PASSMODE"), false);
        }
    );
    assert.deepEqual(calls, ["copy", "paste"]);
});

test("useAppShortcut: ready actions dispatch as before", async () => {
    const calls = [];
    const useAppShortcut = createUseAppShortcut({ openFuzzyFinder: async () => calls.push("fuzzy") });
    await withWindow(
        {
            currentTerm: 1,
            term: {
                0: { clipboard: { copy() {}, paste() {} } },
                1: { clipboard: { copy: () => calls.push("copy"), paste() {} } },
                2: { clipboard: { copy() {}, paste() {} } },
            },
            fsDisp: {
                toggleFsListView: () => calls.push("listview"),
                toggleHideDotfiles: () => calls.push("dotfiles"),
            },
            audioManager: {},
            mods: { netstat: {} },
            shortcuts: [],
            keyboard: { container: {}, togglePasswordMode: () => calls.push("passmode") },
            openSettings: () => calls.push("settings"),
            openShortcutsHelp: () => calls.push("shortcuts"),
            focusShellTab: (i) => calls.push(`tab${i}`),
            edex: { window: { toggleDevTools: async () => calls.push("devtools") } },
            location: { reload: () => calls.push("reload") },
        },
        async () => {
            for (const action of APP_SHORTCUT_ACTIONS) {
                assert.equal(await useAppShortcut(action), true, action);
            }
        }
    );
    assert.deepEqual(calls, [
        "copy",
        "tab2",
        "tab0",
        "tab0",
        "tab1",
        "tab2",
        "tab3",
        "tab4",
        "settings",
        "shortcuts",
        "fuzzy",
        "listview",
        "dotfiles",
        "passmode",
        "devtools",
        "reload",
    ]);
});

test("shell trigger: dropped without a terminal, written with linebreak flag otherwise", async () => {
    const appActions = [];
    const useAppShortcut = async (action) => appActions.push(action);
    await withWindow({ currentTerm: 0 }, async () => {
        // No term yet: must not throw.
        handleShortcutTrigger({ type: "shell", action: "ls", trigger: "ctrl+l" }, useAppShortcut);
        handleShortcutTrigger({ type: "app", action: "COPY", trigger: "ctrl+c" }, useAppShortcut);
        handleShortcutTrigger({ type: "bogus", action: "x", trigger: "ctrl+x" }, useAppShortcut);
    });
    assert.deepEqual(appActions, ["COPY"]);

    const writes = [];
    await withWindow(
        {
            currentTerm: 0,
            term: { 0: { write: (s) => writes.push(["write", s]), writelr: (s) => writes.push(["writelr", s]) } },
        },
        async () => {
            handleShortcutTrigger({ type: "shell", action: "ls", trigger: "a" }, useAppShortcut);
            handleShortcutTrigger({ type: "shell", action: "pwd", linebreak: true, trigger: "b" }, useAppShortcut);
        }
    );
    assert.deepEqual(writes, [
        ["write", "ls"],
        ["writelr", "pwd"],
    ]);
});

test("COPY/PASTE: a truthy non-handle term slot is dropped, never thrown on", async () => {
    const useAppShortcut = createUseAppShortcut({ openFuzzyFinder: async () => {} });
    for (const term of [{}, { clipboard: {} }, { clipboard: { copy: () => {} } }, "term", 42]) {
        await withWindow({ currentTerm: 0, term: { 0: term } }, async () => {
            assert.equal(await useAppShortcut("COPY"), false, JSON.stringify(term));
            assert.equal(await useAppShortcut("PASTE"), false, JSON.stringify(term));
        });
    }
});

test("openFuzzyFinder: double-press during chunk load mounts once, claim held until close", async () => {
    await withWindow({ currentTerm: 0 }, async () => {
        let releaseLoad;
        let loads = 0;
        let mounts = 0;
        let mounted = false;
        const open = createOpenFuzzyFinder({
            load: () => {
                loads++;
                return new Promise((resolve) => {
                    releaseLoad = () => resolve("FuzzyFinder");
                });
            },
            mount: (component, handle) => {
                mounts++;
                assert.equal(component, "FuzzyFinder");
                assert.equal(globalThis.window.activeFuzzyFinder, handle, "handle claimed before mount");
                handle.submit = async () => {};
                mounted = true;
            },
            isMounted: () => mounted,
        });
        const first = open();
        const second = open(); // double-press inside the load window
        releaseLoad();
        await Promise.all([first, second]);
        assert.equal(loads, 1, "one chunk load");
        assert.equal(mounts, 1, "one mount");
        // Still open: another press is a no-op, handle not overwritten.
        const claimed = globalThis.window.activeFuzzyFinder;
        await open();
        assert.equal(mounts, 1);
        assert.equal(globalThis.window.activeFuzzyFinder, claimed);
        // Modal close deletes the claim; reopening works.
        delete globalThis.window.activeFuzzyFinder;
        mounted = false;
        const third = open();
        releaseLoad();
        await third;
        assert.equal(mounts, 2, "reopen after close mounts again");
    });
});

test("openFuzzyFinder: blocked mount and load failure release the claim", async () => {
    await withWindow({ currentTerm: 0 }, async () => {
        let mounts = 0;
        const blocked = createOpenFuzzyFinder({
            load: async () => "FuzzyFinder",
            mount: () => mounts++,
            isMounted: () => false, // settings editor was open: component rendered nothing
        });
        await blocked();
        assert.equal(mounts, 1);
        assert.equal(globalThis.window.activeFuzzyFinder, undefined, "blocked claim released");
        await blocked();
        assert.equal(mounts, 2, "next press retries instead of staying claimed");

        const failing = createOpenFuzzyFinder({
            load: async () => {
                throw new Error("chunk failed");
            },
            mount: () => mounts++,
            isMounted: () => false,
        });
        await assert.rejects(failing(), /chunk failed/);
        assert.equal(globalThis.window.activeFuzzyFinder, undefined, "failed claim released");
    });
});
