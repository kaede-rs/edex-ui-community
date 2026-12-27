// Toplist process-list modal sort direction: first click on a
// header sorts descending (▼), second ascending (▲), third clears
// back to the default cpu order. Separate file so it does not
// contend with rendererStateBehavior's harness.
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
        const list = [
            { pid: 1, name: "alpha", user: "u", cpu: 30, mem: 1, state: "running", started: new Date().toISOString() },
            { pid: 2, name: "beta", user: "u", cpu: 10, mem: 1, state: "running", started: new Date().toISOString() },
            { pid: 3, name: "gamma", user: "u", cpu: 20, mem: 1, state: "running", started: new Date().toISOString() },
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
    try {
        mounted.instance.processList();
        const pids = () => [...document.querySelectorAll("#processList tr td.pid")].map((td) => td.textContent);
        // Default order is cpu descending, distinct from both PID orders.
        await waitFor(() => pids().join() === "1,3,2", "default cpu order rendered", 5000);
        const pidHeader = [...document.querySelectorAll("#processContainer .header")].find(
            (header) => header.textContent.replace(/[▲▼]/g, "") === "PID"
        );
        assert.ok(pidHeader, "PID header exists");
        // The click only arms the sort key; the 1s modal poll
        // re-renders, so each direction is awaited, not slept.
        pidHeader.click();
        assert.equal(pidHeader.textContent, "PID▼", "first click marks descending");
        await waitFor(() => pids().join() === "3,2,1", "first click sorts PID descending", 5000);
        pidHeader.click();
        assert.equal(pidHeader.textContent, "PID▲", "second click marks ascending");
        await waitFor(() => pids().join() === "1,2,3", "second click sorts PID ascending", 5000);
        pidHeader.click();
        assert.equal(pidHeader.textContent, "PID", "third click clears the sort mark");
        await waitFor(() => pids().join() === "1,3,2", "third click restores default cpu order", 5000);
    } finally {
        for (const modal of Object.values(dom.window.modals)) modal.close();
        await waitFor(() => Object.keys(dom.window.modals).length === 0, "modals removed");
        await unmountInto(mounted);
    }
});
