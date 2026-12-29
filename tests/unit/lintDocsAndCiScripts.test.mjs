import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { copyTree, indexHtml } from "../../tools/build-view.ts";
import { lintSteps, runLintSteps } from "../../tools/lint.ts";

const root = path.join(import.meta.dirname, "..", "..");
const posixOnly = {
    skip: process.platform === "win32" ? "win32: bash script fixtures; CI legs exercise them" : false,
};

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
// terminal lines; a second boot against the same profile is
// refused by the single-instance lock, as main does.
function smokeFixture({ terminalLine = true } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-launch-smoke-"));
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "Xvfb"), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(bin, "Xvfb"), 0o755);
    const launcher = path.join(dir, "launcher");
    fs.writeFileSync(
        launcher,
        [
            "#!/bin/sh",
            'if [ -f "$HOME/.smoke-booted" ]; then',
            '    echo "[fatal] Error: Another instance of eDEX is already running. Cannot proceed."',
            "    exit 1",
            "fi",
            'touch "$HOME/.smoke-booted"',
            'mkdir -p "$HOME/userData"',
            'echo "{}" > "$HOME/userData/settings.json"',
            'echo "[]" > "$HOME/userData/shortcuts.json"',
            'echo "[info] Shell found at /bin/bash"',
            ...(terminalLine ? ['echo "[success] Terminal back-end initialized!"'] : []),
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
            RUNNER_OS: "Linux",
            EDEX_SMOKE_HOME: profile,
        },
    });
}

test(
    "launch-smoke.sh: shell/terminal logs, second-instance refusal and profile seeding pass",
    { ...posixOnly, timeout: 60000 },
    () => {
        const result = smokeFixture();
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stdout, /second-instance check: pass/);
        assert.match(result.stdout, /profile seed check: pass/);
    }
);

test("launch-smoke.sh: connected frontend without terminal back-end fails", { ...posixOnly, timeout: 60000 }, () => {
    const result = smokeFixture({ terminalLine: false });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /terminal back-end never initialized/);
});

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
