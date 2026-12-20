// siProxy fallback poisoning: a transient sysinfo timeout must
// not pin the shape-safe fallback in the TTL cache (cpu's TTL is
// 1h; cores: 0 broke the CPU panel for the whole session).
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";

const previousWindow = globalThis.window;
const previousDocument = globalThis.document;
after(() => {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
});

let cpuCalls = 0;
globalThis.window = {
    edex: {
        sysinfo: {
            onUpdate: () => {},
            subscribe: () => {},
            setActive: () => {},
            setIface: () => {},
            call: async (type) => {
                if (type === "cpu") {
                    cpuCalls++;
                    if (cpuCalls === 1) throw new Error("systeminformation.cpu timed out after 15000ms");
                    return { manufacturer: "AMD", brand: "EPYC", cores: 4, physicalCores: 4 };
                }
                throw new Error(`unexpected sysinfo call: ${type}`);
            },
        },
    },
};
globalThis.document = { hidden: false, addEventListener: () => {} };

const { initSystemInformationProxy } = await import("../../src/renderer/siProxy.ts");
initSystemInformationProxy();

describe("siProxy fallbacks", () => {
    test("timed-out cpu() fallback is not cached for the 1h TTL", async () => {
        const first = await window.si.cpu();
        assert.equal(first.cores, 0);
        const second = await window.si.cpu();
        assert.equal(second.cores, 4);
        assert.equal(cpuCalls, 2);
        // Successful result is cached as before.
        const third = await window.si.cpu();
        assert.equal(third.cores, 4);
        assert.equal(cpuCalls, 2);
    });

    test("fsSize fallback is an empty array, not {}", async () => {
        assert.deepEqual(await window.si.fsSize(), []);
        assert.deepEqual(await window.si.blockDevices(), []);
    });

    test("cpuTemperature fallback matches the real null shape", async () => {
        const temp = await window.si.cpuTemperature();
        assert.equal(temp.max, null);
        const speed = await window.si.cpuCurrentSpeed();
        assert.equal(speed.avg, 0);
        assert.equal(speed.max, 0);
    });
});
