// Shared temp-tree fixtures: one mkdtemp spelling and one home/outside skeleton, so a platform
// quirk (Windows symlink privilege, tmpdir shape) is fixed in one place instead of per file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The returned path never contains a dot segment (".tmp-xxx"): capability checks treat any
// dot segment as hidden/sensitive, so a TMPDIR like ~/workspace/.tmp-xxx would make granted
// fixture roots look sensitive and fail unrelated tests. When os.tmpdir() has one, fall back
// to the same path with the dots stripped (created on demand), then to build/test-tmp under
// the repo (gitignored, like componentMount's outdirs) if that is not writable.
function hasDotSegment(p) {
    return p.split(/[\\/]/).some((segment) => segment.length > 1 && segment.startsWith("."));
}

function tmpBase() {
    let base = os.tmpdir();
    if (!hasDotSegment(base)) {
        try {
            // A symlinked tmpdir can still resolve under a dot segment.
            if (!hasDotSegment(fs.realpathSync(base))) return [base];
            base = fs.realpathSync(base);
        } catch {
            return [base]; // mkdtemp below surfaces a real failure.
        }
    }
    const stripped = base
        .split(path.sep)
        .map((segment) => (segment.length > 1 && segment.startsWith(".") ? segment.slice(1) : segment))
        .join(path.sep);
    return [stripped, path.join(process.cwd(), "build", "test-tmp")];
}

// Every tmpDir is removed at process exit: per-test rmSync was
// opt-in and most callers skipped it, leaving ~150 dirs per run
// in /tmp. Exit (not afterAll) because a hook registered here
// only binds to the first importing file; tests that rmSync
// their dir earlier are unaffected (force). A dir a test made
// read-only must not block the rest, hence per-dir try/catch.
const liveTmpDirs = new Set();
process.once("exit", () => {
    for (const dir of liveTmpDirs) {
        try {
            fs.rmSync(dir, { recursive: true, force: true });
        } catch {
            // Best effort: one undeletable fixture must not strand the others.
        }
    }
});

export function tmpDir(prefix = "edex-test-") {
    const safePrefix = prefix.replace(/^\.+/, "");
    let lastError;
    for (const base of tmpBase()) {
        try {
            fs.mkdirSync(base, { recursive: true });
            const dir = fs.mkdtempSync(path.join(base, safePrefix));
            liveTmpDirs.add(dir);
            return dir;
        } catch (err) {
            lastError = err;
        }
    }
    throw lastError;
}

// base/home[/outside] skeleton. Fixture files/links are seeded from paths
// relative to base ("home/note.txt", ["outside", "home/escape-dir", "dir"])
// so each file states its tree in one call instead of re-rolling mkdir/write
// boilerplate; parent directories are created as needed.
export function makeTree(prefix, { outside = false, files = {}, links = [] } = {}) {
    const base = tmpDir(prefix);
    const home = path.join(base, "home");
    fs.mkdirSync(home, { recursive: true });
    const tree = { base, home };
    if (outside) {
        tree.outside = path.join(base, "outside");
        fs.mkdirSync(tree.outside, { recursive: true });
    }
    for (const [rel, content] of Object.entries(files)) {
        const file = path.join(base, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    }
    // Best-effort: only the symlink tests depend on the links.
    for (const [target, link, type] of links) trySymlink(path.join(base, target), path.join(base, link), type);
    return tree;
}

// Best-effort symlink for fixtures whose other assertions must still run where creation needs
// privilege (Windows without Developer Mode). `type` ("file"/"dir") is ignored on POSIX but
// decides the link kind on Windows, where a directory link without it is created wrong.
// Returns whether the link exists; tests that depend on the link itself try-and-skip on false
// (Windows without Developer Mode) instead of skipping win32 unconditionally.
export function trySymlink(target, linkPath, type = "file") {
    try {
        fs.symlinkSync(target, linkPath, type);
        return true;
    } catch {
        return false;
    }
}

// Repo file as text, for the source-string asserts that pin
// declarative wiring with no local runtime (CI YAML, CSS,
// boot order). One spelling: fileURLToPath, not URL.pathname
// (on Windows the latter yields "/C:/..." which fs cannot open).
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
export function readSource(rel) {
    return fs.readFileSync(path.join(repoRoot, rel), "utf8");
}
