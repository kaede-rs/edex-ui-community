import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { posixOnlyOptions, root } from "./ciTestHelpers.mjs";

// .github/scripts/ci-helpers.sh: candidate discovery extracted from
// ci.yml. Fallback picks must warn with the real name; bun/helper
// binaries must never be picked. The bash-helper tests are POSIX
// only (/bin/bash, exec bits, sudo stub); on win32 the CI legs
// themselves exercise these helpers for real, which substitutes
// for the fixture tests. The CI config pins at the bottom are
// plain string asserts and run on win32 too.
const helpers = path.join(root, ".github", "scripts", "ci-helpers.sh");
const posixOnly = posixOnlyOptions("win32: ci-helpers.sh needs /bin/bash + POSIX exec bits; CI実走で代替");

function run(script, env = {}) {
    return execFileSync("/bin/bash", ["-c", `. ${JSON.stringify(helpers)}\n${script}`], {
        encoding: "utf8",
        env: { ...process.env, ...env },
    });
}

function fixture(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-helpers-"));
    for (const [name, mode] of Object.entries(files)) {
        const file = path.join(dir, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "");
        fs.chmodSync(file, mode);
    }
    return dir;
}

test("find_setup_exe prefers Setup, never bun/helper, warns on fallback", posixOnly, () => {
    const dir = fixture({ "bun.exe": 0o755, "x-helper.exe": 0o755, "app.exe": 0o755 });
    const fallback = run(`find_setup_exe ${JSON.stringify(dir)} "pre " " post"; echo "PICK:$FOUND_CANDIDATE"`);
    assert.match(fallback, /::warning::pre .*app\.exe post/);
    assert.match(fallback, new RegExp(`PICK:${dir}/app\\.exe`));

    fs.writeFileSync(path.join(dir, "eDEX-Setup.exe"), "");
    const preferred = run(`find_setup_exe ${JSON.stringify(dir)} "pre " " post"; echo "PICK:$FOUND_CANDIDATE"`);
    assert.doesNotMatch(preferred, /::warning::/);
    assert.match(preferred, /PICK:.*eDEX-Setup\.exe/);
});

test("find_app_binary prefers app-named executable, warns on fallback, any skips exec filter", posixOnly, () => {
    const dir = fixture({ bun: 0o755, "x-helper": 0o755, other: 0o755, launcher: 0o644 });
    const fallback = run(`find_app_binary ${JSON.stringify(dir)} MyApp "pre " " post"; echo "PICK:$FOUND_CANDIDATE"`);
    assert.match(fallback, /::warning::pre .*other post/);
    assert.match(fallback, new RegExp(`PICK:${dir}/other`));

    const any = run(`find_app_binary ${JSON.stringify(dir)} MyApp "pre " " post" "" any; echo "PICK:$FOUND_CANDIDATE"`);
    assert.doesNotMatch(any, /::warning::/);
    assert.match(any, new RegExp(`PICK:${dir}/launcher`));

    // "any" drops the executable filter on the fallback too (the
    // arch check only lipos the pick); without it, a lone
    // non-executable binary is not picked at all.
    const bare = fixture({ bun: 0o755, "x-helper": 0o755, other: 0o644 });
    const anyFallback = run(
        `find_app_binary ${JSON.stringify(bare)} MyApp "pre " " post" "" any; echo "PICK:$FOUND_CANDIDATE"`
    );
    assert.match(anyFallback, /::warning::pre .*other post/);
    assert.match(anyFallback, new RegExp(`PICK:${bare}/other`));
    const noPick = run(`find_app_binary ${JSON.stringify(bare)} MyApp "pre " " post"; echo "PICK:$FOUND_CANDIDATE"`);
    assert.match(noPick, /PICK:\s*$/m);
});

test("find_dev_launcher prefers launcher, falls back with warning, never bun/helper", posixOnly, () => {
    const log = path.join(os.tmpdir(), `ci-helpers-launcher-${process.pid}.log`);
    fs.writeFileSync(log, "");
    const pick = (dir) =>
        run(`find_dev_launcher ${JSON.stringify(dir)} ${JSON.stringify(log)}; echo "PICK:$FOUND_CANDIDATE"`);

    const plain = fixture({ "x/bin/launcher": 0o755, "x/bin/bun": 0o755 });
    assert.match(pick(plain), /PICK:.*\/launcher\n/);
    assert.equal(fs.readFileSync(log, "utf8"), "", "preferred pick warns nothing");

    const app = fixture({
        "x.app/Contents/MacOS/bun": 0o755,
        "x.app/Contents/MacOS/helper": 0o755,
        "x.app/Contents/MacOS/eDEX-UI": 0o755,
    });
    assert.match(pick(app), /PICK:.*eDEX-UI\n/);
    assert.match(
        fs.readFileSync(log, "utf8"),
        /::warning::launcher fallback \(\.app Contents\/MacOS, app-named\/eDEX\): .*eDEX-UI/
    );

    const win = fixture({ "x/bin/bun.exe": 0o644, "x/bin/app-helper.exe": 0o644, "x/bin/other.exe": 0o644 });
    assert.match(pick(win), /PICK:.*other\.exe\n/);
    assert.match(fs.readFileSync(log, "utf8"), /first non-bun\/non-helper exe under bin\//);

    const none = fixture({ "x/bin/bun.exe": 0o644, "x/bin/app-helper.exe": 0o644 });
    assert.match(pick(none), /PICK:\s*$/m);
});

test("expand_archive_zip fails closed with caller error + diagnostics when tools are missing", posixOnly, () => {
    const out = run(`expand_archive_zip a.zip dest "::error::cannot extract" || echo "EXIT:$?"`, {
        PATH: "/nonexistent",
    });
    assert.match(out, /::error::cannot extract/);
    assert.match(out, /PATH=\/nonexistent/);
    assert.match(out, /EXIT:1/);
});

test("install_linux_deps puts extras before the shared package set", posixOnly, () => {
    const dir = fixture({ sudo: 0o755 });
    fs.writeFileSync(path.join(dir, "sudo"), '#!/bin/sh\necho "SUDO:$@"\n');
    const out = run("install_linux_deps xvfb imagemagick", { PATH: `${dir}:${process.env.PATH}` });
    assert.match(out, /SUDO:apt-get update/);
    assert.match(
        out,
        /SUDO:apt-get install -y xvfb imagemagick libgtk-3-dev libwebkit2gtk-4\.1-dev libayatana-appindicator3-dev librsvg2-dev/
    );
});

// .github/scripts/verify-artifacts.sh: the build leg's verify
// step, extracted from ci.yml. Fixture artifacts are text files,
// so the expected arch token is file(1)'s "ASCII"; the checksum
// tool is stubbed through a fake `bun` on PATH (the real tool is
// exercised by CI itself and its set assertion is what is under
// test here). Needs tar/zstd/file, which the verify step itself
// requires on every runner.
test("verify-artifacts.sh: exact set + arch passes; prefix/arch/extra-stable/SHA-set fail", posixOnly, (t) => {
    for (const tool of ["tar", "zstd", "file"]) {
        if (spawnSync(tool, ["--version"], { encoding: "utf8" }).error) {
            return t.skip(`${tool} not available for the verify fixture`);
        }
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-verify-"));
    const artifacts = path.join(dir, "artifacts");
    fs.mkdirSync(artifacts, { recursive: true });
    // The script sources ci-helpers.sh relative to the repo root.
    fs.mkdirSync(path.join(dir, ".github", "scripts"), { recursive: true });
    fs.copyFileSync(helpers, path.join(dir, ".github", "scripts", "ci-helpers.sh"));
    const stage = path.join(dir, "stage");
    fs.mkdirSync(path.join(stage, "bin", "cef"), { recursive: true });
    fs.writeFileSync(path.join(stage, "installer"), "fake installer\n");
    fs.writeFileSync(path.join(stage, "bin", "bun"), "fake bun\n");
    fs.writeFileSync(path.join(stage, "bin", "launcher"), "fake launcher\n");
    fs.writeFileSync(path.join(stage, "bin", "cef", "libcef.so"), "fake cef\n");
    execFileSync("tar", ["-czf", path.join(artifacts, "linux-x64-eDEX-Setup.tar.gz"), "-C", stage, "./installer"]);
    const payloadTar = execFileSync("tar", ["-cf", "-", "-C", stage, "bin"]);
    execFileSync("zstd", ["-q", "-o", path.join(artifacts, "stable-linux-x64-v1.tar.zst")], { input: payloadTar });
    fs.writeFileSync(path.join(artifacts, "stable-linux-x64-update.json"), "{}");
    fs.writeFileSync(path.join(artifacts, "stable-linux-x64-checksum.json"), "{}");
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
        path.join(bin, "bun"),
        [
            "#!/bin/sh",
            "cd artifacts || exit 1",
            'if [ "$EDEX_STUB_SUMS" = wrong ]; then printf "deadbeef  only-this.txt\\n" > SHA256SUMS; exit 0; fi',
            // Hash values are verified now (fail-closed), so the
            // stub writes real sums like the checksum tool does.
            "if command -v sha256sum > /dev/null 2>&1; then sha256sum *-Setup.tar.gz stable-* > SHA256SUMS;",
            "else shasum -a 256 *-Setup.tar.gz stable-* > SHA256SUMS; fi",
            "",
        ].join("\n")
    );
    fs.chmodSync(path.join(bin, "bun"), 0o755);

    const script = path.join(root, ".github", "scripts", "verify-artifacts.sh");
    const runVerify = (args, env = {}) =>
        spawnSync("/bin/bash", [script, ...args], {
            cwd: dir,
            encoding: "utf8",
            env: {
                ...process.env,
                PATH: `${bin}:${process.env.PATH}`,
                RUNNER_OS: "Linux",
                RUNNER_TEMP: dir,
                ...env,
            },
        });
    const good = ["artifacts/*-Setup.tar.gz", "linux-x64-", "stable-linux-x64-update.json", "ASCII"];

    const ok = runVerify(good);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /installer arch report: .*ASCII/);
    assert.match(ok.stdout, /bundled binary arch-checked: bin\/bun/);
    assert.match(ok.stdout, /bundled binary arch-checked: bin\/cef\/libcef\.so/);
    assert.match(ok.stdout, /bundled binary arch-checked: bin\/launcher/);

    // Payload without a launcher: the binary the OS starts is
    // arch-checked too, so its absence fails closed.
    fs.rmSync(path.join(stage, "bin", "launcher"));
    const noLauncherTar = execFileSync("tar", ["-cf", "-", "-C", stage, "bin"]);
    execFileSync("zstd", ["-q", "-f", "-o", path.join(artifacts, "stable-linux-x64-v1.tar.zst")], {
        input: noLauncherTar,
    });
    const noLauncher = runVerify(good);
    assert.equal(noLauncher.status, 1, noLauncher.stdout + noLauncher.stderr);
    assert.match(noLauncher.stdout, /or launcher \(0 member\(s\)\) to arch-check/);
    fs.writeFileSync(path.join(stage, "bin", "launcher"), "fake launcher\n");
    const restoredTar = execFileSync("tar", ["-cf", "-", "-C", stage, "bin"]);
    execFileSync("zstd", ["-q", "-f", "-o", path.join(artifacts, "stable-linux-x64-v1.tar.zst")], {
        input: restoredTar,
    });

    const badPrefix = runVerify([good[0], "win-x64-", good[2], good[3]]);
    assert.equal(badPrefix.status, 1);
    assert.match(badPrefix.stdout, /does not start with expected prefix win-x64-/);

    const badArch = runVerify([good[0], good[1], good[2], "x86-64"]);
    assert.equal(badArch.status, 1);
    assert.match(badArch.stdout, /installer binary arch does not contain expected x86-64/);

    fs.writeFileSync(path.join(artifacts, "stable-extra.txt"), "stray");
    const extra = runVerify(good);
    assert.equal(extra.status, 1);
    assert.match(extra.stdout, /expected exactly 3 stable-\* files/);
    fs.rmSync(path.join(artifacts, "stable-extra.txt"));

    const wrongSums = runVerify(good, { EDEX_STUB_SUMS: "wrong" });
    assert.equal(wrongSums.status, 1);
    assert.match(wrongSums.stdout, /SHA256SUMS covers a different file set than the upload/);

    assert.equal(runVerify([]).status, 2, "usage error without the four matrix arguments");
});

// .github/scripts/check-pins.sh: pin extraction from the three
// single sources + staleness verdict, with curl stubbed by URL.
test("check-pins.sh: current pins pass, a behind pin and an API failure go red", posixOnly, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-pins-"));
    fs.writeFileSync(path.join(dir, ".bun-version"), "1.5.0\n");
    fs.writeFileSync(
        path.join(dir, "hutch.config.ts"),
        'export default {\n    electrobun: { version: "2.0.8" },\n    packageManager: "bun",\n};\n'
    );
    fs.mkdirSync(path.join(dir, ".github", "actions", "setup-hutch"), { recursive: true });
    fs.writeFileSync(
        path.join(dir, ".github", "actions", "setup-hutch", "action.yml"),
        [
            "inputs:",
            "    version:",
            "        description: Hutch version to install",
            '        default: "0.31.0"',
            "    install-sh-sha256:",
            '        default: "deadbeef"',
            "",
        ].join("\n")
    );
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
        path.join(bin, "curl"),
        [
            "#!/bin/sh",
            'if [ "$EDEX_CURL_FAIL" = 1 ]; then exit 22; fi',
            'for arg in "$@"; do url="$arg"; done',
            'case "$url" in',
            '    *oven-sh/bun*) printf \'{"tag_name": "%s"}\\n\' "$EDEX_TAG_BUN" ;;',
            '    *blackboardsh/electrobun*) printf \'{"tag_name": "%s"}\\n\' "$EDEX_TAG_ELECTROBUN" ;;',
            '    *hutch.blackboard.sh*) printf \'{"version": "%s"}\\n\' "$EDEX_TAG_HUTCH" ;;',
            "    *) exit 22 ;;",
            "esac",
            "",
        ].join("\n")
    );
    fs.chmodSync(path.join(bin, "curl"), 0o755);

    const script = path.join(root, ".github", "scripts", "check-pins.sh");
    const runPins = (env = {}) =>
        spawnSync("/bin/bash", [script], {
            cwd: dir,
            encoding: "utf8",
            env: {
                ...process.env,
                PATH: `${bin}:${process.env.PATH}`,
                GH_TOKEN: "",
                EDEX_TAG_BUN: "bun-v1.5.0",
                EDEX_TAG_ELECTROBUN: "v2.0.8",
                EDEX_TAG_HUTCH: "0.31.0",
                ...env,
            },
        });

    const current = runPins();
    assert.equal(current.status, 0, current.stdout + current.stderr);
    assert.match(current.stdout, /Bun: 1\.5\.0 \(current\)/);
    assert.match(current.stdout, /Electrobun: 2\.0\.8 \(current\)/);
    assert.match(current.stdout, /Hutch: 0\.31\.0 \(current\)/);

    const behind = runPins({ EDEX_TAG_BUN: "bun-v1.6.0" });
    assert.equal(behind.status, 1);
    assert.match(behind.stdout, /::warning::Bun pin 1\.5\.0 is behind latest stable 1\.6\.0/);

    const apiDown = runPins({ EDEX_CURL_FAIL: "1" });
    assert.equal(apiDown.status, 1);
    assert.match(apiDown.stdout, /::error::Bun: could not read latest stable release/);
});

test("CI config pins: installer hashes in hutch cache key, main-only save, payload count is an error", () => {
    // Source-string asserts kept on purpose: these pin declarative
    // YAML/shell config contracts (cache key composition, main-only
    // save condition, fail-closed error lines) that only GitHub
    // Actions/a real leg can execute; the scripts' behaviour is
    // fixture-tested in the tests above.
    const hutch = fs.readFileSync(path.join(root, ".github", "actions", "setup-hutch", "action.yml"), "utf8");
    // The cache key is written once and shared by the save and
    // restore steps inside cache-save-restore, so the two
    // cannot drift: installer hashes and the sync-loaded
    // configs are in it, and a change to any of them re-syncs
    // instead of reusing a stale .hutch.
    assert.equal(hutch.match(/inputs\.install-sh-sha256 \}\}-\$\{\{ inputs\.install-ps1-sha256/g)?.length, 1);
    assert.equal(
        hutch.match(/hashFiles\('hutch\.config\.ts', 'electrobun\.config\.ts', 'package\.json'\)/g)?.length,
        1
    );
    assert.match(hutch, /uses: \.\/\.github\/actions\/cache-save-restore/);

    const project = fs.readFileSync(path.join(root, ".github", "actions", "setup-project", "action.yml"), "utf8");
    assert.equal(project.match(/hashFiles\('bun\.lock', '\.bun-version'\)/g)?.length, 1);
    assert.match(project, /uses: \.\/\.github\/actions\/cache-save-restore/);

    // Main-only save, shared by both setup actions: a PR leg in
    // save mode restores read-only, never seeds the cache.
    const cache = fs.readFileSync(path.join(root, ".github", "actions", "cache-save-restore", "action.yml"), "utf8");
    assert.match(cache, /cache-mode == 'save' && github\.ref == 'refs\/heads\/main'/);
    assert.match(cache, /cache-mode == 'save' && github\.ref != 'refs\/heads\/main'/);
    assert.equal(cache.match(/key: \$\{\{ inputs\.key \}\}/g)?.length, 2);

    const ci = fs.readFileSync(path.join(root, ".github", "workflows", "ci.yml"), "utf8");
    // The verify step body lives in verify-artifacts.sh
    // (fixture-tested above); ci.yml only passes the matrix
    // values, quoted so the installer glob expands in the script.
    assert.match(ci, /bash \.github\/scripts\/verify-artifacts\.sh/);
    assert.match(ci, /'artifacts\/\$\{\{ matrix\.installer-glob \}\}' '\$\{\{ matrix\.prefix \}\}'/);
    assert.match(ci, /'\$\{\{ matrix\.update \}\}' '\$\{\{ matrix\.arch \}\}'/);
    assert.doesNotMatch(ci, /payload_members/);
    const verify = fs.readFileSync(path.join(root, ".github", "scripts", "verify-artifacts.sh"), "utf8");
    assert.match(verify, /::error::expected exactly 1 update payload/);
    assert.match(verify, /::error::expected exactly 1 checksum\.json/);
    assert.match(verify, /::error::expected exactly 3 stable-\* files/);
    assert.match(verify, /::error::SHA256SUMS covers a different file set than the upload/);
    // Arch is judged after `file`'s path colon, never on the path.
    assert.match(verify, /arch_desc="\$\{arch_report#\*: \}"/);
    // SHA256SUMS names are read whole (spaced names survive):
    // never awk's second field, which truncates at the first space.
    assert.doesNotMatch(verify, /awk '\{print \$2\}'/);
    assert.doesNotMatch(ci, /Expand-Archive|apt-get/);
    // Installer artifact layout is flat (attest subject-path and
    // stable-smoke.sh read shipped-artifact/<installer>): every
    // upload path must share the artifacts/ ancestor, or
    // upload-artifact roots the artifact at the repo root and
    // nests the payload under artifacts/ inside it.
    const uploadPaths = ci
        .match(/name: \$\{\{ matrix\.artifact \}\}[\s\S]*?path: \|\n([\s\S]*?)\n\s+if-no-files-found:/)?.[1]
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    assert.ok(uploadPaths?.length > 0, "installer upload path block not found");
    for (const uploadPath of uploadPaths) {
        assert.ok(uploadPath.startsWith("artifacts/"), `upload path escapes artifacts/: ${uploadPath}`);
    }
});

test("ci-helpers sha256_of/sha256_check roundtrip and retry3 attempts", posixOnly, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-sha-"));
    const file = path.join(dir, "payload.txt");
    fs.writeFileSync(file, "hello\n");
    const expected = run(`sha256_of ${JSON.stringify(file)}`).trim();
    assert.match(expected, /^[0-9a-f]{64}$/);
    // Check via stdin (installer) and via file (SHA256SUMS).
    run(`echo "${expected}  ${file}" | sha256_check`);
    const sums = path.join(dir, "SHA256SUMS");
    fs.writeFileSync(sums, `${expected}  payload.txt\n`);
    run(`cd ${JSON.stringify(dir)} && sha256_check SHA256SUMS`);
    assert.throws(() => run(`echo "${"0".repeat(64)}  ${file}" | sha256_check`));

    // sleep stubbed: attempt counts and labels are the contract.
    const out = run(
        [
            "sleep() { :; }",
            "n=0",
            "flaky() { n=$((n+1)); [ $n -ge 2 ]; }",
            'retry3 "flaky" flaky; echo "exit=$? attempts=$n"',
            'retry3 "doomed" false; echo "exit=$?"',
        ].join("\n")
    );
    assert.match(out, /flaky attempt 1 failed; retrying\nexit=0 attempts=2/);
    assert.match(out, /doomed attempt 3 failed; retrying\nexit=1/);
});

test("stable-smoke.sh: exactly-one installer, Linux extraction, installer-mode handoff", posixOnly, () => {
    if (spawnSync("tar", ["--version"], { encoding: "utf8" }).error) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-stable-smoke-"));
    // Fixture repo root: real stable-smoke + ci-helpers, stub
    // launch-smoke recording its args/env instead of booting.
    fs.mkdirSync(path.join(dir, ".github", "scripts"), { recursive: true });
    for (const name of ["stable-smoke.sh", "ci-helpers.sh"]) {
        fs.copyFileSync(path.join(root, ".github", "scripts", name), path.join(dir, ".github", "scripts", name));
    }
    fs.writeFileSync(
        path.join(dir, ".github", "scripts", "launch-smoke.sh"),
        '#!/usr/bin/env bash\necho "LAUNCH log=$1 target=$2 shot=$3 installer=${EDEX_SMOKE_INSTALLER:-} home=${EDEX_SMOKE_HOME:+set}"\n'
    );
    const shipped = path.join(dir, "shipped-artifact");
    fs.mkdirSync(shipped);
    const runSmoke = () =>
        spawnSync(
            "/bin/bash",
            [".github/scripts/stable-smoke.sh", "launch-stable.log", "shipped-artifact", "launch-smoke-stable.png"],
            { cwd: dir, encoding: "utf8", env: { ...process.env, RUNNER_OS: "Linux" } }
        );
    // Zero installers: fail closed, naming the count.
    let result = runSmoke();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /expected exactly 1 stable installer .* found 0/);
    // Two installers: same.
    const stage = path.join(dir, "stage");
    fs.mkdirSync(stage);
    fs.writeFileSync(path.join(stage, "installer"), "#!/bin/sh\n");
    for (const name of ["linux-x64-eDEX-Setup.tar.gz", "other-Setup.tar.gz"]) {
        execFileSync("tar", ["-czf", path.join(shipped, name), "-C", stage, "./installer"]);
    }
    result = runSmoke();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /found 2/);
    // Exactly one: extracted, installer found, launch-smoke gets
    // installer mode + a throwaway profile home.
    fs.rmSync(path.join(shipped, "other-Setup.tar.gz"));
    result = runSmoke();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(
        result.stdout,
        /LAUNCH log=launch-stable\.log target=.*\/installer shot=launch-smoke-stable\.png installer=1 home=set/
    );
    // Installer tarball without an installer executable: fail closed.
    fs.rmSync(path.join(stage, "installer"));
    fs.writeFileSync(path.join(stage, "readme"), "x");
    execFileSync("tar", ["-czf", path.join(shipped, "linux-x64-eDEX-Setup.tar.gz"), "-C", stage, "./readme"]);
    result = runSmoke();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /no stable installer executable found/);
    // Usage error, not an unbound variable.
    const usage = spawnSync("/bin/bash", [".github/scripts/stable-smoke.sh"], { cwd: dir, encoding: "utf8" });
    assert.equal(usage.status, 2);
    assert.match(usage.stderr, /usage: stable-smoke\.sh/);
});

test("verify-bun-binary.sh: matrix platform without a pin fails closed, others warn", posixOnly, (t) => {
    if (process.platform !== "linux" || process.arch !== "x64") return t.skip("linux-x64 bun only");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-verify-bun-"));
    fs.mkdirSync(path.join(dir, ".github", "scripts"), { recursive: true });
    for (const name of ["verify-bun-binary.sh", "ci-helpers.sh"]) {
        fs.copyFileSync(path.join(root, ".github", "scripts", name), path.join(dir, ".github", "scripts", name));
    }
    fs.copyFileSync(path.join(root, ".bun-version"), path.join(dir, ".bun-version"));
    // Pin file with the linux-x64 line dropped.
    fs.writeFileSync(path.join(dir, ".github", "bun-binary-sha256.txt"), "# no pins\n");
    const runVerify = (osName, arch) =>
        spawnSync("/bin/bash", [".github/scripts/verify-bun-binary.sh"], {
            cwd: dir,
            encoding: "utf8",
            env: { ...process.env, BUN_BIN: process.execPath, RUNNER_OS: osName, RUNNER_ARCH: arch },
        });
    const matrix = runVerify("Linux", "X64");
    assert.equal(matrix.status, 1, matrix.stdout + matrix.stderr);
    assert.match(matrix.stdout, /::error::no pinned bun binary sha256 for matrix platform linux-x64/);
    const other = runVerify("macOS", "X64");
    assert.equal(other.status, 0, other.stdout + other.stderr);
    assert.match(other.stdout, /::warning::no pinned bun binary sha256 for darwin-x64/);

    // Hash before execution: a fake bun whose --version would
    // leave a marker must not run at all when its hash does
    // not match the pin (or the pin is missing on a matrix
    // platform); with the correct pin it runs and the version
    // check is what fails.
    const marker = path.join(dir, "bun-executed");
    const fakeBun = path.join(dir, "fake-bun");
    fs.writeFileSync(fakeBun, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\necho 9.9.9\n`);
    fs.chmodSync(fakeBun, 0o755);
    const runFake = () =>
        spawnSync("/bin/bash", [".github/scripts/verify-bun-binary.sh"], {
            cwd: dir,
            encoding: "utf8",
            env: { ...process.env, BUN_BIN: fakeBun, RUNNER_OS: "Linux", RUNNER_ARCH: "X64" },
        });
    const noPin = runFake();
    assert.equal(noPin.status, 1, noPin.stdout + noPin.stderr);
    assert.match(noPin.stdout, /no pinned bun binary sha256 for matrix platform linux-x64/);
    assert.equal(fs.existsSync(marker), false, "unpinned matrix bun never executed");

    fs.writeFileSync(path.join(dir, ".github", "bun-binary-sha256.txt"), `linux-x64 ${"0".repeat(64)}\n`);
    const badHash = runFake();
    assert.equal(badHash.status, 1, badHash.stdout + badHash.stderr);
    assert.match(badHash.stdout, /bun binary sha256 mismatch for linux-x64/);
    assert.equal(fs.existsSync(marker), false, "hash-mismatched bun never executed, not even --version");

    const fakeHash = createHash("sha256").update(fs.readFileSync(fakeBun)).digest("hex");
    fs.writeFileSync(path.join(dir, ".github", "bun-binary-sha256.txt"), `linux-x64 ${fakeHash}\n`);
    const badVersion = runFake();
    assert.equal(badVersion.status, 1, badVersion.stdout + badVersion.stderr);
    assert.match(badVersion.stdout, /bun version is 9\.9\.9/);
    assert.equal(fs.existsSync(marker), true, "hash-verified bun is executed for the version check");
});

test("CI matrix is defined once; cache restore-keys prefix-matches its key", () => {
    // Source-string asserts kept on purpose: ci.yml/action.yml are
    // declarative config with no local runtime to execute, so the
    // contract (one matrix source, prefix relation) is pinned by
    // parsing the files, not by running GitHub Actions.
    const matrix = JSON.parse(fs.readFileSync(path.join(root, ".github", "ci-matrix.json"), "utf8"));
    assert.deepEqual(
        matrix.map((leg) => leg.slug),
        ["linux-x64", "linux-arm64", "windows-x64", "macos-arm64"]
    );
    for (const leg of matrix) {
        for (const field of ["os", "label", "artifact", "installer-glob", "prefix", "update", "arch"]) {
            assert.equal(typeof leg[field], "string", `${leg.slug}.${field}`);
        }
        assert.equal(typeof leg["unit-tests"], "boolean", `${leg.slug}.unit-tests`);
    }
    assert.equal(new Set(matrix.map((leg) => leg.artifact)).size, matrix.length);
    const ci = fs.readFileSync(path.join(root, ".github", "workflows", "ci.yml"), "utf8");
    assert.equal(ci.match(/fromJSON\(needs\.matrix\.outputs\.include\)/g)?.length, 3);
    // No leg is redefined inline in ci.yml. The one literal
    // ubuntu-24.04 is the matrix job's own bootstrap label (it
    // produces the outputs); lint/test-unit/audit/attest take
    // runs-on from its host-os output (the linux-x64 leg).
    assert.doesNotMatch(ci, /ubuntu-24\.04-arm|windows-2025|macos-26/);
    assert.equal(ci.match(/runs-on: ubuntu-24\.04/g)?.length, 1);
    assert.equal(ci.match(/runs-on: \$\{\{ needs\.matrix\.outputs\.host-os \}\}/g)?.length, 4);
    // restore-keys must be a literal prefix of the cache key
    // template (up to the hashFiles tail), or actions/cache
    // never falls back to it.
    const project = fs.readFileSync(path.join(root, ".github", "actions", "setup-project", "action.yml"), "utf8");
    const key = project.match(/key: (.+)/)[1];
    const restore = project.match(/restore-keys: \|\n\s+(.+)/)[1];
    assert.ok(key.startsWith(restore), `restore-keys ${restore} is not a prefix of key ${key}`);
});
