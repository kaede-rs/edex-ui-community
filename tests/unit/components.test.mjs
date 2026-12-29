// Component mount tests: Clock / Sysinfo / Toplist in happy-dom,
// pinning the DOM shape (ids, classes, child order) the global
// CSS positional selectors depend on.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createComponentHarness, stubEscapeHtml } from "./componentMount.mjs";
import { waitFor } from "./waitFor.mjs";

let dom;
let bundle;
let mountInto;
const harness = createComponentHarness({
    name: "components",
    entry: ({ component }) => [
        'export { mount, unmount, flushSync } from "svelte";',
        `export { default as Clock } from ${component("Clock.svelte")};`,
        `export { default as Sysinfo } from ${component("Sysinfo.svelte")};`,
        `export { default as Toplist } from ${component("Toplist.svelte")};`,
    ],
    setup(w) {
        w.settings = { clockHours: 24, excludeThreadsFromToplist: false };
        w.theme = { r: 170, g: 207, b: 209 };
        w.mods = { netstat: { offline: false, iface: "eth0" } };
        w.edexAppInfo = { platform: "linux" };
        w.edex = { app: { getUptime: async () => 90061 } };
        w.si = {
            battery: async () => ({ hasBattery: false, isCharging: false, acConnected: true, percent: 100 }),
            processesTop: async () => ({
                list: [
                    {
                        pid: 2,
                        name: "beta",
                        user: "u",
                        cpu: 1.24,
                        mem: 0.5,
                        state: "running",
                        started: "",
                        runtime: new Date(),
                    },
                    {
                        pid: 1,
                        name: "alpha",
                        user: "u",
                        cpu: 9.96,
                        mem: 2.04,
                        state: "running",
                        started: "",
                        runtime: new Date(),
                    },
                ],
            }),
            processesAggTop: async () => ({ list: [] }),
            processes: async () => ({ list: [] }),
        };
        stubEscapeHtml(w);
    },
});

// Explicit timeout: the bundle build is the slow step and must
// not trip a default hook timeout under full-suite load.
before(
    async () => {
        ({ dom, bundle, mountInto } = await harness.ensure());
    },
    { timeout: 120000 }
);

test("Clock renders #mod_clock with span/em digit markup", async () => {
    const { target, instance } = mountInto(bundle.Clock);
    const clock = target.querySelector("#mod_clock");
    assert.ok(clock, "mod_clock exists");
    assert.equal(clock.getAttribute("class"), null); // Svelte drops empty class
    const text = target.querySelector("#mod_clock_text");
    assert.ok(text, "mod_clock_text exists");
    // HH:MM:SS, digits in <span>, colons in <em> (24h stub);
    // digit spans are aria-hidden, the heading label is the time.
    assert.deepEqual(
        [...text.children].map((el) => el.tagName),
        ["SPAN", "SPAN", "EM", "SPAN", "SPAN", "EM", "SPAN", "SPAN"]
    );
    assert.match(text.getAttribute("aria-label"), /^Current time \d{2}:\d{2}:\d{2}$/);
    assert.equal(instance.isTwelveHours(), false);
    assert.ok(instance.getLastTime() instanceof Date);
    instance.updateClock();
    bundle.flushSync(() => {});
    assert.match(text.textContent, /^\d{2}:\d{2}:\d{2}$/);
    await bundle.unmount(instance);
});

test("Clock 12h mode carries mod_clock_twelve and AM/PM span", async () => {
    dom.window.settings.clockHours = 12;
    try {
        const { target, instance } = mountInto(bundle.Clock);
        const clock = target.querySelector("#mod_clock");
        assert.equal(clock.getAttribute("class"), "mod_clock_twelve");
        assert.match(target.querySelector("#mod_clock_text").textContent, /^\d{2}:\d{2}:\d{2}(AM|PM)$/);
        assert.equal(instance.isTwelveHours(), true);
        await bundle.unmount(instance);
    } finally {
        dom.window.settings.clockHours = 24;
    }
});

test("Sysinfo renders year/uptime/type/power blocks in order", async () => {
    const { target, instance } = mountInto(bundle.Sysinfo);
    const panel = target.querySelector("#mod_sysinfo");
    assert.ok(panel, "mod_sysinfo exists");
    const blocks = [...panel.children];
    assert.equal(blocks.length, 4);
    assert.equal(blocks[0].querySelector("h1").textContent, String(new Date().getFullYear()));
    assert.match(blocks[0].querySelector("h2").textContent, /^[A-Z]{3} \d{1,2}$/);
    assert.equal(blocks[1].querySelector("h1").textContent, "UPTIME");
    assert.equal(blocks[2].querySelector("h1").textContent, "TYPE");
    assert.equal(blocks[2].querySelector("h2").textContent, "linux");
    assert.equal(blocks[3].querySelector("h1").textContent, "POWER");
    // Async uptime/battery resolve from the stubs.
    await waitFor(() => {
        bundle.flushSync(() => {});
        return (
            /^1d01:01$/.test(blocks[1].querySelector("h2").textContent) &&
            blocks[3].querySelector("h2").textContent === "ON"
        );
    }, "uptime/battery resolve");
    assert.match(blocks[1].querySelector("h2").textContent, /^1d01:01$/);
    assert.equal(blocks[3].querySelector("h2").textContent, "ON");
    await bundle.unmount(instance);
});

test("Toplist renders sorted top rows into #mod_toplist_table", async () => {
    const { target, instance } = mountInto(bundle.Toplist);
    const panel = target.querySelector("#mod_toplist");
    assert.ok(panel, "mod_toplist exists");
    assert.equal(panel.querySelector("h1").textContent, "TOP PROCESSESPID | NAME | CPU | MEM");
    const table = target.querySelector("#mod_toplist_table");
    assert.ok(table, "mod_toplist_table exists");
    instance.updateList();
    await waitFor(() => {
        bundle.flushSync(() => {});
        return table.querySelectorAll("tr").length === 2;
    }, "toplist rows render");
    const rows = [...table.querySelectorAll("tr")];
    assert.equal(rows.length, 2);
    // Sorted by cpu desc; cells pid | name(strong) | cpu% | mem%.
    assert.deepEqual(
        [...rows[0].children].map((td) => td.textContent),
        ["1", "alpha", "10%", "2%"]
    );
    assert.equal(rows[0].children[1].querySelector("strong").textContent, "alpha");
    assert.deepEqual(
        [...rows[1].children].map((td) => td.textContent),
        ["2", "beta", "1.2%", "0.5%"]
    );
    await bundle.unmount(instance);
});
