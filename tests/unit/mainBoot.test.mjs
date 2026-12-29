// Main boot.ts exported surface, behavior-tested with the
// Electrobun FFI module mocked: the real import throws outside
// the packaged app, which is why these pins used to be source
// string assertions. boot() itself stays untested here: it
// installs fatal handlers, spawns the terminal and exits the
// process on failure paths.
import { test, mock } from "bun:test";
import assert from "node:assert/strict";
import { fakeCtx, invoke } from "./bridgeHelpers.mjs";

const shortcutCalls = [];
let clipboardText = "";
const clipboardWrites = [];
const registered = new Map();
const displays = [
    {
        id: 1,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 24, width: 1920, height: 1056 },
        scaleFactor: 1,
        isPrimary: true,
    },
    {
        id: 2,
        bounds: { x: 1920, y: 0, width: 1280, height: 1024 },
        workArea: { x: 1920, y: 0, width: 1280, height: 1024 },
        scaleFactor: 2,
        isPrimary: false,
    },
];

mock.module("electrobun/main", () => ({
    BrowserView: class {},
    BrowserWindow: class {},
    BuildConfig: { get: async () => ({}), getSync: () => ({ isPackaged: false }) },
    GlobalShortcut: {
        isRegistered: (accelerator) => registered.has(accelerator),
        register: (accelerator, callback) => {
            shortcutCalls.push(["register", accelerator]);
            registered.set(accelerator, callback);
            return true;
        },
        unregister: (accelerator) => {
            shortcutCalls.push(["unregister", accelerator]);
            registered.delete(accelerator);
        },
        unregisterAll: () => {
            shortcutCalls.push(["unregisterAll"]);
            registered.clear();
        },
    },
    Screen: {
        getAllDisplays: () => displays,
        getPrimaryDisplay: () => displays[0],
    },
    Utils: {
        paths: { appData: "/tmp", userData: "/tmp" },
        clipboardReadText: () => clipboardText,
        clipboardWriteText: (text) => clipboardWrites.push(text),
    },
}));

const boot = await import("../../src/main/boot.ts");
const { registerClipboardBridge } = await import("../../src/bridge/clipboard.ts");

test("NAVIGATION_RULES pins the view to views://mainview/*", () => {
    assert.deepEqual(JSON.parse(boot.NAVIGATION_RULES), ["^*", "views://mainview/*"]);
});

test("registerGlobalShortcut replaces an existing registration instead of failing", () => {
    shortcutCalls.length = 0;
    registered.clear();
    const first = () => {};
    const second = () => {};
    assert.equal(boot.registerGlobalShortcut("CommandOrControl+Shift+T", first), true);
    assert.deepEqual(shortcutCalls, [["register", "CommandOrControl+Shift+T"]]);
    // Focus re-registration: Electrobun refuses duplicates, so
    // boot unregisters first and the new callback wins.
    assert.equal(boot.registerGlobalShortcut("CommandOrControl+Shift+T", second), true);
    assert.deepEqual(shortcutCalls.slice(1), [
        ["unregister", "CommandOrControl+Shift+T"],
        ["register", "CommandOrControl+Shift+T"],
    ]);
    assert.equal(registered.get("CommandOrControl+Shift+T"), second);
    boot.unregisterAllGlobalShortcuts();
    assert.deepEqual(shortcutCalls.at(-1), ["unregisterAll"]);
    assert.equal(registered.size, 0);
});

test("display info derives size/workAreaSize from bounds/workArea", () => {
    assert.deepEqual(boot.getAllDisplays(), [
        {
            id: 1,
            bounds: { x: 0, y: 0, width: 1920, height: 1080 },
            workArea: { x: 0, y: 24, width: 1920, height: 1056 },
            size: { width: 1920, height: 1080 },
            workAreaSize: { width: 1920, height: 1056 },
            scaleFactor: 1,
            isPrimary: true,
        },
        {
            id: 2,
            bounds: { x: 1920, y: 0, width: 1280, height: 1024 },
            workArea: { x: 1920, y: 0, width: 1280, height: 1024 },
            size: { width: 1280, height: 1024 },
            workAreaSize: { width: 1280, height: 1024 },
            scaleFactor: 2,
            isPrimary: false,
        },
    ]);
    assert.equal(boot.getPrimaryDisplay().id, 1);
});

test("clipboard read and write are both capped at 1 MiB", async () => {
    registerClipboardBridge(fakeCtx());
    clipboardText = "x".repeat(1024 * 1024 + 1);
    await assert.rejects(invoke("clipboard", "readText"), /exceeds 1 MiB/);
    clipboardText = "hello";
    assert.equal(await invoke("clipboard", "readText"), "hello");
    await assert.rejects(invoke("clipboard", "writeText", ["x".repeat(1024 * 1024 + 1)]), /at most 1 MiB/);
    assert.equal(await invoke("clipboard", "writeText", ["hello"]), true);
    assert.deepEqual(clipboardWrites, ["hello"]);
});

test("unhandled rejection logs and continues; only uncaught exceptions are fatal", () => {
    const errors = [];
    const err = new Error("stray background failure");
    boot.logUnhandledRejection(err, { error: (...args) => errors.push(args) });
    assert.equal(errors.length, 1);
    assert.match(String(errors[0][0]), /continuing/);
    assert.equal(errors[0][1], err);
});
