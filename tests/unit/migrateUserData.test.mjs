import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { tmpDir } from "./fsHelpers.mjs";

const require = createRequire(import.meta.url);
const {
    planUserDataMigration,
    migrateUserData,
    migrationSourceCandidates,
} = require("../../src/lib/migrateUserData.ts");

test("candidates: Linux Electron ~/.config before Electrobun ~/.local/share", () => {
    assert.deepEqual(
        migrationSourceCandidates({
            platform: "linux",
            homeDir: "/home/example",
            appDataDir: "/home/example/.local/share",
            userDataDir: "/home/example/.local/share/io.github.kaede-rs.edex-ui-community/stable",
            env: {},
        }),
        [
            "/home/example/.config/eDEX-UI Community",
            "/home/example/.local/share/eDEX-UI Community",
            "/home/example/.config/eDEX-UI",
            "/home/example/.local/share/eDEX-UI",
        ]
    );
});

test("candidates: Linux respects absolute XDG_CONFIG_HOME, ignores relative/root", () => {
    const base = { platform: "linux", homeDir: "/home/example", appDataDir: "/data" };
    assert.equal(
        migrationSourceCandidates({ ...base, env: { XDG_CONFIG_HOME: "/xdg/config/" } })[0],
        "/xdg/config/eDEX-UI Community"
    );
    for (const bad of ["relative/config", "/", ""]) {
        assert.equal(
            migrationSourceCandidates({ ...base, env: { XDG_CONFIG_HOME: bad } })[0],
            "/home/example/.config/eDEX-UI Community",
            bad
        );
    }
});

test("candidates: Windows Electron %APPDATA% (Roaming) before %LOCALAPPDATA%", () => {
    assert.deepEqual(
        migrationSourceCandidates({
            platform: "win32",
            homeDir: "C:\\Users\\example",
            appDataDir: "C:\\Users\\example\\AppData\\Local",
            env: { APPDATA: "C:\\Users\\example\\AppData\\Roaming" },
        }),
        [
            "C:\\Users\\example\\AppData\\Roaming\\eDEX-UI Community",
            "C:\\Users\\example\\AppData\\Local\\eDEX-UI Community",
            "C:\\Users\\example\\AppData\\Roaming\\eDEX-UI",
            "C:\\Users\\example\\AppData\\Local\\eDEX-UI",
        ]
    );
    // Missing/relative APPDATA falls back to ~/AppData/Roaming.
    for (const env of [{}, { APPDATA: "AppData\\Roaming" }]) {
        assert.equal(
            migrationSourceCandidates({
                platform: "win32",
                homeDir: "C:\\Users\\example",
                appDataDir: "C:\\Users\\example\\AppData\\Local",
                env,
            })[0],
            "C:\\Users\\example\\AppData\\Roaming\\eDEX-UI Community"
        );
    }
});

test("candidates: macOS Electron and Electrobun bases coincide and de-duplicate", () => {
    assert.deepEqual(
        migrationSourceCandidates({
            platform: "darwin",
            homeDir: "/Users/example",
            appDataDir: "/Users/example/Library/Application Support",
            env: {},
        }),
        [
            "/Users/example/Library/Application Support/eDEX-UI Community",
            "/Users/example/Library/Application Support/eDEX-UI",
        ]
    );
});

test("candidates: de-duplicates case-insensitively on Windows, excludes own userData, drops relative", () => {
    assert.deepEqual(
        migrationSourceCandidates({
            platform: "win32",
            homeDir: "C:\\Users\\example",
            appDataDir: "c:\\users\\EXAMPLE\\appdata\\roaming",
            userDataDir: "C:\\Users\\example\\AppData\\Roaming\\eDEX-UI Community",
            env: {},
        }),
        ["C:\\Users\\example\\AppData\\Roaming\\eDEX-UI"]
    );
    assert.deepEqual(
        migrationSourceCandidates({ platform: "linux", homeDir: "", appDataDir: "relative/share", env: {} }),
        []
    );
});

test("plan: copies allowlisted files, skips existing/symlink/unlisted", () => {
    const oldEntries = [
        { rel: "settings.json", type: "file" },
        { rel: "shortcuts.json", type: "file" },
        { rel: "themes", type: "dir" },
        { rel: "themes/custom.json", type: "file" },
        { rel: "themes/evil.json", type: "symlink" },
        { rel: "fonts/mine.woff2", type: "file" },
        { rel: "versions_log.json", type: "file" },
        { rel: "Cache/data", type: "file" },
    ];
    const newEntries = [{ rel: "shortcuts.json", type: "file" }];
    const { copies, skipped } = planUserDataMigration(oldEntries, newEntries);
    assert.deepEqual(copies, ["settings.json", "themes/custom.json", "fonts/mine.woff2"]);
    assert.ok(skipped.includes("shortcuts.json"));
    assert.ok(skipped.includes("themes/evil.json"));
    assert.ok(skipped.includes("versions_log.json"));
});

test("plan: nothing copies under a destination symlink dir", () => {
    const { copies } = planUserDataMigration(
        [
            { rel: "settings.json", type: "file" },
            { rel: "themes/custom.json", type: "file" },
        ],
        [{ rel: "themes", type: "symlink" }]
    );
    assert.deepEqual(copies, ["settings.json"]);
});

function tmpDirs() {
    const base = tmpDir("edex-migrate-");
    const oldDir = path.join(base, "eDEX-UI");
    const newDir = path.join(base, "eDEX-UI Community");
    fs.mkdirSync(oldDir, { recursive: true });
    return { base, oldDir, newDir };
}

test("migrate: copies settings/themes once, never overwrites, old untouched", () => {
    const { base, oldDir, newDir } = tmpDirs();
    try {
        fs.writeFileSync(path.join(oldDir, "settings.json"), '{"theme":"blade"}');
        fs.mkdirSync(path.join(oldDir, "themes"));
        fs.writeFileSync(path.join(oldDir, "themes", "custom.json"), "{}");
        fs.mkdirSync(path.join(newDir, "themes"), { recursive: true });
        fs.writeFileSync(path.join(newDir, "themes", "custom.json"), '{"mine":true}');
        const logs = [];
        const copied = migrateUserData(newDir, oldDir, (m) => logs.push(m));
        assert.deepEqual(copied, ["settings.json"]);
        assert.equal(fs.readFileSync(path.join(newDir, "settings.json"), "utf-8"), '{"theme":"blade"}');
        assert.equal(fs.readFileSync(path.join(newDir, "themes", "custom.json"), "utf-8"), '{"mine":true}');
        assert.ok(fs.existsSync(path.join(oldDir, "settings.json")));
        assert.ok(logs.some((l) => l.includes("copied 1 file")));
        // Second run: new settings exist, no-op.
        assert.deepEqual(
            migrateUserData(newDir, oldDir, () => {}),
            []
        );
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test(
    "migrate: symlinked source files and missing old settings are skipped",
    { skip: process.platform === "win32" ? "win32: symlink creation needs privilege" : false },
    () => {
        const { base, oldDir, newDir } = tmpDirs();
        try {
            const outside = path.join(base, "outside.json");
            fs.writeFileSync(outside, "{}");
            fs.writeFileSync(path.join(oldDir, "settings.json"), "{}");
            fs.mkdirSync(path.join(oldDir, "themes"));
            fs.symlinkSync(outside, path.join(oldDir, "themes", "linked.json"), "file");
            const copied = migrateUserData(newDir, oldDir, () => {});
            assert.deepEqual(copied, ["settings.json"]);
            assert.ok(!fs.existsSync(path.join(newDir, "themes", "linked.json")));

            const empty = tmpDirs();
            try {
                assert.deepEqual(
                    migrateUserData(empty.newDir, empty.oldDir, () => {}),
                    []
                );
            } finally {
                fs.rmSync(empty.base, { recursive: true, force: true });
            }
        } finally {
            fs.rmSync(base, { recursive: true, force: true });
        }
    }
);

// Explicit timeout: the cap is a fixed 10000 files (no injection
// seam), so this copies 10000 real files; under parallel load
// that passes the 5s default test timeout.
test("migrate: copy-cap tail counts as failure, holds marker, lands next boot", { timeout: 60000 }, () => {
    const { base, oldDir, newDir } = tmpDirs();
    try {
        fs.writeFileSync(path.join(oldDir, "settings.json"), '{"theme":"blade"}');
        fs.mkdirSync(path.join(oldDir, "themes"));
        // Hardlinks to one seed: creating 10001 files is setup,
        // not the behaviour under test (the copies still land as
        // independent files). Seed sits outside oldDir so it is
        // not itself a migration candidate.
        const seed = path.join(base, "seed.json");
        fs.writeFileSync(seed, "{}");
        for (let i = 0; i < 10001; i++) {
            fs.linkSync(seed, path.join(oldDir, "themes", `t${i}.json`));
        }
        const marker = path.join(newDir, ".edex-migration-pending");
        const copied = migrateUserData(newDir, oldDir, () => {});
        assert.equal(copied.length, 10000, "per-boot copy cap");
        assert.ok(copied.includes("settings.json"), "settings not deferred past the cap");
        assert.equal(fs.readFileSync(path.join(newDir, "settings.json"), "utf-8"), '{"theme":"blade"}');
        assert.equal(fs.existsSync(marker), true, "deferred tail holds the pending marker");
        const resumed = migrateUserData(newDir, oldDir, () => {});
        assert.equal(resumed.length, 2, "deferred themes land on the next boot");
        assert.equal(fs.readdirSync(path.join(newDir, "themes")).length, 10001);
        assert.equal(fs.existsSync(marker), false, "marker cleared once the tail lands");
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("migrate: unenumerated deep items hold the marker instead of stranding silently", () => {
    const { base, oldDir, newDir } = tmpDirs();
    try {
        fs.writeFileSync(path.join(oldDir, "settings.json"), "{}");
        const deep = path.join(oldDir, "themes", "a", "b", "c", "d", "e", "f", "g", "h", "i");
        fs.mkdirSync(deep, { recursive: true });
        fs.writeFileSync(path.join(deep, "deep.json"), "{}");
        const copied = migrateUserData(newDir, oldDir, () => {});
        assert.deepEqual(copied, ["settings.json"]);
        assert.equal(
            fs.existsSync(path.join(newDir, ".edex-migration-pending")),
            true,
            "depth-truncated source keeps the pending marker"
        );
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("migrate: vanished source settings drop the pending marker", () => {
    const { base, oldDir, newDir } = tmpDirs();
    try {
        fs.mkdirSync(newDir, { recursive: true });
        fs.writeFileSync(path.join(newDir, "settings.json"), "{}");
        const marker = path.join(newDir, ".edex-migration-pending");
        fs.writeFileSync(marker, `${path.resolve(oldDir)}\n0`);
        // Old userData deleted after a partial migration: no
        // settings.json to resume from, marker must not stick.
        assert.deepEqual(
            migrateUserData(newDir, oldDir, () => {}),
            []
        );
        assert.equal(fs.existsSync(marker), false);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("migration plan: '..' is a segment check, my..theme.json copies", () => {
    const { copies, skipped } = planUserDataMigration(
        [
            { rel: "themes/my..theme.json", type: "file" },
            { rel: "themes/../settings.json", type: "file" },
            { rel: "themes/..hidden.json", type: "file" },
        ],
        []
    );
    assert.deepEqual(copies, ["themes/my..theme.json", "themes/..hidden.json"]);
    assert.deepEqual(skipped, ["themes/../settings.json"]);
});

test("migration copy: content and mode land, no temp left, existing dest kept", (t) => {
    const base = tmpDir("edex-migrate-atomic-");
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const oldDir = path.join(base, "old");
    const newDir = path.join(base, "new");
    fs.mkdirSync(path.join(oldDir, "themes"), { recursive: true });
    fs.mkdirSync(path.join(newDir, "themes"), { recursive: true });
    fs.writeFileSync(path.join(oldDir, "settings.json"), '{"shell":"bash"}', { mode: 0o600 });
    fs.writeFileSync(path.join(oldDir, "themes", "my..theme.json"), "{}");
    fs.writeFileSync(path.join(oldDir, "themes", "keep.json"), "old");
    fs.writeFileSync(path.join(newDir, "themes", "keep.json"), "new");
    const copied = migrateUserData(newDir, oldDir, () => {});
    assert.deepEqual(copied.sort(), ["settings.json", "themes/my..theme.json"]);
    assert.equal(fs.readFileSync(path.join(newDir, "settings.json"), "utf-8"), '{"shell":"bash"}');
    if (process.platform !== "win32") {
        assert.equal(fs.statSync(path.join(newDir, "settings.json")).mode & 0o777, 0o600);
    }
    assert.equal(fs.readFileSync(path.join(newDir, "themes", "keep.json"), "utf-8"), "new");
    const leftovers = [
        ...fs.readdirSync(newDir),
        ...fs.readdirSync(path.join(newDir, "themes")).map((name) => `themes/${name}`),
    ].filter((name) => name.includes("tmp"));
    assert.deepEqual(leftovers, [], "no migration temp files left behind");
});
