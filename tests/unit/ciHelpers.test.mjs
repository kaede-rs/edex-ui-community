import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

// .github/scripts/ci-helpers.sh: candidate discovery extracted from
// ci.yml. Fallback picks must warn with the real name; bun/helper
// binaries must never be picked. The bash-helper tests are POSIX
// only (/bin/bash, exec bits, sudo stub); on win32 the CI legs
// themselves exercise these helpers for real, which substitutes
// for the fixture tests. The CI config pins at the bottom are
// plain string asserts and run on win32 too.
const root = path.join(import.meta.dirname, "..", "..");
const helpers = path.join(root, ".github", "scripts", "ci-helpers.sh");
const posixOnly = {
    skip: process.platform === "win32" ? "win32: ci-helpers.sh needs /bin/bash + POSIX exec bits; CI実走で代替" : false,
};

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

test("CI config pins: installer hashes in hutch cache key, main-only save, payload count is an error", () => {
    const hutch = fs.readFileSync(path.join(root, ".github", "actions", "setup-hutch", "action.yml"), "utf8");
    assert.equal(hutch.match(/inputs\.install-sh-sha256 \}\}-\$\{\{ inputs\.install-ps1-sha256/g)?.length, 2);
    // Sync loads electrobun.config.ts, which reads package.json:
    // both are in the cache key (save + restore) so a change to
    // either re-syncs instead of reusing a stale .hutch.
    assert.equal(
        hutch.match(/hashFiles\('hutch\.config\.ts', 'electrobun\.config\.ts', 'package\.json'\)/g)?.length,
        2
    );
    assert.match(hutch, /cache-mode == 'save' && github\.ref == 'refs\/heads\/main'/);

    const project = fs.readFileSync(path.join(root, ".github", "actions", "setup-project", "action.yml"), "utf8");
    assert.equal(project.match(/hashFiles\('bun\.lock', '\.bun-version'\)/g)?.length, 2);
    // Same main-only save rule as setup-hutch: a PR leg in save
    // mode restores read-only, never seeds the cache.
    assert.match(project, /cache-mode == 'save' && github\.ref == 'refs\/heads\/main'/);
    assert.match(project, /cache-mode == 'save' && github\.ref != 'refs\/heads\/main'/);

    const ci = fs.readFileSync(path.join(root, ".github", "workflows", "ci.yml"), "utf8");
    assert.match(ci, /::error::expected exactly 1 update payload/);
    assert.match(ci, /::error::expected exactly 1 checksum\.json/);
    assert.match(ci, /::error::expected exactly 3 stable-\* files/);
    assert.match(ci, /::error::SHA256SUMS covers a different file set than the upload/);
    // Arch is judged after `file`'s path colon, never on the path.
    assert.match(ci, /arch_desc="\$\{arch_report#\*:\}"/);
    // SHA256SUMS names are read whole (spaced names survive):
    // never awk's second field, which truncates at the first space.
    assert.doesNotMatch(ci, /awk '\{print \$2\}'/);
    assert.doesNotMatch(ci, /Expand-Archive|apt-get/);
});
