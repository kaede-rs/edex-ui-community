// Panel component regressions, mounted in happy-dom: Sysinfo midnight timer, Netstat
// offline/stale-run handling, initPanels compat objects, TerminalClient.destroy during connect.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ensureComponents, stubWebSocket, restoreWebSocketStub } from "./componentMount.mjs";
import { waitFor, assertStays } from "./waitFor.mjs";

// Component behaviour tests mount the real Svelte components in
// happy-dom (componentMount.mjs); the first one pays the bundle
// build, hence the extended timeout.
const MOUNT_TIMEOUT = { timeout: 60000 };

// WebSocket stubs must not leak into later files.
afterEach(restoreWebSocketStub);
// Condition wait that also flushes Svelte renders each poll.
const waitForRender = (bundle, condition, label) =>
    waitFor(() => {
        bundle.flushSync(() => {});
        return condition();
    }, label);

test("Sysinfo date timer uses exact ms to midnight (no 23:59 busy loop)", MOUNT_TIMEOUT, async () => {
    const { dom, bundle, mountInto, unmountInto } = await ensureComponents();
    const w = dom.window;
    w.edexAppInfo = { platform: "linux" };
    w.edex.app.getUptime = async () => 90061;
    w.si.battery = async () => ({ hasBattery: false, isCharging: false, acConnected: true, percent: 100 });

    // Freeze clock at 23:59:30.500 and capture the date timer: the old hours/minutes formula scheduled 0ms
    // for the whole 23:59 minute (busy loop); exact ms to midnight is 29500.
    const RealDate = globalThis.Date;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let now = new RealDate(2026, 11, 20, 23, 59, 30, 500).getTime();
    class FakeDate extends RealDate {
        constructor(...args) {
            super(...(args.length ? args : [now]));
        }
        static now() {
            return now;
        }
    }
    const timers = [];
    globalThis.Date = FakeDate;
    globalThis.setTimeout = (fn, delay) => {
        timers.push({ fn, delay });
        return timers.length;
    };
    globalThis.clearTimeout = () => {};
    let mounted;
    try {
        mounted = mountInto(bundle.Sysinfo);
        assert.equal(mounted.target.querySelector("#mod_sysinfo h1").textContent, "2026");
        assert.match(mounted.target.textContent, /DEC 20/);
        assert.equal(timers[0].delay, 29500, "exact ms to midnight, seconds included");
        // Fire the rollover: just past midnight it reschedules
        // for the next midnight, not 0ms.
        now = new RealDate(2026, 11, 21, 0, 0, 0, 100).getTime();
        timers[0].fn();
        bundle.flushSync(() => {});
        assert.match(mounted.target.textContent, /DEC 21/);
        assert.equal(timers.at(-1).delay, 86399900);
    } finally {
        globalThis.Date = RealDate;
        globalThis.setTimeout = realSetTimeout;
        globalThis.clearTimeout = realClearTimeout;
        if (mounted) await unmountInto(mounted);
    }
});

test("Netstat: external-IP failure still pings, offline transition and recovery", MOUNT_TIMEOUT, async () => {
    const { dom, bundle, mountInto, unmountInto } = await ensureComponents();
    const w = dom.window;
    const up = [{ iface: "eth0", operstate: "up", internal: false, ip4: "192.168.1.2", mac: "aa:bb" }];
    const down = [{ iface: "eth0", operstate: "down", internal: false, ip4: "", mac: "aa:bb" }];
    let interfaces = up;
    let externalIpCalls = 0;
    let pingCalls = 0;
    w.settings = { iface: false, externalIpLookup: true, pingAddr: "1.1.1.1" };
    w.mods = {};
    w.edex.geo.ready = async () => true;
    w.edex.geo.lookup = async () => null;
    w.edex.net.getExternalIp = async () => {
        externalIpCalls++;
        throw new Error("external ip lookup failed");
    };
    w.edex.net.ping = async () => {
        pingCalls++;
        return 12.4;
    };
    w.si.networkInterfaces = async () => interfaces;

    const mounted = mountInto(bundle.Netstat);
    try {
        await waitForRender(
            bundle,
            () => pingCalls === 1 && /ONLINE/.test(mounted.target.textContent),
            "first poll paints ONLINE"
        );
        // External-IP failure must not skip the ping or freeze
        // STATE/PING (the old return froze both forever).
        assert.equal(externalIpCalls, 1);
        assert.equal(pingCalls, 1, "ping ran despite external-IP failure");
        assert.match(mounted.target.textContent, /ONLINE/);
        assert.match(mounted.target.textContent, /12ms/);
        assert.equal(mounted.instance.isOffline(), false);
        assert.equal(mounted.instance.getIface(), "eth0");

        // Next poll: failure backs off like a success (no retry
        // storm) and the ping cadence reuses the last result.
        await mounted.instance.updateInfo();
        await assertStays(() => externalIpCalls === 1 && pingCalls === 1, "external-IP retry backed off", 50);
        bundle.flushSync(() => {});
        assert.equal(externalIpCalls, 1, "external-IP retry backed off");
        assert.equal(pingCalls, 1, "ping result reused on the alternate poll");
        assert.match(mounted.target.textContent, /ONLINE/);

        // Interface goes down: offline display, dead interface
        // not re-labelled active, no ping from it.
        interfaces = down;
        await mounted.instance.updateInfo();
        await waitForRender(bundle, () => mounted.instance.isOffline(), "offline transition paints");
        assert.equal(mounted.instance.isOffline(), true);
        assert.equal(mounted.instance.getIface(), null);
        assert.match(mounted.target.textContent, /Interface: \(offline\)/);
        assert.match(mounted.target.textContent, /OFFLINE/);
        assert.equal(pingCalls, 1, "no ping while offline");

        // Empty interface list: same offline display, no throw.
        interfaces = [];
        await mounted.instance.updateInfo();
        await assertStays(() => mounted.instance.isOffline(), "empty list stays offline", 30);
        bundle.flushSync(() => {});
        assert.equal(mounted.instance.isOffline(), true);
        assert.match(mounted.target.textContent, /OFFLINE/);

        // Recovery: back online, ping resumes.
        interfaces = up;
        await mounted.instance.updateInfo();
        await waitForRender(bundle, () => !mounted.instance.isOffline() && pingCalls === 2, "recovery paints ONLINE");
        assert.equal(mounted.instance.isOffline(), false);
        assert.equal(mounted.instance.getIface(), "eth0");
        assert.match(mounted.target.textContent, /ONLINE/);
        assert.equal(pingCalls, 2, "ping resumed after recovery");
    } finally {
        await unmountInto(mounted);
    }
});

test(
    "Netstat: stale updateInfo resolving after a newer offline run does not repaint online",
    MOUNT_TIMEOUT,
    async () => {
        const { dom, bundle, mountInto, unmountInto } = await ensureComponents();
        const w = dom.window;
        const up = [{ iface: "eth0", operstate: "up", internal: false, ip4: "192.168.1.2", mac: "aa:bb" }];
        const down = [{ iface: "eth0", operstate: "down", internal: false, ip4: "", mac: "aa:bb" }];
        let interfaces = up;
        let resolveExternalIp;
        let pingCalls = 0;
        w.settings = { iface: false, externalIpLookup: true, pingAddr: "1.1.1.1" };
        w.mods = {};
        w.edex.geo.ready = async () => true;
        w.edex.geo.lookup = async () => null;
        w.edex.net.getExternalIp = () =>
            new Promise((resolve) => {
                resolveExternalIp = resolve;
            });
        w.edex.net.ping = async () => {
            pingCalls++;
            return 12.4;
        };
        w.si.networkInterfaces = async () => interfaces;

        const mounted = mountInto(bundle.Netstat);
        try {
            // First run parks on the external-IP lookup.
            await waitFor(() => typeof resolveExternalIp === "function", "first run reached external-IP lookup");

            // A newer poll sees the interface down and paints OFFLINE.
            interfaces = down;
            await mounted.instance.updateInfo();
            await waitForRender(bundle, () => mounted.instance.isOffline(), "newer run paints OFFLINE");
            assert.equal(mounted.instance.isOffline(), true);
            assert.match(mounted.target.textContent, /OFFLINE/);

            // The stale run's lookup finally resolves: it must not
            // repaint ONLINE, restore the iface, or ping.
            resolveExternalIp("203.0.113.9");
            await assertStays(() => mounted.instance.isOffline() && pingCalls === 0, "stale run does not repaint", 50);
            bundle.flushSync(() => {});
            assert.equal(mounted.instance.isOffline(), true, "stale run does not flip state back online");
            assert.equal(mounted.instance.getIface(), null);
            assert.match(mounted.target.textContent, /Interface: \(offline\)/);
            assert.match(mounted.target.textContent, /OFFLINE/);
            assert.doesNotMatch(mounted.target.textContent, /203\.0\.113\.9/);
            assert.equal(pingCalls, 0, "stale run never reaches ping");
        } finally {
            await unmountInto(mounted);
        }
    }
);

test("Netstat: stale networkInterfaces result does not overwrite a newer run", MOUNT_TIMEOUT, async () => {
    const { dom, bundle, mountInto, unmountInto } = await ensureComponents();
    const w = dom.window;
    const up = [{ iface: "eth0", operstate: "up", internal: false, ip4: "192.168.1.2", mac: "aa:bb" }];
    const down = [{ iface: "eth0", operstate: "down", internal: false, ip4: "", mac: "aa:bb" }];
    let resolveStaleInterfaces;
    let firstCall = true;
    w.settings = { iface: false, externalIpLookup: false, pingAddr: "1.1.1.1" };
    w.mods = {};
    w.edex.geo.ready = async () => true;
    w.edex.geo.lookup = async () => null;
    w.edex.net.ping = async () => 5;
    w.si.networkInterfaces = () => {
        if (firstCall) {
            firstCall = false;
            return new Promise((resolve) => {
                resolveStaleInterfaces = resolve;
            });
        }
        return Promise.resolve(down);
    };

    const mounted = mountInto(bundle.Netstat);
    try {
        await waitFor(() => typeof resolveStaleInterfaces === "function", "first run parked on networkInterfaces");
        await mounted.instance.updateInfo();
        await waitForRender(bundle, () => mounted.instance.isOffline(), "newer run paints OFFLINE");
        assert.equal(mounted.instance.isOffline(), true);

        resolveStaleInterfaces(up);
        await assertStays(() => mounted.instance.isOffline(), "stale interface list ignored", 50);
        bundle.flushSync(() => {});
        assert.equal(mounted.instance.isOffline(), true, "stale interface list ignored");
        assert.equal(mounted.instance.getIface(), null);
        assert.match(mounted.target.textContent, /OFFLINE/);
    } finally {
        await unmountInto(mounted);
    }
});

test("initPanels keeps the netstat/globe compat objects mods consumers read", MOUNT_TIMEOUT, async () => {
    const { dom, bundle } = await ensureComponents();
    const w = dom.window;
    const up = [{ iface: "eth0", operstate: "up", internal: false, ip4: "192.168.1.2", mac: "aa:bb" }];
    const down = [{ iface: "eth0", operstate: "down", internal: false, ip4: "", mac: "aa:bb" }];
    let interfaces = up;
    w.settings = { iface: false, externalIpLookup: false, pingAddr: "127.0.0.1", clockHours: 24 };
    w.theme = { r: 170, g: 207, b: 209, colors: { light_black: "#000" }, terminal: {}, globe: {}, cssvars: {} };
    w.audioManager = { panels: { play() {} }, scan: { play() {} } };
    w.edexState = { skipAnimation: true };
    w.edex.geo.ready = async () => true;
    w.edex.geo.lookup = async () => null;
    w.edex.net.ping = async () => 5;
    w.TimeSeries = class {
        append() {}
    };
    w.SmoothieChart = class {
        addTimeSeries() {}
        streamTo() {}
        stop() {}
        start() {}
    };
    w.si = {
        networkInterfaces: async () => interfaces,
        networkStats: async () => [{ tx_sec: 0, rx_sec: 0, tx_bytes: 0, rx_bytes: 0 }],
        networkConnections: async () => [],
        system: async () => ({ manufacturer: "ACME", model: "Box" }),
        chassis: async () => ({ type: "Desktop" }),
        cpu: async () => ({ cores: 2, manufacturer: "ACME", brand: "CPU" }),
        cpuTemperature: async () => ({ max: null }),
        cpuCurrentSpeed: async () => ({ avg: 1, max: 2 }),
        currentLoad: async () => ({ cpus: [{ load: 1 }, { load: 2 }] }),
        processesCount: async () => ({ all: 3 }),
        mem: async () => ({ free: 50, used: 50, total: 100, active: 40, available: 60, swapused: 0, swaptotal: 10 }),
        processesTop: async () => ({ list: [] }),
        battery: async () => ({ hasBattery: false, isCharging: false, acConnected: true, percent: 100 }),
    };
    const left = document.createElement("section");
    left.className = "mod_column";
    left.id = "mod_column_left";
    const right = document.createElement("section");
    right.className = "mod_column";
    right.id = "mod_column_right";
    document.body.append(left, right);

    // initPanels returns no netstat/globe handles (mods entries are compat objects), so panels cannot be
    // unmounted here; capture every timer they start and clear them instead of leaking poll intervals.
    const realSetInterval = globalThis.setInterval;
    const realSetTimeout = globalThis.setTimeout;
    const timers = [];
    globalThis.setInterval = (...args) => {
        const id = realSetInterval(...args);
        timers.push(id);
        return id;
    };
    globalThis.setTimeout = (...args) => {
        const id = realSetTimeout(...args);
        timers.push(id);
        return id;
    };
    try {
        bundle.initPanels();
        await waitForRender(
            bundle,
            () => w.mods.netstat?.offline === false && w.mods.netstat?.iface === "eth0",
            "panels paint online"
        );
        // Regression: initPanels assigned mount()'s return over the compat object Netstat/LocationGlobe publish
        // from onMount, so mods.netstat.offline/.iface were undefined and OFFLINE overlays never fired.
        assert.equal(w.mods.netstat.offline, false);
        assert.equal(w.mods.netstat.iface, "eth0");
        assert.equal(typeof w.mods.netstat.geoLookup, "function");
        assert.equal(typeof w.mods.globe.addTemporaryConnectedMarker, "function");
        assert.equal(typeof w.mods.globe._animate, "function", "globe entry is the compat api, not mount exports");

        // The getters are live: an offline transition is visible
        // through the same mods entry, and conninfo reacts to it.
        interfaces = down;
        await w.mods.netstat.updateInfo();
        await waitForRender(bundle, () => w.mods.netstat.offline === true, "offline transition visible");
        assert.equal(w.mods.netstat.offline, true);
        assert.equal(w.mods.netstat.iface, null);
        w.mods.conninfo.updateInfo();
        bundle.flushSync(() => {});
        assert.equal(document.getElementById("mod_conninfo").className, "offline");

        interfaces = up;
        await w.mods.netstat.updateInfo();
        await waitForRender(bundle, () => w.mods.netstat.offline === false, "recovery visible");
        assert.equal(w.mods.netstat.offline, false);
        assert.equal(w.mods.netstat.iface, "eth0");
    } finally {
        globalThis.setInterval = realSetInterval;
        globalThis.setTimeout = realSetTimeout;
        for (const id of timers) {
            clearInterval(id);
            clearTimeout(id);
        }
        left.remove();
        right.remove();
    }
});

function stubTerminalGlobals(dom) {
    const w = dom.window;
    w.Terminal = class {
        constructor() {
            this.cols = 80;
            this.rows = 24;
            this.options = {};
        }
        loadAddon() {}
        open(element) {
            const textarea = document.createElement("textarea");
            textarea.className = "xterm-helper-textarea";
            element.appendChild(textarea);
        }
        focus() {}
        attachCustomKeyEventHandler() {}
        resize(cols, rows) {
            this.cols = cols;
            this.rows = rows;
        }
        writeln() {}
        write(data, callback) {
            if (callback) callback();
        }
        onData() {
            return { dispose() {} };
        }
        onBinary() {
            return { dispose() {} };
        }
        scrollLines() {}
        hasSelection() {
            return false;
        }
        getSelection() {
            return "";
        }
        clearSelection() {}
    };
    w.WebglAddon = {
        WebglAddon: class {
            onContextLoss() {}
            dispose() {}
        },
    };
    w.FitAddon = {
        FitAddon: class {
            proposeDimensions() {
                return { cols: 80, rows: 24 };
            }
        },
    };
    w.theme = { colors: {}, terminal: {} };
    w.settings = { termFontSize: 15, allowWindowed: true };
    w.audioManager = { stdout: { play() {} } };
    w.passwordMode = "true";
    w.mods = { globe: { addTemporaryConnectedMarker() {} } };
    w.edex.terminal.send = () => {};
    w.edex.terminal.onMessage = () => () => {};
}

function mountTerminal(bundle, id, port) {
    const parent = document.createElement("pre");
    parent.id = id;
    document.body.appendChild(parent);
    const handle = {};
    bundle.flushSync(() =>
        bundle.mount(bundle.TerminalClient, {
            target: parent,
            props: { options: { role: "client", parentId: id, port }, handle },
        })
    );
    return { parent, handle };
}

test("TerminalClient.destroy during connect fires onclose exactly once", MOUNT_TIMEOUT, async () => {
    const { dom, bundle } = await ensureComponents();
    stubTerminalGlobals(dom);
    const w = dom.window;

    // Case 1: destroy while getConnection is still pending.
    let resolveConnection;
    let socketsCreated = 0;
    stubWebSocket(
        class {
            static OPEN = 1;
            constructor() {
                socketsCreated++;
            }
        }
    );
    w.edex.terminal.getConnection = () =>
        new Promise((resolve) => {
            resolveConnection = resolve;
        });
    const first = mountTerminal(bundle, "terminal-k1-a", 3101);
    let firstCloses = 0;
    first.handle.onclose = () => firstCloses++;
    first.handle.destroy();
    assert.equal(firstCloses, 1, "onclose fired by destroy during connect");
    first.handle.destroy();
    resolveConnection({ port: 3101, token: "x" });
    await assertStays(() => socketsCreated === 0, "destroyed terminal does not connect late", 50);
    assert.equal(socketsCreated, 0, "destroyed terminal does not connect late");
    assert.equal(firstCloses, 1, "still exactly once");
    first.parent.remove();

    // Case 2: destroy after the socket exists but before open;
    // the socket's own close event must not re-fire onclose.
    const sockets = [];
    stubWebSocket(
        class {
            static OPEN = 1;
            constructor() {
                this.readyState = 0;
                this.listeners = {};
                this.closeCalls = 0;
                sockets.push(this);
            }
            addEventListener(name, fn) {
                this.listeners[name] = fn;
            }
            removeEventListener(name) {
                delete this.listeners[name];
            }
            send() {}
            close() {
                this.closeCalls++;
            }
        }
    );
    w.edex.terminal.getConnection = async () => ({ port: 3102, token: "x" });
    const second = mountTerminal(bundle, "terminal-k1-b", 3102);
    let secondCloses = 0;
    second.handle.onclose = () => secondCloses++;
    await waitFor(() => sockets.length === 1, "socket created, not yet open");
    second.handle.destroy();
    assert.equal(sockets[0].closeCalls, 1);
    assert.equal(secondCloses, 1, "onclose fired by destroy before open");
    sockets[0].onclose({});
    await assertStays(() => secondCloses === 1, "late socket close does not re-fire", 50);
    second.parent.remove();

    // Case 3: destroy after open, socket close event never
    // delivered (fake close() does not fire it): still once.
    w.edex.terminal.getConnection = async () => ({ port: 3103, token: "x" });
    const third = mountTerminal(bundle, "terminal-k1-c", 3103);
    let thirdCloses = 0;
    third.handle.onclose = () => thirdCloses++;
    await waitFor(() => sockets.length === 2, "third socket created");
    sockets[1].readyState = 1;
    sockets[1].onopen();
    third.handle.destroy();
    assert.equal(thirdCloses, 1, "onclose fired by destroy after open");
    sockets[1].onclose({});
    await assertStays(() => thirdCloses === 1, "still exactly once", 50);
    third.parent.remove();
});
