import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { CSP, copyTree, indexHtml, pruneViewCache } from "../../tools/build-view.ts";
import { bundleSteps, runBundleSteps } from "../../tools/build-bundles.ts";
import { runLintSteps } from "../../tools/lint.ts";
import { assertIconDimensions, collectFileIcons } from "../../tools/file-icons-generator.js";
import { writeIconset } from "../../tools/generate-iconset.js";
import { posixOnlyOptions, root } from "./ciTestHelpers.mjs";
import { tmpDir } from "./fsHelpers.mjs";

const posixOnly = posixOnlyOptions("win32: bash script fixtures; CI legs exercise them");

test("build-view CSP: no script unsafe-inline/eval, loopback narrowed by path", () => {
    const directives = Object.fromEntries(
        CSP.split("; ").map((directive) => {
            const [name, ...values] = directive.split(" ");
            return [name, values];
        })
    );
    assert.deepEqual(directives["default-src"], ["'none'"]);
    assert.deepEqual(directives["script-src"], ["'self'", "views:"]);
    assert.deepEqual(directives["object-src"], ["'none'"]);
    assert.deepEqual(directives["base-uri"], ["'none'"]);
    assert.deepEqual(directives["form-action"], ["'none'"]);
    assert.ok(!CSP.includes("'unsafe-eval'"));
    // Loopback http only under the side channel's path prefixes.
    for (const value of Object.values(directives).flat()) {
        if (value.startsWith("http://127.0.0.1")) {
            assert.match(value, /^http:\/\/127\.0\.0\.1:\*\/(media|fonts|bytes)\/$/);
        }
    }
    assert.match(
        indexHtml(),
        new RegExp(`Content-Security-Policy" content="${CSP.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`)
    );
});

test("build-view index.html: stylesheet order is the cascade contract", () => {
    const hrefs = [...indexHtml().matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(hrefs, [
        "node_modules/augmented-ui/augmented-ui.min.css",
        "assets/css/main.css",
        "assets/css/modal.css",
        "assets/css/boot_screen.css",
        "assets/css/main_shell.css",
        "assets/css/extra_ratios.css",
    ]);
    assert.match(indexHtml(), /<script type="module" src="main\.js"><\/script>/);
});

test("copyTree stages empty directories too", () => {
    const dir = tmpDir("edex-copytree-empty-");
    fs.mkdirSync(path.join(dir, "cache", "empty", "nested"), { recursive: true });
    fs.writeFileSync(path.join(dir, "cache", "main.js"), "bytes\n");
    copyTree(path.join(dir, "cache"), path.join(dir, "view"));
    assert.ok(fs.statSync(path.join(dir, "view", "empty", "nested")).isDirectory());
});

test("pruneViewCache evicts old unreferenced, keeps referenced and young, caps size", () => {
    const dir = tmpDir("edex-view-cache-");
    const now = Date.now();
    const make = (name, ageMs, bytes = 4) => {
        const target = path.join(dir, name);
        fs.writeFileSync(target, "x".repeat(bytes));
        const when = new Date(now - ageMs);
        fs.utimesSync(target, when, when);
        return name;
    };
    const referenced = make("a".repeat(64), 30 * 24 * 3600 * 1000);
    const oldOrphan = make("b".repeat(64), 8 * 24 * 3600 * 1000);
    const youngOrphan = make("c".repeat(64), 60 * 1000);
    fs.writeFileSync(path.join(dir, "bundle-manifest.json"), "{}");
    const evicted = pruneViewCache(dir, new Set([referenced]), { now });
    assert.deepEqual(evicted, [oldOrphan]);
    assert.ok(fs.existsSync(path.join(dir, referenced)));
    assert.ok(fs.existsSync(path.join(dir, youngOrphan)));
    assert.ok(fs.existsSync(path.join(dir, "bundle-manifest.json")));

    // Size cap: oldest unreferenced (past the 1h guard) go first.
    const bigOld = make("d".repeat(64), 2 * 3600 * 1000, 100);
    const bigYoung = make("e".repeat(64), 90 * 60 * 1000, 100);
    const capped = pruneViewCache(dir, new Set([referenced]), { now, maxBytes: 150 });
    assert.ok(capped.includes(bigOld));
    assert.ok(fs.existsSync(path.join(dir, bigYoung)));
});

test("build-bundles steps are view+worker with the dev flag forwarded", () => {
    assert.deepEqual(
        bundleSteps("bun", false).map((step) => step.name),
        ["build:view", "build:worker"]
    );
    assert.ok(bundleSteps("bun", true).every((step) => step.argv.at(-1) === "--dev"));
    assert.ok(bundleSteps("bun", false).every((step) => !step.argv.includes("--dev")));
});

test("bundle runner: a failing bundle fails the run, both report whole", async () => {
    let out = "";
    const code = await runBundleSteps(
        [
            { name: "ok", argv: [process.execPath, "-e", "console.log('ok out')"] },
            { name: "bad", argv: [process.execPath, "-e", "process.exit(2)"] },
        ],
        (text) => {
            out += text;
        }
    );
    assert.equal(code, 1);
    assert.match(out, /==> ok\nok out\n/);
    assert.match(out, /==> bad failed \(exit 2\)/);
});

test("lint runner: a hung step is killed at its timeout and named", async () => {
    let out = "";
    const started = Date.now();
    const code = await runLintSteps(
        [{ name: "hang", argv: [process.execPath, "-e", "setTimeout(() => {}, 60000)"], timeoutMs: 150 }],
        (text) => {
            out += text;
        }
    );
    assert.equal(code, 1);
    assert.ok(Date.now() - started < 10000, "timeout fired promptly");
    assert.match(out, /timed out after 150ms; killed/);
    assert.match(out, /==> hang failed \(exit 1\)/);
});

test("checksum-artifacts writes hash values that recompute, tmp fixture", () => {
    const dir = tmpDir("edex-checksum-");
    const files = {
        "linux-x64-eDEX-Setup.tar.gz": "installer bytes",
        "stable-linux-x64-update.json": "{}",
        "stable-linux-x64-v1.tar.zst": "payload bytes",
        "stable-linux-x64-checksum.json": "{}",
        "unrelated.txt": "not summed",
    };
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
    fs.mkdirSync(path.join(dir, "stable-a-directory"));
    execFileSync(process.execPath, [path.join(root, "tools", "checksum-artifacts.js"), dir], { stdio: "pipe" });
    const lines = fs.readFileSync(path.join(dir, "SHA256SUMS"), "utf8").trim().split("\n");
    assert.equal(lines.length, 4);
    for (const line of lines) {
        const [hash, name] = line.split("  ");
        const expected = createHash("sha256").update(files[name]).digest("hex");
        assert.equal(hash, expected, `${name} hash value`);
    }
});

function electrobunFixture() {
    const dir = tmpDir("edex-config-");
    fs.copyFileSync(path.join(root, "electrobun.config.ts"), path.join(dir, "electrobun.config.ts"));
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "0.0.0" }));
    for (const rel of ["themes", "kb_layouts", "fonts"]) {
        fs.mkdirSync(path.join(dir, "src", "assets", rel), { recursive: true });
        fs.writeFileSync(path.join(dir, "src", "assets", rel, "keep.txt"), "x");
    }
    fs.mkdirSync(path.join(dir, "src", "assets", "misc"), { recursive: true });
    fs.mkdirSync(path.join(dir, "src", "assets", "icons"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "assets", "misc", "boot_log.txt"), "x");
    fs.writeFileSync(path.join(dir, "src", "assets", "misc", "file-icons-match.js"), "x");
    fs.writeFileSync(path.join(dir, "src", "assets", "icons", "file-icons.json"), "{}");
    fs.mkdirSync(path.join(dir, "node_modules", "systeminformation", "lib"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules", "systeminformation", "lib", "index.js"), "x");
    fs.writeFileSync(path.join(dir, "node_modules", "systeminformation", "package.json"), "{}");
    fs.writeFileSync(
        path.join(dir, "runner.mjs"),
        'const config = (await import("./electrobun.config.ts")).default;\n' +
            "console.log(Object.keys(config.build.copy).sort().join('\\n'));\n"
    );
    return dir;
}

function runConfig(dir) {
    return spawnSync(process.execPath, [path.join(dir, "runner.mjs")], { cwd: dir, encoding: "utf8" });
}

test("electrobun config: absent view staging is optional, present-but-incomplete fails loud", () => {
    const absent = electrobunFixture();
    assert.equal(runConfig(absent).status, 0, runConfig(absent).stderr);

    const empty = electrobunFixture();
    fs.mkdirSync(path.join(empty, "build", "view"), { recursive: true });
    const emptyResult = runConfig(empty);
    assert.notEqual(emptyResult.status, 0);
    assert.match(emptyResult.stderr, /build\/view is present but index\.html is missing or empty/);

    const noMain = electrobunFixture();
    fs.mkdirSync(path.join(noMain, "build", "view"), { recursive: true });
    fs.writeFileSync(path.join(noMain, "build", "view", "index.html"), "<html></html>");
    const noMainResult = runConfig(noMain);
    assert.notEqual(noMainResult.status, 0);
    assert.match(noMainResult.stderr, /main\.js is missing or empty/);

    const complete = electrobunFixture();
    fs.mkdirSync(path.join(complete, "build", "view"), { recursive: true });
    fs.writeFileSync(path.join(complete, "build", "view", "index.html"), "<html></html>");
    fs.writeFileSync(path.join(complete, "build", "view", "main.js"), "x");
    const completeResult = runConfig(complete);
    assert.equal(completeResult.status, 0, completeResult.stderr);
    assert.match(completeResult.stdout, /build\/view\/main\.js/);
});

test("electrobun config: non-file entry in a required map fails loud", posixOnly, () => {
    const dir = electrobunFixture();
    execFileSync("mkfifo", [path.join(dir, "src", "assets", "themes", "a-fifo")]);
    const result = runConfig(dir);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /required copy source src\/assets\/themes\/a-fifo is not a file or directory/);
});

test("prune-cef: same-size different content is kept, identical is pruned, base from argv", () => {
    const dir = tmpDir("edex-prune5-");
    const bin = path.join(dir, "build-output", "stable-linux-x64", "App", "bin");
    fs.mkdirSync(path.join(bin, "cef"), { recursive: true });
    fs.writeFileSync(path.join(bin, "cef", ".cef-complete"), "");
    fs.writeFileSync(path.join(bin, "resources.pak"), "12345");
    fs.writeFileSync(path.join(bin, "cef", "resources.pak"), "54321");
    fs.writeFileSync(path.join(bin, "icudtl.dat"), "same-bytes");
    fs.writeFileSync(path.join(bin, "cef", "icudtl.dat"), "same-bytes");
    const script = path.join(root, "tools", "prune-cef-duplicates.ts");
    // cwd elsewhere: the base must come from argv/script, not cwd.
    const out = execFileSync(process.execPath, [script, path.join(dir, "build-output")], {
        cwd: os.tmpdir(),
        encoding: "utf8",
    });
    assert.match(out, /keeping cef\/resources\.pak \(content differs/);
    assert.match(out, /removed cef\/icudtl\.dat/);
    assert.ok(fs.existsSync(path.join(bin, "cef", "resources.pak")));
    assert.ok(!fs.existsSync(path.join(bin, "cef", "icudtl.dat")));

    const noop = execFileSync(process.execPath, [script, path.join(dir, "missing")], { encoding: "utf8" });
    assert.match(noop, /prune-cef: no-op \(.*does not exist\)/);
});

test("file-icons dimension guard rejects NaN, accepts real dimensions", () => {
    assert.throws(() => assertIconDimensions("bad.svg", Number.NaN, 24), /unparseable dimensions/);
    assert.throws(() => assertIconDimensions("bad.svg", 24, 0), /unparseable dimensions/);
    assertIconDimensions("ok.svg", 24, "24");
});

test("collectFileIcons: five sources, name/size rules and override order", () => {
    const base = tmpDir("edex-icons-");
    const put = (rel, text) => {
        const target = path.join(base, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, text);
    };
    // font-awesome: case kept, viewBox sliced, numeric size.
    put("font-awesome/svgs/brands/GitHub.svg", '<svg viewBox="0 0 496 512"><path d="fa"/></svg>');
    put("font-awesome/svgs/brands/notes.txt", "not an icon");
    // source/devopicons/mfixx: lowercased, "-1" stripped, px size;
    // later sources override earlier ones on the same key.
    put("source/svg/Node-1.svg", '<svg width="32px" height="32px"><path d="source"/></svg>');
    put("devopicons/svg/node.svg", '<svg width="16px" height="16px"><path d="devop"/></svg>');
    put("mfixx/svg/Ruby-1.svg", '<svg width="24px" height="20px"><path d="mfixx"/></svg>');
    // bytesize: lowercased only, viewBox regex, string size (as shipped).
    put("bytesize-icons/dist/icons/Star.svg", '<svg viewBox="0 0 32 32"><path d="byte"/></svg>');
    assert.deepEqual(collectFileIcons(base), {
        GitHub: { width: 496, height: 512, svg: '<path d="fa"/>' },
        node: { width: 16, height: 16, svg: '<path d="devop"/>' },
        ruby: { width: 24, height: 20, svg: '<path d="mfixx"/>' },
        star: { width: "32", height: "32", svg: '<path d="byte"/>' },
    });
    put("bytesize-icons/dist/icons/broken.svg", "<svg><path/></svg>");
    assert.throws(() => collectFileIcons(base), /no viewBox dimensions in bytesize icon broken\.svg/);
});

test("generate-iconset writes whole set, cleans stale files, leaves no temp", () => {
    const dir = tmpDir("edex-iconset-");
    fs.writeFileSync(path.join(dir, "icon_16x16.png"), "old bytes");
    fs.writeFileSync(path.join(dir, "stale.png"), "residue");
    writeIconset(
        dir,
        [
            ["icon_16x16.png", 16],
            ["icon_16x16@2x.png", 32],
            ["icon_32x32.png", 32],
        ],
        new Map([
            [16, Buffer.from("png16")],
            [32, Buffer.from("png32")],
        ])
    );
    assert.deepEqual(fs.readdirSync(dir).sort(), ["icon_16x16.png", "icon_16x16@2x.png", "icon_32x32.png"]);
    assert.equal(fs.readFileSync(path.join(dir, "icon_16x16.png"), "utf8"), "png16");
    assert.equal(fs.readFileSync(path.join(dir, "icon_32x32.png"), "utf8"), "png32");
    assert.throws(() => writeIconset(dir, [["icon_64x64.png", 64]], new Map()), /was not rendered/);
});

test("ci-helpers fallback pick is flagged for the arch verify to refuse", posixOnly, () => {
    const dir = tmpDir("edex-fallback-");
    fs.writeFileSync(path.join(dir, "random.exe"), "x");
    const helpers = path.join(root, ".github", "scripts", "ci-helpers.sh");
    const run = (extra) =>
        spawnSync(
            "/bin/bash",
            [
                "-c",
                `. "$1"; find_setup_exe "$2" "fallback " ""; echo "fallback=$FOUND_FALLBACK candidate=$FOUND_CANDIDATE"`,
                "bash",
                helpers,
                dir,
            ],
            { encoding: "utf8", env: { ...process.env, ...extra } }
        );
    assert.match(run().stdout, /fallback=1 candidate=.*random\.exe/);
    fs.writeFileSync(path.join(dir, "eDEX-Setup.exe"), "x");
    assert.match(run().stdout, /fallback=0 candidate=.*eDEX-Setup\.exe/);
});

test("verify-artifacts.sh fails on wrong SHA256SUMS hash values", posixOnly, (t) => {
    for (const tool of ["tar", "zstd", "file", "sha256sum"]) {
        if (spawnSync(tool, ["--version"], { encoding: "utf8" }).error) return t.skip(`${tool} unavailable`);
    }
    const dir = tmpDir("ci-verify-values-");
    const artifacts = path.join(dir, "artifacts");
    fs.mkdirSync(path.join(dir, ".github", "scripts"), { recursive: true });
    fs.mkdirSync(artifacts, { recursive: true });
    fs.copyFileSync(
        path.join(root, ".github", "scripts", "ci-helpers.sh"),
        path.join(dir, ".github", "scripts", "ci-helpers.sh")
    );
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
    // Stub checksum tool: right name set, wrong hash values.
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
        path.join(bin, "bun"),
        '#!/bin/sh\ncd artifacts || exit 1\nfor f in *-Setup.tar.gz stable-*; do printf "%064d  %s\\n" 0 "$f"; done > SHA256SUMS\n'
    );
    fs.chmodSync(path.join(bin, "bun"), 0o755);
    const result = spawnSync(
        "/bin/bash",
        [
            path.join(root, ".github", "scripts", "verify-artifacts.sh"),
            "artifacts/*-Setup.tar.gz",
            "linux-x64-",
            "stable-linux-x64-update.json",
            "ASCII",
        ],
        {
            cwd: dir,
            encoding: "utf8",
            env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_OS: "Linux", RUNNER_TEMP: dir },
        }
    );
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /FAILED|did NOT match/);
});

test("verify-bun-binary.sh verifies the pinned linux-x64 hash", posixOnly, (t) => {
    if (process.platform !== "linux" || process.arch !== "x64") return t.skip("linux-x64 pin only");
    const pinned = fs.readFileSync(path.join(root, ".bun-version"), "utf8").trim();
    if (process.versions.bun !== pinned && Bun.version !== pinned) return t.skip("running bun is not the pin");
    // A different bun first on PATH must not decide the pin:
    // the script verifies BUN_BIN (the runner's own bun).
    const bin = tmpDir("edex-fake-bun-");
    fs.writeFileSync(path.join(bin, "bun"), "#!/bin/sh\necho 0.0.0\n");
    fs.chmodSync(path.join(bin, "bun"), 0o755);
    const result = spawnSync("/bin/bash", [path.join(root, ".github", "scripts", "verify-bun-binary.sh")], {
        cwd: root,
        encoding: "utf8",
        env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            BUN_BIN: process.execPath,
            RUNNER_OS: "Linux",
            RUNNER_ARCH: "X64",
        },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /binary sha256 verified for linux-x64/);
});

test("CI: smoke needs build artifact, attestation split from PR-code build job", () => {
    // Source-string asserts kept on purpose: job graph/permissions
    // in ci.yml have no local runtime; this pins the wiring the
    // fixture tests cannot reach.
    const ci = fs.readFileSync(path.join(root, ".github", "workflows", "ci.yml"), "utf8");
    const smoke = ci.slice(ci.indexOf("    launch-smoke:"));
    assert.match(smoke, /needs: \[build, matrix\]/);
    // Leg separation despite whole-matrix needs: a build
    // failure must not skip every leg's smoke (the Linux gate
    // included); a skipped build still skips it.
    assert.match(smoke, /if: \$\{\{ !cancelled\(\) && needs\.build\.result != 'skipped' \}\}/);
    // Verdict lands in the step summary, NOT RUN explicit.
    assert.match(smoke, /GITHUB_STEP_SUMMARY/);
    assert.match(smoke, /NOT RUN \(a smoke step was skipped/);
    assert.match(smoke, /gh run download/);
    assert.match(smoke, /continue-on-error: \$\{\{ matrix\.slug != 'linux-x64' \}\}/);
    assert.doesNotMatch(smoke, /bun run build:stable/);
    // Promotion criteria are canonical in CONTRIBUTING;
    // ci.yml points there instead of restating them.
    assert.match(ci, /CONTRIBUTING's Launch-smoke promotion/);
    assert.doesNotMatch(ci, /3 consecutive green/);
    assert.match(ci, /actions\/attest-build-provenance@[0-9a-f]{40} # v/);
    // id-token/attestations write appear once, on the attest job
    // (which runs no repo code), never on the build job that runs
    // PR code.
    assert.equal(ci.match(/id-token: write/g)?.length, 1);
    assert.equal(ci.match(/attestations: write/g)?.length, 1);
    const build = ci.slice(ci.indexOf("    build:"), ci.indexOf("    attest:"));
    assert.doesNotMatch(build, /id-token: write|attestations: write/);
    const attest = ci.slice(ci.indexOf("    attest:"), ci.indexOf("    # Launch smoke:"));
    assert.match(attest, /needs: \[build, matrix\]/);
    // No checkout in any spelling (direct or the composite):
    // sourcing ci-helpers.sh retry3 here would run repo code
    // in the id-token job, so its download retry stays inline.
    assert.doesNotMatch(attest, /checkout/);
    const project = fs.readFileSync(path.join(root, ".github", "actions", "setup-project", "action.yml"), "utf8");
    assert.match(project, /verify-bun-binary\.sh/);
    const codeql = fs.readFileSync(path.join(root, ".github", "workflows", "codeql-analysis.yml"), "utf8");
    assert.match(codeql, /does not\s*\n\s*# parse \.svelte/);
});

test("PTY platform tests register a timeout covering their 30s waits", () => {
    // Source-string assert kept on purpose: the timeout is a
    // registration option in another test file; executing that
    // file to observe it would run the PTY tests themselves.
    const source = fs.readFileSync(path.join(root, "tests", "unit", "terminalPtyPlatform.test.mjs"), "utf8");
    assert.equal(source.match(/timeout: 120000/g)?.length, 2);
});
