// Write artifacts/SHA256SUMS over the installer and the Electrobun update files
// (stable-*: update.json, tar.zst payload, checksum.json). Single implementation:
// CI runs this too. Sums detect corruption only; unsigned builds prove no
// authorship. Run: bun run checksum (after build:stable).
import path from "node:path";

const artifactsDir = path.join(import.meta.dirname, "..", "artifacts");
const artifacts = [];
for await (const name of new Bun.Glob("*.{dmg,zip,tar.gz}").scan({ cwd: artifactsDir })) {
    artifacts.push(name);
}
for await (const name of new Bun.Glob("stable-*").scan({ cwd: artifactsDir })) {
    artifacts.push(name);
}
artifacts.sort();
if (artifacts.length === 0) {
    console.error("No installer artifacts found in artifacts/ (run `bun run build:stable` first)");
    process.exit(1);
}
const lines = [];
for (const name of artifacts) {
    // Streamed: installers are ~189MiB, do not load one into memory.
    const hasher = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(path.join(artifactsDir, name)).stream()) {
        hasher.update(chunk);
    }
    lines.push(`${hasher.digest("hex")}  ${name}`);
}
await Bun.write(path.join(artifactsDir, "SHA256SUMS"), lines.join("\n") + "\n");
console.log(lines.join("\n"));
