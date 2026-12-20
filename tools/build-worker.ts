// Bundle the sysinfo worker: Hutch bundles only the main entry, so the Worker ships as its own
// self-contained bundle (si included), copied to Resources/app/bun/siWorker.js by config.
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const result = await Bun.build({
    entrypoints: [path.join(root, "src/main/siWorker.ts")],
    outdir: path.join(root, "build/worker"),
    target: "bun",
    format: "esm",
    minify: !process.argv.includes("--dev"),
    naming: { entry: "siWorker.js" },
});
if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("Bun.build failed: siWorker");
}
for (const out of result.outputs) {
    console.log(`bundle: ${path.basename(out.path)} ${(out.size / 1024).toFixed(1)} KiB`);
}
