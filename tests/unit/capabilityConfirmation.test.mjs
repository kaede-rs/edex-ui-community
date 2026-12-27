import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { safeParseSettings } from "../../src/lib/settingsSchema.ts";

function settingsError(input) {
    const result = safeParseSettings(input);
    return result.success ? null : result.issues[0].message;
}
import {
    settingsChangeConfirmation,
    settingsChangeConfirmationReason,
    shellShortcutsNeedConfirmation,
} from "../../src/lib/confirmPolicy.ts";
import { isAuthorizedTerminalClient, generateTerminalToken } from "../../src/lib/terminalAuth.ts";
import fs from "node:fs";
import { makeTree as makeHomeTree, tmpDir } from "./fsHelpers.mjs";

const makeTree = () =>
    makeHomeTree("edex-caps-confirm-", {
        files: { "home/.ssh/id_rsa": "key", "home/.bashrc": "rc", "etc/passwd": "root:x" },
    });

test("fs capabilities: ancestor listing cannot chain into sibling dirs/files", () => {
    const { base, home } = makeTree();
    const caps = new FsCapabilities({ seedRoots: [home] });
    // Listing the ancestor (base) is display-only...
    const verdict = caps.canList(base);
    assert.equal(verdict.ok, true);
    assert.equal(verdict.grant, false);
    caps.recordListing(
        base,
        [
            { path: path.join(base, "etc"), isDirectory: true },
            { path: home, isDirectory: true },
        ],
        verdict.grant
    );
    // ...so its entries grant nothing: /etc-equivalent stays closed.
    assert.equal(caps.canList(path.join(base, "etc")).ok, false);
    assert.equal(caps.canRead(path.join(base, "etc", "passwd")), false);
});

test("fs capabilities: sensitive dirs denied even inside a granted root", () => {
    const { home } = makeTree();
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordListing(
        home,
        [
            { path: path.join(home, ".ssh"), isDirectory: true },
            { path: path.join(home, ".bashrc"), isFile: true },
        ],
        true
    );
    assert.equal(caps.canList(path.join(home, ".ssh")).ok, false);
    assert.equal(caps.canRead(path.join(home, ".ssh", "id_rsa")), false);
    assert.equal(caps.canWrite(path.join(home, ".ssh", "authorized_keys")), false);
    // .bashrc is readable after listing, but writing it needs the
    // main-side confirmation (persistence target).
    assert.equal(caps.canRead(path.join(home, ".bashrc")), true);
    assert.equal(caps.requiresWriteConfirmation(path.join(home, ".bashrc")), true);
    assert.equal(caps.requiresWriteConfirmation(path.join(home, "note.txt")), false);
});

test("fs capabilities: mounts grant nothing until grantMount picks one", () => {
    const { base, home } = makeTree();
    const caps = new FsCapabilities({ seedRoots: [home], mountRoots: [base] });
    assert.equal(caps.canList(base).grant, false);
    assert.equal(caps.grantMount(path.join(base, "etc"), true), false); // not a mount root
    assert.equal(caps.grantMount(base), false); // needs main-side confirmation
    assert.equal(caps.grantMount(base, true), true);
    assert.equal(caps.canList(path.join(base, "etc")).ok, true);
});

test("settings confirmation: only shell/shellArgs/env changes prompt", () => {
    const current = { shell: "bash", shellArgs: "", env: {}, theme: "tron" };
    assert.equal(settingsChangeConfirmationReason(current, { ...current, theme: "blade" }), null);
    assert.equal(settingsChangeConfirmationReason(current, { ...current, env: "" }), null);
    assert.equal(settingsChangeConfirmationReason(current, { ...current, shellArgs: [] }), null);
    assert.match(settingsChangeConfirmationReason(current, { ...current, shell: "zsh" }), /shell/);
    assert.match(settingsChangeConfirmationReason(current, { ...current, env: { FOO: "x" } }), /env/);
    assert.match(settingsChangeConfirmationReason(current, { ...current, shellArgs: "--login" }), /shellArgs/);
});

test("shell shortcut confirmation: on-disk set never prompts, additions do", () => {
    const onDisk = [
        { type: "app", trigger: "Ctrl+Shift+C", action: "COPY", enabled: true },
        { type: "shell", trigger: "Ctrl+Shift+Alt+Space", action: "neofetch", linebreak: true, enabled: false },
    ];
    assert.equal(shellShortcutsNeedConfirmation(onDisk, onDisk), false);
    assert.equal(
        shellShortcutsNeedConfirmation(onDisk, [
            ...onDisk,
            { type: "shell", trigger: "Ctrl+Alt+X", action: "id", enabled: true },
        ]),
        true
    );
});

test("settings schema: env denylist, audioVolume NaN, IPv6 pingAddr, port floor", () => {
    // Denylisted env keys no longer reject the whole settings
    // object: normalizeEnv drops just those keys with a warning
    // (existing settings files keep their other env entries).
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
        assert.equal(settingsError({ env: { LD_PRELOAD: "/tmp/x.so", FOO: "bar" } }), null);
        assert.equal(settingsError({ env: { NODE_OPTIONS: "--require /tmp/x" } }), null);
        assert.equal(settingsError({ env: { DYLD_INSERT_LIBRARIES: "/tmp/x" } }), null);
    } finally {
        console.warn = originalWarn;
    }
    assert.equal(warnings.length, 3);
    assert.match(warnings[0], /LD_PRELOAD/);
    assert.equal(settingsError({ env: { FOO: "bar" } }), null);
    assert.match(settingsError({ audioVolume: NaN }) ?? "", /audioVolume/);
    assert.equal(settingsError({ pingAddr: "2606:4700:4700::1111" }), null);
    assert.equal(settingsError({ pingAddr: "1.1.1.1" }), null);
    assert.match(settingsError({ port: 80 }) ?? "", /1024-65529/);
    assert.equal(settingsError({ port: 3000, externalIpLookup: false }), null);
});

test("terminal token: URL query no longer authorizes, subprotocol does", () => {
    const token = generateTerminalToken();
    assert.equal(isAuthorizedTerminalClient({ remoteAddress: "127.0.0.1", url: `/?token=${token}` }, token), false);
    assert.equal(
        isAuthorizedTerminalClient({ remoteAddress: "127.0.0.1", protocols: `edex-terminal, ${token}` }, token),
        true
    );
});

test("confirmation: GeoIP opt-in and MaxMind credential changes prompt, values hidden", () => {
    const base = { shell: "bash", geoIpLookup: false, maxmindAccountId: "", maxmindLicenseKey: "" };
    assert.equal(settingsChangeConfirmation(base, { ...base }), null);
    const optIn = settingsChangeConfirmation(base, { ...base, geoIpLookup: true });
    assert.match(optIn.reason, /geoIpLookup/);
    const withKey = settingsChangeConfirmation(base, {
        ...base,
        maxmindAccountId: "123456",
        maxmindLicenseKey: "super-secret-key-value",
    });
    assert.match(withKey.reason, /maxmindLicenseKey/);
    assert.ok(!withKey.detail.includes("super-secret-key-value"));
    assert.ok(!withKey.detail.includes("123456"));
    assert.match(withKey.detail, /value not shown/);
    // No baseline: enabling GeoIP still prompts.
    assert.ok(settingsChangeConfirmation(null, { geoIpLookup: true }));
    assert.equal(settingsChangeConfirmation(null, { geoIpLookup: false }), null);
});

test("tmpDir: TMPDIR with a dot segment still yields a dot-free fixture path", () => {
    // Capability checks treat any dot segment as hidden/sensitive;
    // a TMPDIR like ~/workspace/.tmp-xxx must not poison fixtures.
    const parent = tmpDir("edex-tmpdir-shape-");
    const dotBase = path.join(parent, ".tmp-shape");
    fs.mkdirSync(dotBase);
    const saved = process.env.TMPDIR;
    let dir;
    try {
        process.env.TMPDIR = dotBase;
        dir = tmpDir("edex-dotfree-");
    } finally {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
    }
    try {
        assert.ok(!dir.split(path.sep).some((segment) => segment.length > 1 && segment.startsWith(".")), dir);
        assert.ok(fs.statSync(dir).isDirectory());
        // The granted-root shape the capability tests rely on.
        const caps = new FsCapabilities({ seedRoots: [dir] });
        assert.equal(caps.canList(dir).ok, true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(path.join(parent, "tmp-shape"), { recursive: true, force: true });
        fs.rmSync(parent, { recursive: true, force: true });
    }
});
