// Directory-junction escape: the win32 counterpart of the symlink
// escape tests, which skip there because creating a symlink needs
// privilege/Developer Mode. A junction needs neither, so this file
// runs on the Windows leg too: symlinkSync's "junction" type is
// honoured on win32 and ignored on POSIX (a plain dir symlink is
// created there, exercising the same capability verdicts).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { FsCapabilities } from "../../src/lib/fsCapabilities.ts";
import { tmpDir } from "./fsHelpers.mjs";

// Removing a junction itself: rmdir on win32 (unlink refuses a
// directory reparse point), unlink for a POSIX symlink. Neither
// touches the target's contents.
function removeLink(linkPath) {
    if (process.platform === "win32") fs.rmdirSync(linkPath);
    else fs.unlinkSync(linkPath);
}

test("junction escape denied, in-root junction browsing intact", () => {
    const base = tmpDir("edex-junction-");
    const home = path.join(base, "home");
    const outside = path.join(base, "outside");
    fs.mkdirSync(path.join(home, "docs"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(home, "note.txt"), "note");
    fs.writeFileSync(path.join(home, "docs", "doc.txt"), "doc");
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
    fs.symlinkSync(outside, path.join(home, "escape"), "junction");
    fs.symlinkSync(path.join(home, "docs"), path.join(home, "inside"), "junction");

    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordListing(
        home,
        [
            { path: path.join(home, "escape"), targetIsDirectory: true },
            { path: path.join(home, "inside"), targetIsDirectory: true },
            { path: path.join(home, "note.txt"), isFile: true },
        ],
        true
    );
    assert.equal(caps.canList(path.join(home, "escape")).ok, false, "junction out of the granted root is not listable");
    assert.equal(
        caps.canRead(path.join(home, "escape", "secret.txt")),
        false,
        "file through the junction is not readable"
    );
    assert.equal(caps.canRead(path.join(outside, "secret.txt")), false);
    assert.equal(caps.canList(path.join(home, "inside")).ok, true, "in-root junction stays browsable");
    assert.equal(caps.canRead(path.join(home, "note.txt")), true);
});

test("save-after-delete: parent swapped for a ~/.ssh junction is denied", () => {
    const home = tmpDir("edex-junction-swap-");
    fs.mkdirSync(path.join(home, ".ssh"));
    fs.mkdirSync(path.join(home, "sub"));
    fs.mkdirSync(path.join(home, "other"));
    const note = path.join(home, "sub", "authorized_keys");
    fs.writeFileSync(note, "x");
    const caps = new FsCapabilities({ seedRoots: [home] });
    caps.recordRead(note);
    assert.equal(caps.canWrite(note), true);
    // Same spelled path, parent now a junction into ~/.ssh: the
    // recreation target moved, so save-after-delete must refuse.
    fs.rmSync(path.join(home, "sub"), { recursive: true });
    fs.symlinkSync(path.join(home, ".ssh"), path.join(home, "sub"), "junction");
    assert.equal(caps.isSensitive(note), true);
    assert.equal(caps.canWrite(note), false);
    // A junction to an innocent in-root dir is denied too:
    // recreation is only at the exact target that was read.
    removeLink(path.join(home, "sub"));
    fs.symlinkSync(path.join(home, "other"), path.join(home, "sub"), "junction");
    assert.equal(caps.canWrite(note), false);
    // Restoring the real parent makes save-after-delete work again.
    removeLink(path.join(home, "sub"));
    fs.mkdirSync(path.join(home, "sub"));
    assert.equal(caps.canWrite(note), true);
});
