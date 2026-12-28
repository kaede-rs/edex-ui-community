import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createGeoLookup } = require("../../src/lib/geoLookup.ts");

// Latent correctness guards that live in renderer/main code with no
// unit-testable module boundary; assert the guard shapes stay in
// place so a refactor cannot silently drop them.

function source(rel) {
    return fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
}

test("extra tab onclose: identity guard, focus moves only for the visible tab", () => {
    const renderer = source("src/renderer/initUI.ts");
    assert.match(renderer, /if \(window\.term\[tabIndex\] !== extraTerm\) return;/);
    assert.match(
        renderer,
        /if \(window\.currentTerm === tabIndex\)\s*Promise\.resolve\(window\.useAppShortcut\("PREVIOUS_TAB"\)\)\.catch/
    );
    // Client socket layer also notifies onclose exactly once.
    const terminal = source("src/renderer/components/TerminalClient.svelte");
    assert.match(terminal, /function notifyClose\(e: unknown\): void \{\s*if \(closeNotified\) return;/);
});

test("createMainTerminal defers until xterm lands instead of mounting on undefined Terminal", () => {
    const renderer = source("src/renderer/initUI.ts");
    assert.match(renderer, /if \(typeof window\.Terminal !== "function"\) \{\s*prepareEarlyTerminal\(\);\s*return;/);
});

test("openSettings stub cannot recurse into itself", () => {
    const renderer = source("src/renderer/panels.ts");
    // The stub delegates to the real editor, never to window.openSettings.
    assert.match(renderer, /return openSettingsReal\(\);/);
    assert.match(renderer, /Settings editor unavailable/);
});

test("uncaughtException handler is reentry-guarded and always exits", () => {
    const boot = source("src/main/boot.ts");
    assert.match(boot, /let uncaughtHandled = false;/);
    assert.match(boot, /if \(uncaughtHandled\) \{/);
    assert.match(boot, /process\.on\("uncaughtException"/);
    // Placeholder extra-tty slots have no close() to call.
    const index = source("src/bun/index.ts");
    assert.match(index, /typeof entry\.close === "function"/);
});

test("lockfile-rewriting install scripts are gone", () => {
    const pkg = JSON.parse(source("package.json"));
    assert.equal(pkg.scripts["install-linux"], undefined);
    assert.equal(pkg.scripts["install-windows"], undefined);
    // The documented setup is bun install + hutch electrobun sync; the
    // Electron-era native rebuild step is gone (Bun.Terminal).
    assert.match(source("README.md"), /hutch electrobun sync/);
    assert.match(source("README.md"), /bun install --frozen-lockfile/);
    assert.doesNotMatch(source("README.md"), /electron-rebuild/);
});

test("geo lookup degrades to null with one download attempt when the DB is unavailable", async () => {
    let loads = 0;
    const geo = createGeoLookup(async () => {
        loads++;
        throw new Error("mirror unreachable");
    });
    // Readiness polling starts the single load attempt and settles
    // true after failure, so netstat/globe are not stalled forever.
    assert.equal(geo.isReady(), false);
    assert.equal(await geo.lookup("8.8.8.8"), null);
    assert.equal(geo.isReady(), true);
    // Repeated lookups/polls never re-attempt the download.
    assert.equal(await geo.lookup("1.1.1.1"), null);
    assert.equal(geo.isReady(), true);
    assert.equal(loads, 1);
});

test("geo lookup returns records and settles ready on success", async () => {
    let loads = 0;
    const geo = createGeoLookup(async () => {
        loads++;
        return { get: (ip) => (ip === "8.8.8.8" ? { location: { latitude: 1, longitude: 2 } } : null) };
    });
    assert.deepEqual(await geo.lookup("8.8.8.8"), { location: { latitude: 1, longitude: 2 } });
    assert.equal(await geo.lookup("9.9.9.9"), null);
    assert.equal(geo.isReady(), true);
    assert.equal(loads, 1);
});
