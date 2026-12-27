// artifacts/SHA256SUMS over the installer + stable-* update files.
// Single implementation: CI runs this too. Sums detect corruption
// only; unsigned builds prove no authorship.
import fs from "node:fs";
import path from "node:path";

// Optional argv[2] overrides the artifacts dir (tests run it
// against a tmp fixture; CI/local use the repo artifacts/).
const artifactsDir = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.join(import.meta.dirname, "..", "artifacts");
/** @type {Set<string>} */
const artifacts = new Set();
for await (const name of new Bun.Glob("*.{dmg,zip,tar.gz}").scan({ cwd: artifactsDir })) {
    artifacts.add(name);
}
for await (const name of new Bun.Glob("stable-*").scan({ cwd: artifactsDir })) {
    artifacts.add(name);
}
// Regular files only: a stable-* directory (or fifo/socket) in
// artifacts/ is not an installer and must not fail the checksum.
const files = [...artifacts]
    .filter((name) => {
        try {
            return fs.statSync(path.join(artifactsDir, name)).isFile();
        } catch {
            return false;
        }
    })
    .sort();
if (files.length === 0) {
    console.error("No installer artifacts found in artifacts/ (run `bun run build:stable` first)");
    process.exit(1);
}
/** @type {string[]} */
const lines = [];
for (const name of files) {
    // Streamed: installers are ~189MiB, do not load one into memory.
    const hasher = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(path.join(artifactsDir, name)).stream()) {
        hasher.update(chunk);
    }
    lines.push(`${hasher.digest("hex")}  ${name}`);
}
await Bun.write(path.join(artifactsDir, "SHA256SUMS"), lines.join("\n") + "\n");
console.log(lines.join("\n"));
