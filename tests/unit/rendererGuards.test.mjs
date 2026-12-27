// Renderer guard rails: pre-publish boot handlers, error-modal
// cap/dedupe, modal focus trap/restore, filesystem roving
// tabindex keyboard access, update-check opt-out, Netstat
// geo.ready rejection.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createComponentHarness, stubEscapeHtml } from "./componentMount.mjs";
import { attachFilesystem } from "./filesystemHarness.mjs";
import { waitFor } from "./waitFor.mjs";

let dom;
let bundle;
let mountInto;
let unmountInto;
const harness = createComponentHarness({
    name: "renderer-guards",
    stubLazyScripts: true,
    entry: ({ component, src }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { Modal } from ${component("modalApi.ts")};`,
        `export { FilesystemState } from ${component("filesystemState.ts")};`,
        `export { default as Netstat } from ${component("Netstat.svelte")};`,
        `export { UpdateChecker } from ${src("src/renderer/updateChecker.ts")};`,
        `export { initGraphicalErrorHandling } from ${src("src/renderer/boot.ts")};`,
    ],
    setup(w) {
        Object.defineProperty(w.document, "fonts", { value: { ready: Promise.resolve() }, configurable: true });
        w.theme = { r: 1, g: 2, b: 3, colors: { light_black: "#000" }, terminal: {} };
        w.settings = {
            hideDotfiles: false,
            fsListView: false,
            termFontSize: 15,
            allowWindowed: true,
            shell: "bash",
            cwd: "/home",
        };
        w.mods = {};
        w.edexAppInfo = { platform: "linux", resolvedShell: "bash" };
        w.edexPaths = { userData: "/data", themesDir: "/data/themes", keyboardsDir: "/data/keyboards" };
        stubEscapeHtml(w);
        w.passwordMode = "true";
        w.audioManager = Object.fromEntries(
            ["folder", "info", "denied", "error", "alarm", "stdout"].map((name) => [name, { play() {} }])
        );
        w.keyboard = { detach() {}, attach() {}, container: { dataset: {} } };
        w.currentTerm = 0;
        w.__writelr = [];
        w.term = {
            0: {
                term: { focus() {} },
                cwd: "/home",
                writelr: (cmd) => w.__writelr.push(cmd),
                write() {},
            },
        };
        w.si = { fsSize: async () => [], blockDevices: async () => [], networkInterfaces: async () => [] };
        w.__registerAllCalls = 0;
        w.__updateChecks = 0;
        w.edex = {
            app: { getAppInfo: async () => ({ terminalPort: 3000 }), focus() {} },
            assets: {
                getIcons: async (names) =>
                    Object.fromEntries(names.map((name) => [name, { width: 24, height: 24, svg: "<path/>" }])),
                matchIcons: async (names) => names.map(() => ""),
            },
            fs: { unwatch() {}, watchDir() {} },
            terminal: {},
            log: { log() {} },
            shell: { openExternal: async () => {}, openPath: async () => {} },
            update: {
                checkForUpdate: async () => {
                    w.__updateChecks++;
                    return { status: "latest" };
                },
            },
            geo: {
                ready: async () => {
                    throw new Error("geo db unavailable");
                },
                lookup: async () => null,
            },
            net: { getExternalIp: async () => "203.0.113.1", ping: async () => 1 },
            sysinfo: { onUpdate() {}, subscribe() {}, setActive() {} },
            shortcuts: {
                onTrigger() {},
                unregisterAll() {},
                registerAll: async () => {
                    w.__registerAllCalls++;
                    return { registered: [], failed: [] };
                },
            },
            window: {
                onResize: (fn) => {
                    w.__onResize = fn;
                },
                onLeaveFullscreen() {},
                toggleFullscreen: async () => false,
            },
            clipboard: { readText: async () => "", writeText: async () => {} },
        };
    },
});

before(
    async () => {
        ({ dom, bundle, mountInto, unmountInto } = await harness.ensure());
    },
    { timeout: 120000 }
);

async function closeAllModals() {
    for (const modal of Object.values(dom.window.modals)) modal.close();
    await waitFor(() => Object.keys(dom.window.modals).length === 0, "modals closed and removed");
}

test("boot guards: F11/resize/focus before settings+shortcuts publish do not throw or latch", async () => {
    const w = dom.window;
    const settings = w.settings;
    delete w.settings;
    delete w.shortcuts;
    try {
        const f11 = new w.KeyboardEvent("keydown", { key: "F11", cancelable: true, bubbles: true });
        document.dispatchEvent(f11);
        assert.equal(f11.defaultPrevented, true, "F11 blocked until allowWindowed is known");
        w.__onResize();
        w.dispatchEvent(new w.Event("focus"));
        assert.deepEqual(await w.registerKeyboardShortcuts(), []);
        assert.equal(w.__registerAllCalls, 0, "registerAll(undefined) never attempted");
    } finally {
        w.settings = settings;
        w.shortcuts = [];
    }
    await w.registerKeyboardShortcuts();
    assert.equal(w.__registerAllCalls, 1, "registration works once shortcuts are published");
});

test("error modals: identical errors aggregate, simultaneous cap, close removes entry", async () => {
    const w = dom.window;
    bundle.initGraphicalErrorHandling();
    assert.deepEqual(w.edexErrorsModals, []);
    for (let i = 0; i < 3; i++) w.onerror("boom", "views://x", 1, 2, new Error("boom"));
    assert.equal(w.edexErrorsModals.length, 1, "same error aggregates into one modal");
    const first = w.edexErrorsModals[0];
    assert.match(document.getElementById(`modal_${first.id}`).querySelector("h5").textContent, /\(x3\)/);
    for (let i = 0; i < 5; i++) w.onerror(`err${i}`, "views://x", i, 1, new Error(`err${i}`));
    assert.equal(w.edexErrorsModals.length, 3, "simultaneous error modals capped at 3");
    first.close();
    assert.equal(w.edexErrorsModals.length, 2, "close removes the entry at once");
    w.onerror("fresh", "views://x", 9, 9, new Error("fresh"));
    assert.equal(w.edexErrorsModals.length, 3, "a freed slot accepts a new error");
    await closeAllModals();
    assert.deepEqual(w.edexErrorsModals, [], "no leak after all close");
});

test("Modal focus: first control focused, Tab wraps inside, close restores previous focus", async () => {
    const opener = document.createElement("button");
    opener.textContent = "open";
    document.body.appendChild(opener);
    opener.focus();
    const modal = new bundle.Modal({
        type: "custom",
        title: "t",
        html: `<input id="guard-input" type="text">`,
        buttons: [{ label: "Act", action() {} }],
    });
    const modalEl = document.getElementById(`modal_${modal.id}`);
    const input = modalEl.querySelector("#guard-input");
    const buttons = [...modalEl.querySelectorAll("button")];
    assert.equal(document.activeElement, input, "first control in DOM order gets focus");
    const last = buttons[buttons.length - 1];
    last.focus();
    last.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    assert.equal(document.activeElement, input, "Tab on last control wraps to first");
    input.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })
    );
    assert.equal(document.activeElement, last, "Shift+Tab on first control wraps to last");
    modal.close();
    assert.equal(document.activeElement, opener, "close restores focus to the opener");
    // Non-blocking modals (Toplist) opt out: no focus move at
    // open, no restore at close.
    const passive = new bundle.Modal({ type: "custom", title: "p", html: "", focus: false });
    assert.equal(document.activeElement, opener, "focus:false does not steal focus");
    passive.close();
    assert.equal(document.activeElement, opener, "focus:false does not restore either");
    opener.remove();
    await closeAllModals();
});

test("filesystem rows: roving tabindex, arrows skip hidden, Enter/Space use click dispatch", async () => {
    const w = dom.window;
    const state = attachFilesystem(bundle);
    w.settings.hideDotfiles = true;
    const listing = [
        { name: "Show disks", type: "showDisks" },
        { name: ".hidden", path: "/home/.hidden", type: "file", category: "file", hidden: true },
        { name: "docs", path: "/home/docs", type: "dir", category: "dir", hidden: false },
        { name: "Go up", type: "up" },
    ];
    assert.equal(await state.render(listing), true, "render reports success");
    assert.equal(await state.render(listing.map((e) => ({ ...e }))), true, "identical render reports success");
    const rows = [...document.querySelectorAll("#fs_disp_container > *")];
    assert.equal(rows.length, 4);
    assert.deepEqual(
        rows.map((r) => r.tabIndex),
        [0, -1, -1, -1],
        "exactly one Tab stop"
    );
    assert.equal(rows[0].getAttribute("role"), "button");
    rows[0].focus();
    rows[0].dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
    );
    assert.equal(document.activeElement, rows[2], "ArrowDown skips the hidden dotfile row");
    assert.deepEqual(
        rows.map((r) => r.tabIndex),
        [-1, -1, 0, -1],
        "roving tabindex moved"
    );
    rows[2].dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await waitFor(() => w.__writelr.length === 1, "Enter dispatched cd");
    assert.match(w.__writelr[0], /docs/);
    rows[2].dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
    );
    assert.equal(document.activeElement, rows[3]);
    rows[3].dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
    await waitFor(() => w.__writelr.length === 2, "Space dispatched up");
    assert.equal(w.__writelr[1], "cd ..");
    assert.equal(state.followTab(), true, "followTab reports subscription installed");
    state.destroy();
    w.settings.hideDotfiles = false;
});

test("UpdateChecker: updateCheck=false skips the check entirely", async () => {
    const w = dom.window;
    w.settings.updateCheck = false;
    new bundle.UpdateChecker();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(w.__updateChecks, 0, "opted out: no request");
    delete w.settings.updateCheck;
    new bundle.UpdateChecker();
    await waitFor(() => w.__updateChecks === 1, "absent setting keeps the check");
});

test("Netstat: geo.ready rejection retries instead of rejecting updateInfo", async () => {
    const mounted = mountInto(bundle.Netstat);
    await waitFor(() => mounted.target.textContent.includes("OFFLINE"), "offline display after geo failure");
    await unmountInto(mounted);
});
