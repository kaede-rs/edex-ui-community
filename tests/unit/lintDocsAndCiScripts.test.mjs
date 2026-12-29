import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { copyTree, indexHtml } from "../../tools/build-view.ts";
import { assertLintBunVersion, lintSteps, runLintSteps } from "../../tools/lint.ts";
import { posixOnlyOptions, root } from "./ciTestHelpers.mjs";

const posixOnly = posixOnlyOptions("win32: bash script fixtures; CI legs exercise them");

test("build-view staging copies from the cache: editing staged output cannot corrupt it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edex-copytree-"));
    const cache = path.join(dir, "cache");
    const staged = path.join(dir, "view");
    fs.mkdirSync(path.join(cache, "sub"), { recursive: true });
    fs.writeFileSync(path.join(cache, "main.js"), "cached bytes\n");
    fs.writeFileSync(path.join(cache, "sub", "lib.js"), "lib bytes\n");
    copyTree(cache, staged);
    // In-place edit of the staged file (same inode if hardlinked).
    fs.writeFileSync(path.join(staged, "main.js"), "corrupted\n");
    assert.equal(fs.readFileSync(path.join(cache, "main.js"), "utf8"), "cached bytes\n");
    assert.equal(fs.readFileSync(path.join(staged, "sub", "lib.js"), "utf8"), "lib bytes\n");
    const cacheIno = fs.statSync(path.join(cache, "main.js")).ino;
    const stagedIno = fs.statSync(path.join(staged, "main.js")).ino;
    if (cacheIno !== 0 && stagedIno !== 0) assert.notEqual(stagedIno, cacheIno);
});

test("build-view index.html declares its language", () => {
    assert.match(indexHtml(), /<html lang="en">/);
});

test("lint version guard: Bun < 1.5 fails instead of recursing into the lint script", () => {
    // Pre-1.5 Bun reads `bun lint` as the package.json script
    // name, so the first lint step re-spawned `bun run lint`
    // without bound; the guard must reject those versions and
    // name the floor, and the entry point must call it before
    // any step spawns (source pin: the guard is only reachable
    // through import.meta.main, which tests cannot enter).
    assert.throws(() => assertLintBunVersion("1.4.4"), /lint requires Bun >= 1\.5\.0 \(running 1\.4\.4\)/);
    assert.throws(() => assertLintBunVersion("1.4.99"), /Bun >= 1\.5\.0/);
    assert.throws(() => assertLintBunVersion("0.9.0"), /Bun >= 1\.5\.0/);
    assert.doesNotThrow(() => assertLintBunVersion("1.5.0"));
    assert.doesNotThrow(() => assertLintBunVersion("2.0.0"));
    assert.doesNotThrow(() => assertLintBunVersion());
    const lint = fs.readFileSync(path.join(root, "tools", "lint.ts"), "utf8");
    assert.ok(
        lint.indexOf("assertLintBunVersion();") < lint.indexOf("runLintSteps(lintSteps"),
        "version guard runs before the lint steps spawn"
    );
});

test("lint steps are the four independent checks", () => {
    assert.deepEqual(
        lintSteps("bun").map((step) => step.name),
        ["bun lint --no-script .", "bun check", "svelte-check --incremental", "bun fmt --check"]
    );
});

test("lint runner: a failing step fails the run, other steps still report whole", async () => {
    let out = "";
    const code = await runLintSteps(
        [
            { name: "ok-step", argv: [process.execPath, "-e", "console.log('ok output')"] },
            { name: "bad-step", argv: [process.execPath, "-e", "console.error('bad output'); process.exit(3)"] },
        ],
        (text) => {
            out += text;
        }
    );
    assert.equal(code, 1);
    assert.match(out, /==> ok-step\nok output\n/);
    assert.match(out, /==> bad-step\nbad output\n==> bad-step failed \(exit 3\)\n/);

    let okOut = "";
    const okCode = await runLintSteps(
        [{ name: "only", argv: [process.execPath, "-e", "console.log('fine')"] }],
        (text) => {
            okOut += text;
        }
    );
    assert.equal(okCode, 0);
    assert.match(okOut, /==> only\nfine\n/);
});

test("SECURITY.md documents theme/keyboard trust and SHA256SUMS verification", () => {
    // Source-string assert kept on purpose: the document itself is
    // the contract users follow; there is no behaviour to execute.
    const security = fs.readFileSync(path.join(root, "SECURITY.md"), "utf8");
    assert.match(security, /injectCSS/);
    assert.match(security, /only\s+install ones you trust/);
    assert.match(security, /sha256sum --check -/);
    assert.match(security, /shasum -a 256 --check -/);
    assert.match(security, /Get-FileHash/);
    assert.match(security, /Clipboard read\/write/);
    // The weakened Chromium hardening switches are residual
    // risks, named so the config flags cannot drift undocumented.
    assert.match(security, /--ignore-gpu-blocklist/);
    assert.match(security, /--enable-unsafe-swiftshader/);
    assert.match(security, /--change-stack-guard-on-fork=disable/);
});

test("CONTRIBUTING.md documents the pin policy in one place", () => {
    // Source-string assert kept on purpose: as above, the document
    // is the contract.
    const contributing = fs.readFileSync(path.join(root, "CONTRIBUTING.md"), "utf8");
    assert.match(contributing, /## Dependency and toolchain pins/);
    assert.match(contributing, /mime-types.*pretty-bytes|parity oracles/s);
    assert.match(contributing, /@types\/bun.*\.bun-version/s);
    assert.match(contributing, /engines\.bun/);
    // Promotion criteria live here, not in ci.yml (pinned from
    // the ci.yml side in buildBundlesAndCiTools).
    assert.match(contributing, /### Launch-smoke promotion/);
    assert.match(contributing, /3 consecutive green runs/);
    assert.match(contributing, /Launch-smoke promotion tracking: <slug>/);
    assert.match(contributing, /unrecorded is uncounted/);
    assert.match(contributing, /no macOS seed warning/);
    assert.match(contributing, /fallback-launcher warning.*does not count/s);
    // Sizes/versions are approximate or referenced to their
    // pin files, never exact literals that rot in place.
    assert.doesNotMatch(contributing, /198,563,462/);
    assert.doesNotMatch(contributing, /Electrobun 2\.0\.8/);
});

test("launch-smoke.sh without arguments is a usage error, not an unbound variable", posixOnly, () => {
    const result = spawnSync("/bin/bash", [path.join(root, ".github", "scripts", "launch-smoke.sh")], {
        encoding: "utf8",
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /usage: launch-smoke\.sh/);
});

// Fake launcher for the launch-smoke verdicts beyond frontend
// connect: first boot seeds the profile and logs the shell /
// terminal / process-shape / sysinfo / shortcut lines main
// logs; a second boot against the same profile is refused by
// the single-instance lock, as main does. Options remove or
// corrupt one verdict input at a time. seedMode "real-home"
// simulates macOS ignoring the $HOME redirect: seed files land
// under the real home's Application Support instead (the
// fixture passes that home via EDEX_FIXTURE_REAL_HOME, since
// the script has already replaced $HOME by launch time);
// "stale-real-home" pre-seeds them with an old mtime and the
// launcher seeds nothing.
function smokeFixture({
    terminalLine = true,
    shape = "bun-entry",
    sysinfoLine = true,
    shortcutLine = "Global shortcuts registered: 12 (failed: 0)",
    seedMode = "profile",
    runnerOs = "Linux",
    secondMode = "lock",
} = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-launch-smoke-"));
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "Xvfb"), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(bin, "Xvfb"), 0o755);
    const realHome = path.join(dir, "real-home");
    const realSeedDir = path.join(realHome, "Library", "Application Support", "edex-fixture");
    if (seedMode === "stale-real-home") {
        fs.mkdirSync(realSeedDir, { recursive: true });
        for (const name of ["settings.json", "shortcuts.json"]) {
            const file = path.join(realSeedDir, name);
            fs.writeFileSync(file, "{}");
            const old = new Date(Date.now() - 60 * 60 * 1000);
            fs.utimesSync(file, old, old);
        }
    }
    const seedLines =
        seedMode === "profile"
            ? [
                  'mkdir -p "$HOME/userData"',
                  'echo "{}" > "$HOME/userData/settings.json"',
                  'echo "[]" > "$HOME/userData/shortcuts.json"',
              ]
            : seedMode === "real-home"
              ? [
                    'mkdir -p "$EDEX_FIXTURE_REAL_HOME/Library/Application Support/edex-fixture"',
                    'echo "{}" > "$EDEX_FIXTURE_REAL_HOME/Library/Application Support/edex-fixture/settings.json"',
                    'echo "[]" > "$EDEX_FIXTURE_REAL_HOME/Library/Application Support/edex-fixture/shortcuts.json"',
                ]
              : [];
    const launcher = path.join(dir, "launcher");
    fs.writeFileSync(
        launcher,
        [
            "#!/bin/sh",
            'if [ -f "$HOME/.smoke-booted" ]; then',
            ...(secondMode === "lock"
                ? [
                      '    echo "[fatal] Error: Another instance of eDEX is already running. Cannot proceed."',
                      "    exit 1",
                  ]
                : [
                      // macOS CEF singleton absorbs the launch
                      // before JS: exit 0, existing-session line,
                      // and (unless booted) no [start] marker.
                      '    echo "Opening in existing browser session."',
                      ...(secondMode === "cef-booted" ? ['    echo "[start] booted anyway"'] : []),
                      "    exit 0",
                  ]),
            "fi",
            'touch "$HOME/.smoke-booted"',
            ...seedLines,
            `echo "[info] Process: shape=${shape} exec=bun argv=[--nointro]"`,
            'echo "[info] Shell found at /bin/bash"',
            ...(terminalLine ? ['echo "[success] Terminal back-end initialized!"'] : []),
            ...(sysinfoLine ? ['echo "[info] systeminformation worker first response 42ms after spawn"'] : []),
            ...(shortcutLine ? [`echo "[info] ${shortcutLine}"`] : []),
            'echo "[success] Connected to frontend!"',
            "exec sleep 30",
            "",
        ].join("\n")
    );
    fs.chmodSync(launcher, 0o755);
    const profile = path.join(dir, "profile");
    fs.mkdirSync(profile);
    return spawnSync("/bin/bash", [path.join(root, ".github", "scripts", "launch-smoke.sh"), "launch.log", launcher], {
        cwd: dir,
        encoding: "utf8",
        env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            HOME: realHome,
            RUNNER_OS: runnerOs,
            EDEX_SMOKE_HOME: profile,
            EDEX_FIXTURE_REAL_HOME: realHome,
            // Shrink the log-line waits: the fixture logs at
            // boot or never, so the CI caps only slow the test.
            EDEX_SMOKE_SYSINFO_WAIT: "2",
            EDEX_SMOKE_SHORTCUT_WAIT: "1",
        },
    });
}

test(
    "launch-smoke.sh: shell/terminal/shape/sysinfo/shortcut logs, second-instance refusal and profile seeding pass",
    { ...posixOnly, timeout: 60000 },
    () => {
        const result = smokeFixture();
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stdout, /second-instance check: pass/);
        assert.match(
            result.stdout,
            /profile seed check: pass \(found: settings\.json:profile shortcuts\.json:profile\)/
        );
        assert.doesNotMatch(result.stdout, /no 'Global shortcuts registered' line/);
    }
);

test(
    "launch-smoke.sh: macOS CEF singleton second launch passes, booted second launch fails",
    { ...posixOnly, timeout: 60000 },
    () => {
        const absorbed = smokeFixture({ runnerOs: "macOS", secondMode: "cef-singleton" });
        assert.equal(absorbed.status, 0, absorbed.stdout + absorbed.stderr);
        assert.match(absorbed.stdout, /second-instance check: pass/);
        const booted = smokeFixture({ runnerOs: "macOS", secondMode: "cef-booted" });
        assert.equal(booted.status, 1, booted.stdout + booted.stderr);
        assert.match(booted.stdout, /second-instance check: fail/);
    }
);

test("launch-smoke.sh: connected frontend without terminal back-end fails", { ...posixOnly, timeout: 60000 }, () => {
    const result = smokeFixture({ terminalLine: false });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /terminal back-end never initialized/);
});

test("launch-smoke.sh: unrelaunchable shape and silent sysinfo worker fail", { ...posixOnly, timeout: 60000 }, () => {
    // launcher-with-entry must not match the launcher prefix.
    const result = smokeFixture({ shape: "launcher-with-entry", sysinfoLine: false });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /process shape is not bun-entry\/launcher/);
    assert.match(result.stdout, /sysinfo worker never answered/);
});

test(
    "launch-smoke.sh: shortcut line is required, failed=0 and at least 12 registered",
    { ...posixOnly, timeout: 60000 },
    () => {
        const failed = smokeFixture({ shortcutLine: "Global shortcuts registered: 10 (failed: 2)" });
        assert.equal(failed.status, 1, failed.stdout + failed.stderr);
        assert.match(failed.stdout, /global shortcut registration failed for 2 shortcut\(s\)/);

        const absent = smokeFixture({ shortcutLine: null });
        assert.equal(absent.status, 1, absent.stdout + absent.stderr);
        assert.match(absent.stdout, /::error::no 'Global shortcuts registered' line/);

        const few = smokeFixture({ shortcutLine: "Global shortcuts registered: 3 (failed: 0)" });
        assert.equal(few.status, 1, few.stdout + few.stderr);
        assert.match(few.stdout, /only 3 global shortcut\(s\) registered, expected at least 12/);
    }
);

test(
    "launch-smoke.sh: macOS seed files in the real home count, stale ones do not",
    { ...posixOnly, timeout: 60000 },
    () => {
        const fresh = smokeFixture({ runnerOs: "macOS", seedMode: "real-home" });
        assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr);
        assert.match(
            fresh.stdout,
            /profile seed check: pass \(found: settings\.json:real-home shortcuts\.json:real-home\)/
        );

        const stale = smokeFixture({ runnerOs: "macOS", seedMode: "stale-real-home" });
        assert.equal(stale.status, 0, stale.stdout + stale.stderr);
        assert.match(stale.stdout, /profile seed check: warn/);
        assert.match(stale.stdout, /seed files not found under the smoke profile or fresh in the real home/);
    }
);

test("verify-artifacts.sh fails closed on an empty arch report", posixOnly, (t) => {
    if (spawnSync("tar", ["--version"], { encoding: "utf8" }).error) return t.skip("tar not available");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-verify-empty-arch-"));
    const artifacts = path.join(dir, "artifacts");
    fs.mkdirSync(path.join(dir, ".github", "scripts"), { recursive: true });
    fs.mkdirSync(artifacts, { recursive: true });
    fs.copyFileSync(
        path.join(root, ".github", "scripts", "ci-helpers.sh"),
        path.join(dir, ".github", "scripts", "ci-helpers.sh")
    );
    const stage = path.join(dir, "stage");
    fs.mkdirSync(stage, { recursive: true });
    fs.writeFileSync(path.join(stage, "installer"), "fake installer\n");
    execFileSync("tar", ["-czf", path.join(artifacts, "linux-x64-eDEX-Setup.tar.gz"), "-C", stage, "./installer"]);
    fs.writeFileSync(path.join(artifacts, "stable-linux-x64-v1.tar.zst"), "payload");
    fs.writeFileSync(path.join(artifacts, "stable-linux-x64-update.json"), "{}");
    fs.writeFileSync(path.join(artifacts, "stable-linux-x64-checksum.json"), "{}");
    // file(1) stub that produces no report at all.
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "file"), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(bin, "file"), 0o755);
    const result = spawnSync(
        "/bin/bash",
        [
            path.join(root, ".github", "scripts", "verify-artifacts.sh"),
            "artifacts/*-Setup.tar.gz",
            "linux-x64-",
            "stable-linux-x64-update.json",
            "x86-64",
        ],
        {
            cwd: dir,
            encoding: "utf8",
            env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_OS: "Linux", RUNNER_TEMP: dir },
        }
    );
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /installer arch report is empty/);
});
