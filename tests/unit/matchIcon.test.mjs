import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import matchIcon from "../../src/assets/misc/file-icons-match.js";

// Expected values verified by running matchIcon, not guessed: ".gitignore"->"gear", "README.md"->"markdown"
// (an earlier .md rule fires first). These tests pin the real behaviour.

test("matchIcon maps known extensions", () => {
    assert.equal(matchIcon("index.js"), "js");
    assert.equal(matchIcon("app.ts"), "ts");
    assert.equal(matchIcon("main.py"), "python");
    assert.equal(matchIcon("style.css"), "css3");
    assert.equal(matchIcon("data.json"), "json");
    assert.equal(matchIcon("photo.png"), "image");
    assert.equal(matchIcon("archive.zip"), "zip");
});

test("matchIcon maps directories, dotfiles and bare names", () => {
    // Upstream quirks, identical at HEAD 4ccdf0c (verified against
    // the sequential matcher there): a "projects" folder matches
    // the book icon, and zip/pdf/gitignore match icon names that
    // file-icons.json does not carry, so the renderer falls back
    // to the generic file icon. Pin the matcher side so a future
    // table change cannot silently alter either.
    assert.equal(matchIcon("projects"), "book");
    assert.equal(matchIcon("document.pdf"), "icon-file-pdf");
    assert.equal(matchIcon("node_modules"), "node");
    assert.equal(matchIcon(".gitignore"), "gear");
    assert.equal(matchIcon(".env"), "dotenv");
    assert.equal(matchIcon(".dockerignore"), "docker");
    assert.equal(matchIcon("Dockerfile"), "docker");
    assert.equal(matchIcon("Makefile"), "checklist");
    assert.equal(matchIcon("LICENSE"), "book");
});

test("matchIcon is case-insensitive", () => {
    assert.equal(matchIcon("README.md"), "markdown");
    assert.equal(matchIcon("readme.md"), "markdown");
    assert.equal(matchIcon("CHANGELOG.md"), "markdown");
});

test("matchIcon works on paths, not just basenames", () => {
    assert.equal(matchIcon("src/index.ts"), "ts");
    assert.equal(matchIcon("test.spec.js"), "js");
});

test("matchIcon returns undefined for unknown files", () => {
    assert.equal(matchIcon("unknown.xyz123"), undefined);
});

// Parity: table-driven matcher must agree with the original sequential regex scan (rule order = priority)
// on a rule-derived corpus plus deterministic random names; the oracle is pre-optimization semantics.
import { matchIconRules } from "../fixtures/file-icons-rules.js";

test("matchIcon agrees with sequential regex scan (parity corpus)", () => {
    const compiled = matchIconRules.map(([pat, flags, icon]) => [new RegExp(pat, flags.replace("g", "")), icon]);
    const naive = (name) => {
        for (const [regex, icon] of compiled) {
            if (regex.test(name)) return icon;
        }
        return undefined;
    };
    const names = new Set([
        "Dockerfile",
        "Makefile",
        "LICENSE",
        "README.md",
        ".gitignore",
        ".env",
        "node_modules",
        "src/index.ts",
        "unknown.xyz123",
        "Icon\r",
        "run.n",
        "file.dockerfile",
        "a/b/.dockerignore",
        "gemfile",
        "Gemfile.lock",
        "archive.tar.gz",
        "x.spec.tsx",
        ".hidden",
        "UPPER.TS",
    ]);
    const exts = [];
    for (const [pat] of matchIconRules) {
        for (const m of pat.matchAll(/\\\.([A-Za-z0-9][A-Za-z0-9_-]*)/g)) exts.push(m[1]);
        const exact = pat.match(/^\^([A-Za-z0-9._\- ]+)\$$/);
        if (exact) {
            names.add(exact[1]);
            names.add(exact[1].toUpperCase());
        }
    }
    for (const ext of new Set(exts)) {
        names.add(`file.${ext}`);
        names.add(`FILE.${ext.toUpperCase()}`);
    }
    let seed = 42;
    const rnd = () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed / 2147483648;
    };
    for (let i = 0; i < 300; i++) {
        names.add(`rand${i}-${Math.floor(rnd() * 1e6)}.${exts[Math.floor(rnd() * exts.length)]}`);
        names.add(`noext${Math.floor(rnd() * 1e6)}`);
    }
    for (const name of names) {
        assert.equal(matchIcon(name), naive(name), `parity for ${JSON.stringify(name)}`);
    }
});

// Matcher logic lives in the generator: rendering committed rules must reproduce the committed matcher and
// fixture byte for byte, so regeneration cannot revert to the slow scan or re-embed raw rules.
import { renderMatchRulesFixture, renderMatchScript } from "../../tools/file-icons-generator.js";

test("file-icons-match.js is exactly what the generator renders", () => {
    const committed = fs.readFileSync(new URL("../../src/assets/misc/file-icons-match.js", import.meta.url), "utf8");
    assert.equal(renderMatchScript(matchIconRules), committed);
    assert.ok(!committed.includes("matchIconRules"), "raw rules stay in the fixture, not the shipped matcher");
});

test("file-icons-rules.js fixture is exactly what the generator renders", () => {
    const committed = fs.readFileSync(new URL("../fixtures/file-icons-rules.js", import.meta.url), "utf8");
    assert.equal(renderMatchRulesFixture(matchIconRules), committed);
});
