// Renderer regressions mounted in happy-dom: Netstat IPv4 cell with an
// IPv6 external address, physical CapsLock state mirroring, and the
// settings modal double-open guard.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createComponentHarness } from "./componentMount.mjs";
import { waitFor } from "./waitFor.mjs";

const MOUNT_TIMEOUT = { timeout: 60000 };
let dom;
let bundle;
let mountInto;
let unmountInto;

const harness = createComponentHarness({
    name: "netstat-keyboard-settings",
    entry: ({ component, src }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { default as Netstat } from ${component("Netstat.svelte")};`,
        `export { default as Keyboard } from ${component("Keyboard.svelte")};`,
        `export { keyboardApi } from ${component("keyboardState.ts")};`,
        `export { runtime } from ${src("src/renderer/context.ts")};`,
        `export { claimExclusiveModal, releaseExclusiveModal } from ${src("src/renderer/panels.ts")};`,
        `import ${src("src/renderer/panels.ts")};`,
    ],
    setup(w) {
        w.settings = {
            iface: false,
            externalIpLookup: true,
            pingAddr: "1.1.1.1",
            keyboard: "en-US",
            theme: "tron",
            monitor: 0,
            shell: "/bin/bash",
            shellArgs: "",
            cwd: "/home/user",
            env: "",
            username: "user",
            termFontSize: 15,
            audio: true,
            audioVolume: 1,
            disableFeedbackAudio: false,
            clockHours: 24,
            port: 3000,
            nointro: false,
            nocursor: false,
            allowWindowed: true,
            keepGeometry: false,
            excludeThreadsFromToplist: false,
            hideDotfiles: false,
            fsListView: false,
            experimentalGlobeFeatures: false,
            experimentalFeatures: false,
            geoIpLookup: false,
            maxmindAccountId: "",
            maxmindLicenseKey: "",
        };
        w.theme = { r: 170, g: 207, b: 209, colors: {}, terminal: {} };
        w.mods = { netstat: { iface: "eth0" }, globe: { addTemporaryConnectedMarker() {} } };
        w.edexState = { skipAnimation: true };
        w.edexAppInfo = { platform: "linux", version: "4.0.0" };
        w.audioManager = Object.fromEntries(
            [
                "stdin",
                "stdout",
                "granted",
                "denied",
                "alarm",
                "error",
                "info",
                "keyboard",
                "panels",
                "scan",
                "theme",
            ].map((name) => [name, { play() {} }])
        );
        w._escapeHtml = (text) => String(text);
        w.shortcuts = [];
        w.term = [{ term: { focus() {} } }];
        w.currentTerm = 0;
        w.si = {
            networkInterfaces: async () => [
                { iface: "eth0", operstate: "up", internal: false, ip4: "192.168.1.2", mac: "aa:bb" },
            ],
        };
        w.edex = {
            assets: { listKeyboards: async () => ["en-US"], listThemes: async () => ["tron"] },
            app: { getAllDisplays: async () => [{}], relaunch() {}, quit() {} },
            geo: { ready: async () => true, lookup: async () => null },
            net: { getExternalIp: async () => "203.0.113.1", ping: async () => 5 },
            log: { log() {} },
            shell: { openPath: async () => "" },
            window: { minimize: async () => {} },
        };
    },
});

before(
    async () => {
        const ensured = await harness.ensure();
        dom = ensured.dom;
        bundle = ensured.bundle;
        mountInto = ensured.mountInto;
        unmountInto = ensured.unmountInto;
        bundle.runtime.appInfo = { version: "4.0.0", platform: "linux" };
    },
    { timeout: 120000 }
);

test("Netstat: IPv6 external address leaves the IPv4 cell at the placeholder", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    w.edex.net.getExternalIp = async () => "2001:db8:85a3::8a2e:370:7334";
    w.edex.net.ping = async () => 5;
    const mounted = mountInto(bundle.Netstat);
    try {
        await waitFor(() => {
            bundle.flushSync(() => {});
            return /ONLINE/.test(mounted.target.textContent);
        }, "netstat paints ONLINE");
        assert.match(mounted.target.textContent, /IPv4--\.--\.--\.--/);
        assert.ok(!mounted.target.textContent.includes("2001"), "no truncated IPv6 in the IPv4 cell");
        // ipinfo keeps the full address for geo/globe.
        assert.equal(mounted.instance.getIpinfo().ip, "2001:db8:85a3::8a2e:370:7334");
    } finally {
        await unmountInto(mounted);
    }
});

test("Netstat: IPv4 external address shows in the IPv4 cell", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    w.edex.net.getExternalIp = async () => "203.0.113.7";
    const mounted = mountInto(bundle.Netstat);
    try {
        await waitFor(() => {
            bundle.flushSync(() => {});
            return mounted.target.textContent.includes("203.0.113.7");
        }, "netstat paints the IPv4 address");
    } finally {
        await unmountInto(mounted);
    }
});

test("Keyboard: physical CapsLock keydown mirrors the OS modifier state", MOUNT_TIMEOUT, async () => {
    const layout = { row_main: [{ name: "A", cmd: "a" }] };
    const mounted = mountInto(bundle.Keyboard, { layout });
    try {
        const container = bundle.keyboardApi.container;
        assert.equal(container.dataset.isCapsLckOn, "false");
        const press = (capsOn) =>
            bundle.keyboardApi.keydownHandler({
                code: "CapsLock",
                key: "CapsLock",
                repeat: false,
                getModifierState: (name) => name === "CapsLock" && capsOn,
            });
        press(true);
        assert.equal(container.dataset.isCapsLckOn, "true", "caps on sticks");
        press(true); // key repeat while held: still on
        assert.equal(container.dataset.isCapsLckOn, "true");
        press(false);
        assert.equal(container.dataset.isCapsLckOn, "false", "caps off sticks");
    } finally {
        await unmountInto(mounted);
    }
});

test("Settings modal: double-open during IPC stacks one modal and detaches once", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    let detachCount = 0;
    let attachCount = 0;
    w.keyboard = {
        detach: () => detachCount++,
        attach: () => attachCount++,
    };
    // Hold the option-list IPC open so both presses land in the
    // window where #settingsEditor does not exist yet.
    let releaseKeyboards;
    w.edex.assets.listKeyboards = () =>
        new Promise((resolve) => {
            releaseKeyboards = () => resolve(["en-US"]);
        });
    const first = w.openSettings();
    const second = w.openSettings();
    await waitFor(() => typeof releaseKeyboards === "function", "settings IPC in flight");
    releaseKeyboards();
    await Promise.all([first, second]);
    bundle.flushSync(() => {});
    const modals = document.querySelectorAll('[id^="modal_"]');
    assert.equal(modals.length, 1, "one settings modal");
    assert.equal(detachCount, 1, "keyboard detached once");
    assert.ok(document.getElementById("settingsEditor"), "editor mounted");

    // Close it: flag clears, keyboard re-attaches once, reopening works.
    const closeButton = [...modals[0].querySelectorAll("button")].find((b) => b.textContent === "Close");
    assert.ok(closeButton, "close button present");
    closeButton.click();
    await waitFor(() => attachCount === 1, "keyboard re-attached on close");
    // Removal + editor/modal unmount trail the close blink (100ms
    // timer, void unmount promises): wait them out so no async
    // Svelte teardown runs after this file's globals are restored.
    await waitFor(
        () => document.querySelectorAll('[id^="modal_"]').length === 0 && !document.getElementById("settingsEditor"),
        "settings modal fully removed"
    );
    w.edex.assets.listKeyboards = async () => ["en-US"];
    await w.openSettings();
    bundle.flushSync(() => {});
    assert.equal(detachCount, 2, "reopen detaches again");
    const reopened = document.querySelectorAll('[id^="modal_"]');
    assert.equal(reopened.length, 1, "settings modal reopened");
    const closeAgain = [...reopened[reopened.length - 1].querySelectorAll("button")].find(
        (b) => b.textContent === "Close"
    );
    closeAgain?.click();
    await waitFor(() => attachCount === 2, "keyboard re-attached after reopen close");
    await waitFor(
        () => document.querySelectorAll('[id^="modal_"]').length === 0 && !document.getElementById("settingsEditor"),
        "reopened settings modal fully removed"
    );
    // Drain the void unmount promises' teardown under this file's
    // globals; a macrotask turn flushes their microtasks.
    await new Promise((resolve) => setTimeout(resolve, 0));
    bundle.flushSync(() => {});
});

async function closeSettingsModal(w, attachCount) {
    const modal = document.querySelector('[id^="modal_"]');
    const closeButton = [...modal.querySelectorAll("button")].find((b) => b.textContent === "Close");
    closeButton.click();
    await waitFor(() => attachCount() >= 1, "keyboard re-attached on close");
    await waitFor(
        () => document.querySelectorAll('[id^="modal_"]').length === 0 && !document.getElementById("settingsEditor"),
        "settings modal fully removed"
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    bundle.flushSync(() => {});
    void w;
}

test(
    "Exclusive modal claim: held claim blocks Settings; Settings opening blocks other claims",
    MOUNT_TIMEOUT,
    async () => {
        const w = dom.window;
        let detachCount = 0;
        let attachCount = 0;
        w.keyboard = { detach: () => detachCount++, attach: () => attachCount++ };
        w.edex.assets.listKeyboards = async () => ["en-US"];

        // Another modal (FuzzyFinder/ShortcutsHelp) holds the claim:
        // Settings must not open or detach.
        const heldClaim = bundle.claimExclusiveModal();
        assert.ok(heldClaim, "claim granted");
        await w.openSettings();
        bundle.flushSync(() => {});
        assert.equal(document.querySelectorAll('[id^="modal_"]').length, 0, "no settings modal while claim held");
        assert.equal(detachCount, 0, "no detach while claim held");
        bundle.releaseExclusiveModal(heldClaim);
        // Double release must not free the next owner's claim.
        const nextClaim = bundle.claimExclusiveModal();
        assert.ok(nextClaim, "claim re-granted after release");
        bundle.releaseExclusiveModal(heldClaim);
        assert.equal(bundle.claimExclusiveModal(), null, "stale double release kept the new claim");
        bundle.releaseExclusiveModal(nextClaim);

        // Settings IPC in flight holds the claim against other modals.
        let releaseKeyboards;
        w.edex.assets.listKeyboards = () =>
            new Promise((resolve) => {
                releaseKeyboards = () => resolve(["en-US"]);
            });
        const opening = w.openSettings();
        await waitFor(() => typeof releaseKeyboards === "function", "settings IPC in flight");
        assert.equal(bundle.claimExclusiveModal(), null, "claim held during Settings IPC wait");
        releaseKeyboards();
        await opening;
        bundle.flushSync(() => {});
        assert.equal(bundle.claimExclusiveModal(), null, "claim held while Settings modal open");
        await closeSettingsModal(w, () => attachCount);
        const freedClaim = bundle.claimExclusiveModal();
        assert.ok(freedClaim, "claim freed on Settings close");
        bundle.releaseExclusiveModal(freedClaim);
        w.edex.assets.listKeyboards = async () => ["en-US"];
    }
);

test("Settings modal: construction failure re-attaches keyboard and frees guards", MOUNT_TIMEOUT, async () => {
    const w = dom.window;
    let detachCount = 0;
    let attachCount = 0;
    w.keyboard = { detach: () => detachCount++, attach: () => attachCount++ };
    w.edex.assets.listKeyboards = async () => ["en-US"];
    const realEscape = w._escapeHtml;
    // Throws while building the Modal options, after detach.
    w._escapeHtml = () => {
        throw new Error("boom");
    };
    try {
        await assert.rejects(w.openSettings(), /boom/);
    } finally {
        w._escapeHtml = realEscape;
    }
    assert.equal(detachCount, 1, "detached before failure");
    assert.equal(attachCount, 1, "re-attached after construction failure");
    assert.equal(document.querySelectorAll('[id^="modal_"]').length, 0, "no modal left behind");
    // Guards freed: reopening works and holds the claim again.
    await w.openSettings();
    bundle.flushSync(() => {});
    assert.ok(document.getElementById("settingsEditor"), "settings reopened after failure");
    assert.equal(bundle.claimExclusiveModal(), null, "claim held by reopened Settings");
    attachCount = 0;
    await closeSettingsModal(w, () => attachCount);
});
