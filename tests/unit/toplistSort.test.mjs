// Toplist process-list modal sort direction: first click on a
// header sorts descending (▼), second ascending (▲), third clears
// back to the default cpu order. Numeric (PID) and string
// (Name/User/State, localeCompare) columns are both pinned: a
// comparator that inverted only the string branches would pass a
// PID-only test. Separate file so it does not contend with
// rendererStateBehavior's harness.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createComponentHarness } from "./componentMount.mjs";
import { waitFor } from "./waitFor.mjs";

let dom;
let bundle;
let mountInto;
let unmountInto;

const harness = createComponentHarness({
    name: "toplist-sort",
    entry: ({ component }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { Modal } from ${component("modalApi.ts")};`,
        `export { default as Toplist } from ${component("Toplist.svelte")};`,
    ],
    setup(w) {
        w.theme = { r: 1, g: 2, b: 3, colors: { light_black: "#000" }, terminal: {} };
        w.settings = { excludeThreadsFromToplist: false, shell: "/bin/bash" };
        w.edexAppInfo = { platform: "linux", resolvedShell: "/bin/bash" };
        w._escapeHtml = (text) => String(text);
        w.audioManager = Object.fromEntries(
            ["folder", "info", "denied", "error", "alarm", "stdin", "granted"].map((name) => [name, { play() {} }])
        );
        w.keyboard = { detach() {}, attach() {}, container: { dataset: {} } };
        w.currentTerm = 0;
        w.term = { 0: { term: { focus() {} }, cwd: "/home", write() {}, writelr() {} } };
        // Every sortable column distinct per row, and no column's
        // order coincides with another's, so each expected pid
        // sequence pins that column's direction alone:
        //   Name  alpha/beta/gamma        User  carol/alice/bob
        //   State sleeping/running/zombie CPU   30/10/20
        const list = [
            {
                pid: 1,
                name: "alpha",
                user: "carol",
                cpu: 30,
                mem: 1,
                state: "sleeping",
                started: new Date().toISOString(),
            },
            {
                pid: 2,
                name: "beta",
                user: "alice",
                cpu: 10,
                mem: 1,
                state: "running",
                started: new Date().toISOString(),
            },
            { pid: 3, name: "gamma", user: "bob", cpu: 20, mem: 1, state: "zombie", started: new Date().toISOString() },
        ];
        w.si = { processesTop: async () => ({ list }), processes: async () => ({ list }) };
    },
    afterSetup(w, loaded) {
        w.Modal = loaded.Modal;
    },
});

before(
    async () => {
        ({ dom, bundle, mountInto, unmountInto } = await harness.ensure());
    },
    { timeout: 120000 }
);

test("Toplist modal: first header click sorts descending, then ascending, then default", async () => {
    const mounted = mountInto(bundle.Toplist);
    // The click only arms the sort key; the 1s modal poll
    // re-renders. pollWhileVisible runs its fn immediately when
    // the document becomes visible again, so toggling hidden
    // drives that poll now instead of waiting it out per click
    // (the cadence itself is pinned in pollWhileVisible.test).
    const setHidden = (hidden) => {
        Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
    };
    const refreshNow = () => {
        setHidden(true);
        setHidden(false);
    };
    try {
        mounted.instance.processList();
        const pids = () => [...document.querySelectorAll("#processList tr td.pid")].map((td) => td.textContent);
        const header = (title) =>
            [...document.querySelectorAll("#processContainer .header")].find(
                (el) => el.textContent.replace(/[▲▼]/g, "") === title
            );
        const clickAndExpect = async (title, mark, expected, label) => {
            const el = header(title);
            assert.ok(el, `${title} header exists`);
            el.click();
            assert.equal(el.textContent, `${title}${mark}`, `${label}: header mark`);
            await waitFor(
                () => {
                    refreshNow();
                    return pids().join() === expected;
                },
                `${label}: rows ${expected}`,
                5000
            );
        };
        // Default order is cpu descending, distinct from both PID orders.
        await waitFor(() => pids().join() === "1,3,2", "default cpu order rendered", 5000);
        await clickAndExpect("PID", "▼", "3,2,1", "first PID click sorts descending");
        await clickAndExpect("PID", "▲", "1,2,3", "second PID click sorts ascending");
        await clickAndExpect("PID", "", "1,3,2", "third PID click restores default cpu order");
        // String columns: a fresh header starts descending again.
        await clickAndExpect("Name", "▼", "3,2,1", "first Name click sorts descending");
        await clickAndExpect("Name", "▲", "1,2,3", "second Name click sorts ascending");
        await clickAndExpect("User", "▼", "1,3,2", "first User click sorts descending");
        await clickAndExpect("User", "▲", "2,3,1", "second User click sorts ascending");
        await clickAndExpect("State", "▼", "3,1,2", "first State click sorts descending");
        await clickAndExpect("State", "▲", "2,1,3", "second State click sorts ascending");
    } finally {
        setHidden(false);
        for (const modal of Object.values(dom.window.modals)) modal.close();
        await waitFor(() => Object.keys(dom.window.modals).length === 0, "modals removed");
        await unmountInto(mounted);
    }
});
