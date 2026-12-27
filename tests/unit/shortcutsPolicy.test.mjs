import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { invoke, makeBridgeCtx } from "./bridgeHelpers.mjs";
import { ConfirmQueue } from "../../src/lib/confirmQueue.ts";

const require = createRequire(import.meta.url);
const { MAX_SHORTCUTS, DEFAULT_SHORTCUTS, darwinCmdTrigger } = require("../../src/lib/shortcutsPolicy.ts");
const { registerShortcutsBridge } = require("../../src/bridge/shortcuts.ts");
const { registerSettingsBridge } = require("../../src/bridge/settings.ts");
const { dispatchInvoke, resetRPCRegistry } = require("../../src/main/rpcRegistry.ts");

test("default shortcuts fit under the registration cap with headroom", () => {
    assert.ok(DEFAULT_SHORTCUTS.length <= MAX_SHORTCUTS);
    // A user shortcuts.json with hundreds of custom entries must
    // not be rejected wholesale (real-machine regression: cap was
    // 128 and every focus event re-warned).
    assert.ok(MAX_SHORTCUTS >= 512);
});

test("default shortcuts are well-formed", () => {
    for (const s of DEFAULT_SHORTCUTS) {
        assert.ok(s.type === "app" || s.type === "shell");
        assert.equal(typeof s.trigger, "string");
        assert.equal(typeof s.action, "string");
    }
});

// An oversized shortcuts.json must truncate to the cap with one
// warning, never reject: rejecting blocked registration (and
// re-warned on every focus, which re-registers).
function appShortcuts(count) {
    return Array.from({ length: count }, (_, i) => ({
        type: "app",
        trigger: `Ctrl+Alt+F${i}`,
        action: "COPY",
        enabled: true,
    }));
}

function fakeCtx(onDisk, warnings) {
    resetRPCRegistry();
    // platform defaults to linux in makeBridgeCtx: expectations
    // below count user entries, and a darwin host would add a Cmd
    // twin per Ctrl trigger. Darwin tests override ctx.platform.
    return makeBridgeCtx({
        readJsonFile: () => onDisk,
        log: { warn: (message) => warnings.push(message) },
    });
}

test("registerAll truncates over-cap lists instead of rejecting, warns once", async () => {
    const list = appShortcuts(MAX_SHORTCUTS + 1);
    const warnings = [];
    registerShortcutsBridge(fakeCtx(list, warnings));
    const registerAll = (shortcuts) => dispatchInvoke({ ns: "shortcuts", method: "registerAll", args: [shortcuts] });

    const first = await registerAll(list);
    assert.equal(first.registered.length, MAX_SHORTCUTS);
    assert.equal(first.registered.at(-1), list[MAX_SHORTCUTS - 1].trigger);
    assert.ok(!first.registered.includes(list[MAX_SHORTCUTS].trigger));

    // Focus re-registers the same list; still no second warning.
    const second = await registerAll(list);
    assert.equal(second.registered.length, MAX_SHORTCUTS);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], new RegExp(`only the first ${MAX_SHORTCUTS}`));
});

test("registerAll at the cap does not warn; non-array still rejects", async () => {
    const warnings = [];
    // On disk already (the real at-cap flow): a renderer-invented
    // set this large cannot be shown in full in one confirmation
    // dialog and is refused instead of hidden behind a cap.
    const list = appShortcuts(MAX_SHORTCUTS);
    registerShortcutsBridge(fakeCtx(list, warnings));
    const registerAll = (shortcuts) => dispatchInvoke({ ns: "shortcuts", method: "registerAll", args: [shortcuts] });

    const atCap = await registerAll(list);
    assert.equal(atCap.registered.length, MAX_SHORTCUTS);
    assert.equal(warnings.length, 0);
    await assert.rejects(() => registerAll("nope"), /shortcuts must be an array/);
});

// The cap bounds user entries, not registrations: on darwin each
// capped Ctrl entry also registers its Cmd twin, so an at-cap list
// registers up to twice MAX_SHORTCUTS accelerators.
test("registerAll cap counts user entries on darwin; Cmd twins ride on top", async () => {
    const list = appShortcuts(MAX_SHORTCUTS + 1);
    const warnings = [];
    const ctx = fakeCtx(list, warnings);
    ctx.platform = "darwin";
    registerShortcutsBridge(ctx);
    const registerAll = (shortcuts) => dispatchInvoke({ ns: "shortcuts", method: "registerAll", args: [shortcuts] });

    const result = await registerAll(list);
    assert.equal(result.registered.filter((trigger) => !trigger.startsWith("Cmd+")).length, MAX_SHORTCUTS);
    assert.equal(result.registered.length, MAX_SHORTCUTS * 2);
    assert.equal(result.registered.at(-1), `Cmd+Alt+F${MAX_SHORTCUTS - 1}`);
    assert.ok(!result.registered.includes(list[MAX_SHORTCUTS].trigger));
    assert.equal(warnings.length, 1);
});

test("getShortcuts truncates over-cap lists, warns once", async () => {
    const list = appShortcuts(MAX_SHORTCUTS + 5);
    const warnings = [];
    registerSettingsBridge(fakeCtx(list, warnings));
    const getShortcuts = () => dispatchInvoke({ ns: "settings", method: "getShortcuts", args: [] });

    const first = await getShortcuts();
    assert.equal(first.length, MAX_SHORTCUTS);
    assert.equal(first[0], list[0]);
    assert.equal(first.at(-1), list[MAX_SHORTCUTS - 1]);
    assert.equal((await getShortcuts()).length, MAX_SHORTCUTS);
    assert.equal(warnings.length, 1);
});

test("darwinCmdTrigger: Cmd twin only on darwin, only for plain Ctrl triggers", () => {
    assert.equal(darwinCmdTrigger("Ctrl+Shift+C", "darwin"), "Cmd+Shift+C");
    // System-reserved Cmd combos get no twin: Cmd+Tab app
    // switcher (incl. the default NEXT_TAB/PREVIOUS_TAB
    // triggers), Cmd+Space Spotlight, Cmd+` window cycling.
    assert.equal(darwinCmdTrigger("ctrl+tab", "darwin"), null);
    assert.equal(darwinCmdTrigger("Ctrl+Tab", "darwin"), null);
    assert.equal(darwinCmdTrigger("Ctrl+Shift+Tab", "darwin"), null);
    assert.equal(darwinCmdTrigger("Ctrl+Space", "darwin"), null);
    assert.equal(darwinCmdTrigger("Ctrl+`", "darwin"), null);
    assert.equal(darwinCmdTrigger("Ctrl+Shift+`", "darwin"), null);
    // Extra modifiers are a different combo the system does not
    // reserve, so those still twin.
    assert.equal(darwinCmdTrigger("Ctrl+Alt+Tab", "darwin"), "Cmd+Alt+Tab");
    assert.equal(darwinCmdTrigger("Ctrl+Shift+Space", "darwin"), "Cmd+Shift+Space");
    assert.equal(darwinCmdTrigger("Ctrl+Shift+C", "linux"), null);
    assert.equal(darwinCmdTrigger("Ctrl+Shift+C", "win32"), null);
    assert.equal(darwinCmdTrigger("Alt+F4", "darwin"), null);
    assert.equal(darwinCmdTrigger("Cmd+Shift+C", "darwin"), null);
    assert.equal(darwinCmdTrigger("Ctrl+Cmd+C", "darwin"), null);
    assert.equal(darwinCmdTrigger("Ctrl", "darwin"), null);
});

test("registerAll on darwin adds Cmd twins; user claims and failures ride the same lists", async () => {
    const warnings = [];
    const ctx = fakeCtx([], warnings);
    ctx.platform = "darwin";
    // Cmd+Shift+V is taken at the OS level: its twin must land
    // in failed, not vanish or throw.
    ctx.registerGlobalShortcut = (trigger) => trigger !== "Cmd+Shift+V";
    registerShortcutsBridge(ctx);
    const registerAll = (shortcuts) => dispatchInvoke({ ns: "shortcuts", method: "registerAll", args: [shortcuts] });
    const list = [
        { type: "app", trigger: "Ctrl+Shift+C", action: "COPY", enabled: true },
        { type: "app", trigger: "Ctrl+Shift+V", action: "PASTE", enabled: true },
        // User already claims Cmd+Shift+F (for another action):
        // no twin is added over their entry.
        { type: "app", trigger: "Ctrl+Shift+F", action: "FUZZY_SEARCH", enabled: true },
        { type: "app", trigger: "Cmd+Shift+F", action: "SETTINGS", enabled: true },
        // Disabled entries get no twin; shell entries neither.
        { type: "app", trigger: "Ctrl+Shift+P", action: "KB_PASSMODE", enabled: false },
        { type: "shell", trigger: "Ctrl+Shift+Alt+Space", action: "neofetch", linebreak: true, enabled: true },
        // TAB_X twins expand per tab.
        { type: "app", trigger: "Ctrl+X", action: "TAB_X", enabled: true },
    ];
    const { registered, failed } = await registerAll(list);
    assert.deepEqual(registered, [
        "Ctrl+Shift+C",
        "Cmd+Shift+C",
        "Ctrl+Shift+V",
        "Ctrl+Shift+F",
        "Cmd+Shift+F",
        "Ctrl+Shift+Alt+Space",
        "Ctrl+1",
        "Cmd+1",
        "Ctrl+2",
        "Cmd+2",
        "Ctrl+3",
        "Cmd+3",
        "Ctrl+4",
        "Cmd+4",
        "Ctrl+5",
        "Cmd+5",
    ]);
    assert.deepEqual(failed, ["Cmd+Shift+V"]);
});

test("registerAll off darwin registers exactly the user list, no Cmd twins", async () => {
    for (const platform of ["linux", "win32"]) {
        const warnings = [];
        const ctx = fakeCtx([], warnings);
        ctx.platform = platform;
        registerShortcutsBridge(ctx);
        const registerAll = (shortcuts) =>
            dispatchInvoke({ ns: "shortcuts", method: "registerAll", args: [shortcuts] });
        const { registered, failed } = await registerAll(DEFAULT_SHORTCUTS);
        assert.ok(
            registered.every((trigger) => !trigger.startsWith("Cmd+")),
            platform
        );
        assert.deepEqual(failed, [], platform);
    }
});

test("registerAll entry guards: defaults/TAB_X/extra keys register, bad entries fail or skip", async () => {
    const list = [
        ...DEFAULT_SHORTCUTS,
        { type: "app", trigger: "Ctrl+Alt+X", action: "TAB_X", enabled: true },
        { type: "shell", trigger: "Ctrl+Alt+L", action: "ls", linebreak: true, custom: 1 },
        { type: "app", trigger: "Ctrl+Alt+D", action: "COPY", enabled: false },
        { type: "app", trigger: "Ctrl+Alt+1", action: "NOPE" },
        { type: "app", trigger: "Ctrl+Alt+2", action: 42 },
        { type: "shell", trigger: "Ctrl+Alt+3", action: 42 },
        { type: "shell", trigger: "Ctrl+Alt+4", action: "x".repeat(4097) },
        { type: "other", trigger: "Ctrl+Alt+5", action: "COPY" },
        { type: "app", trigger: "x".repeat(65), action: "COPY" },
        null,
    ];
    const warnings = [];
    const ctx = fakeCtx(list, warnings);
    const forwarded = new Map();
    ctx.registerGlobalShortcut = (accel, callback) => {
        forwarded.set(accel, callback);
        return true;
    };
    const pushed = [];
    ctx.pushToRenderer = (channel, descriptor) => pushed.push(descriptor);
    registerShortcutsBridge(ctx);
    const result = await dispatchInvoke({ ns: "shortcuts", method: "registerAll", args: [list] });
    // Defaults (minus the disabled DEV_DEBUG), TAB_X expanded to
    // five, the shell entry; disabled/oversized-trigger/null skip
    // silently, the rest land in failed.
    for (const s of DEFAULT_SHORTCUTS.filter((entry) => entry.enabled && entry.action !== "TAB_X")) {
        assert.ok(result.registered.includes(s.trigger), s.trigger);
    }
    // Both TAB_X entries (default Ctrl+X, added Ctrl+Alt+X)
    // expand to TAB_1..TAB_5 registrations.
    for (const trigger of ["Ctrl+1", "Ctrl+5", "Ctrl+Alt+1", "Ctrl+Alt+5"]) {
        assert.ok(result.registered.includes(trigger), trigger);
    }
    assert.ok(result.registered.includes("Ctrl+Alt+L"));
    assert.ok(!result.registered.includes("Ctrl+Alt+D"), "disabled entry skipped");
    assert.deepEqual(result.failed, ["Ctrl+Alt+1", "Ctrl+Alt+2", "Ctrl+Alt+3", "Ctrl+Alt+4", "Ctrl+Alt+5"]);
    // Extra keys ride along in the forwarded descriptor.
    forwarded.get("Ctrl+Alt+L")();
    assert.equal(pushed.at(-1).custom, 1);
    assert.equal(pushed.at(-1).linebreak, true);
});

function shortcutsCtx(confirmInMain, registered, unregisters = { count: 0 }) {
    resetRPCRegistry();
    registerShortcutsBridge(
        makeBridgeCtx({
            readJsonFile: () => [],
            confirmInMain,
            registerGlobalShortcut: (trigger) => {
                registered.push(trigger);
                return true;
            },
            unregisterAllGlobalShortcuts() {
                unregisters.count++;
            },
        })
    );
}

test("registerAll: unregisterAll during the confirm dialog discards the registration", async () => {
    const shell = { type: "shell", trigger: "Ctrl+Alt+X", action: "id", enabled: true };
    const registered = [];
    let allowDialog;
    shortcutsCtx(
        () =>
            new Promise((resolve) => {
                allowDialog = () => resolve({ allowed: true });
            }),
        registered
    );
    const pending = invoke("shortcuts", "registerAll", [[shell]]);
    // Blur lands while the dialog is open; Allow afterwards must
    // not resurrect global shortcuts for an unfocused window.
    await invoke("shortcuts", "unregisterAll");
    allowDialog();
    const result = await pending;
    assert.deepEqual(result, { registered: [], failed: [] });
    assert.deepEqual(registered, [], "nothing registered after unregisterAll");
    resetRPCRegistry();
});

test("registerAll: focus spam coalesces to one dialog, only the latest registers", async () => {
    const shell = { type: "shell", trigger: "Ctrl+Alt+X", action: "id", enabled: true };
    const registered = [];
    let dialogs = 0;
    let allowDialog;
    const queue = new ConfirmQueue(
        () =>
            new Promise((resolve) => {
                dialogs++;
                allowDialog = () => resolve(true);
            })
    );
    shortcutsCtx((title, detail, contentKey) => queue.confirmDetailed(title, detail, contentKey), registered);
    const first = invoke("shortcuts", "registerAll", [[shell]]);
    const second = invoke("shortcuts", "registerAll", [[shell]]);
    // ConfirmQueue starts the dialog on its serial tail.
    await new Promise((resolve) => setImmediate(resolve));
    allowDialog();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(dialogs, 1, "identical pending confirmations coalesce via contentKey");
    assert.deepEqual(firstResult, { registered: [], failed: [] }, "superseded registration discarded");
    assert.deepEqual(secondResult.registered, ["Ctrl+Alt+X"]);
    assert.deepEqual(registered, ["Ctrl+Alt+X"], "registered exactly once");
    resetRPCRegistry();
});
