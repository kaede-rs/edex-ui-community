// Regenerate media/icon.iconset/ (macOS set in electrobun.config; Electrobun rejects the .icns)
// from media/logo.svg: bun --install=fallback tools/generate-iconset.js. sharp is deliberately
// not a project dependency (needed only when the logo changes; CI never installs it):
// --install=fallback fetches it into Bun's cache without touching package.json/bun.lock, and
// the version is pinned in the import specifier so regeneration never silently upgrades sharp.
import fs from "node:fs";
import path from "node:path";

// Write a rendered iconset whole: atomic per file (write beside
// the target, rename over it, so an interrupted run never leaves
// a truncated PNG), then remove stale files the current entry
// list does not name (residue Electrobun would ship). Exported
// for the fixture test; rendering stays in main (sharp).
/** @param {string} outDir @param {Array<[string, number]>} entries @param {Map<number, Buffer>} rendered */
export function writeIconset(outDir, entries, rendered) {
    for (const [name, size] of entries) {
        const png = rendered.get(size);
        if (!png) throw new Error(`icon size ${size} was not rendered`);
        // Atomic per file: write beside the target, rename over it,
        // so an interrupted run never leaves a truncated PNG.
        const dest = path.join(outDir, name);
        const tmp = path.join(outDir, `.${name}.${process.pid}.tmp`);
        fs.writeFileSync(tmp, png);
        fs.renameSync(tmp, dest);
        console.log(`${name} (${size}x${size})`);
    }
    // Stale cleanup: the iconset is generated whole, so a file the
    // current entry list does not name (renamed/removed size, old
    // temp) is residue Electrobun would ship; remove and log it.
    const expected = new Set(entries.map(([name]) => name));
    for (const name of fs.readdirSync(outDir).sort()) {
        if (expected.has(name)) continue;
        fs.rmSync(path.join(outDir, name), { recursive: true, force: true });
        console.log(`removed stale ${name}`);
    }
}

async function main() {
    /** @type {any} -- sharp is fetched on demand, never installed, so it has no types here */
    let sharp;
    try {
        // @ts-expect-error -- sharp@0.35.6 is not a project dependency (see header)
        sharp = (await import("sharp@0.35.6")).default;
    } catch {
        console.error("sharp@0.35.6 is required: run as `bun --install=fallback tools/generate-iconset.js`.");
        process.exit(1);
    }
    const root = path.join(import.meta.dirname, "..");
    const source = path.join(root, "media", "logo.svg");
    const outDir = path.join(root, "media", "icon.iconset");

    // Apple's iconset naming: each point size at 1x and @2x. The
    // pixel sizes repeat (128@2x is 256px, same as 256x256), so
    // render each pixel size once and copy it to every name.
    /** @type {Array<[string, number]>} */
    const entries = [
        ["icon_16x16.png", 16],
        ["icon_16x16@2x.png", 32],
        ["icon_32x32.png", 32],
        ["icon_32x32@2x.png", 64],
        ["icon_128x128.png", 128],
        ["icon_128x128@2x.png", 256],
        ["icon_256x256.png", 256],
        ["icon_256x256@2x.png", 512],
        ["icon_512x512.png", 512],
        ["icon_512x512@2x.png", 1024],
    ];

    fs.mkdirSync(outDir, { recursive: true });
    // Render everything before writing anything: a sharp failure
    // mid-set must not leave a half-new iconset on disk.
    /** @type {Map<number, Buffer>} */
    const rendered = new Map();
    for (const [, size] of entries) {
        if (!rendered.has(size)) {
            // logo.svg is 459mm square, so the default density
            // rasterizes far past sharp's pixel limit; render at a
            // fixed high density and let resize do the downscale.
            rendered.set(
                size,
                await sharp(source, { density: 300, limitInputPixels: false }).resize(size, size).png().toBuffer()
            );
        }
    }
    writeIconset(outDir, entries, rendered);
}

if (import.meta.main) await main();
