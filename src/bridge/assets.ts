// grid.json is fetched by the renderer from its own view
// staging, not over RPC.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerInvoke } from "../main/rpcRegistry.js";
import type { BootContext } from "../main/bootContext.js";
import { MAX_JSON_FILE_BYTES, readFileCappedSync } from "../lib/jsonFile.js";
import { loadMatchIconFrom } from "../lib/fileIconsLoader.js";
import { sanitizeIcon } from "../lib/fileIcons.js";
import { canonicalRealpathSync } from "../lib/fsCapabilities.js";
import { MAX_LIST_ENTRIES } from "../lib/limits.js";

export function registerAssetsBridge(ctx: BootContext): void {
    const { mirrorReady, requireName, reject, loadFileIcons } = ctx;
    const { themesDir, kblayoutsDir, assetsDir } = ctx.paths;
    // Theme/keyboard reads await the deferred asset mirror so a fresh install cannot race it;
    // after first boot the promise is resolved and this costs nothing.
    registerInvoke("assets", "listThemes", async () => {
        await mirrorReady;
        return fs
            .readdirSync(themesDir)
            .filter((f) => f.endsWith(".json"))
            .map((f) => f.replace(/\.json$/, ""));
    });
    registerInvoke("assets", "listKeyboards", async () => {
        await mirrorReady;
        return fs
            .readdirSync(kblayoutsDir)
            .filter((f) => f.endsWith(".json"))
            .map((f) => f.replace(/\.json$/, ""));
    });
    // requireName stops traversal in the spelled name, but a
    // symlink planted inside themes/keyboards could still point
    // at protected config (settings.json holds the MaxMind key):
    // the resolved file must stay inside the resolved dir and
    // must not be protected/sensitive. A symlink to another file
    // in the same dir (shared theme) keeps working.
    const readAssetJson = (dir: string, name: string): unknown => {
        const file = path.join(dir, `${name}.json`);
        const realDir = canonicalRealpathSync(dir);
        const checkResolved = (realFile: string): void => {
            const rel = path.relative(realDir, realFile);
            if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
                reject(`asset ${name} resolves outside its directory`);
            }
            if (ctx.fsCaps?.isProtected(realFile) || ctx.fsCaps?.isSensitive(realFile)) {
                reject(`asset ${name} is not readable`);
            }
        };
        checkResolved(canonicalRealpathSync(file));
        // Read through one handle, identity-pinned like the fs reads: reopening by
        // path after the realpath check let a swap between check and read serve a
        // different file. Re-resolve after open and require the handle's dev/ino
        // to be the resolved file's; the fd then pins that inode for the read.
        // O_NONBLOCK so a planted FIFO cannot hang the open; fstat refuses it.
        const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
        try {
            const stat = fs.fstatSync(fd);
            if (!stat.isFile()) throw new Error(`JSON file is not a regular file: ${file}`);
            const realFile = canonicalRealpathSync(file);
            checkResolved(realFile);
            const resolvedStat = fs.statSync(realFile);
            // ino 0 = no usable identity (some Windows filesystems); the handle
            // read and post-open re-resolve still narrow the swap window.
            if (stat.ino && (stat.dev !== resolvedStat.dev || stat.ino !== resolvedStat.ino)) {
                reject(`asset ${name} changed while being read`);
            }
            if (stat.size > MAX_JSON_FILE_BYTES) {
                throw new Error(`JSON file is too large (${stat.size} bytes, limit ${MAX_JSON_FILE_BYTES}): ${file}`);
            }
            const buffer = Buffer.alloc(MAX_JSON_FILE_BYTES + 1);
            let total = 0;
            while (total < buffer.length) {
                const read = fs.readSync(fd, buffer, total, buffer.length - total, null);
                if (read === 0) break;
                total += read;
            }
            if (total > MAX_JSON_FILE_BYTES) {
                throw new Error(`JSON file is too large (over ${MAX_JSON_FILE_BYTES} bytes): ${file}`);
            }
            return JSON.parse(buffer.toString("utf-8", 0, total));
        } finally {
            fs.closeSync(fd);
        }
    };
    registerInvoke("assets", "getTheme", async (name) => {
        const themeName = requireName(name, "theme name");
        await mirrorReady;
        return readAssetJson(themesDir, themeName);
    });
    registerInvoke("assets", "getKeyboardLayout", async (name) => {
        const layoutName = requireName(name, "keyboard layout name");
        await mirrorReady;
        return readAssetJson(kblayoutsDir, layoutName);
    });
    registerInvoke("assets", "getBootLog", () =>
        readFileCappedSync(path.join(assetsDir, "misc", "boot_log.txt"), 1024 * 1024)
            .toString("utf-8")
            .split("\n")
    );
    // Display name: settings.username or OS account name (no display_name.txt). os.userInfo() reads
    // passwd directly, so a spoofed USER env var is ignored and the username package is unneeded.
    registerInvoke("assets", "getDisplayName", () => {
        try {
            return os.userInfo().username || null;
        } catch {
            return null;
        }
    });
    // Icon subset by name: full file-icons.json is 3.1MB/1664 icons and structured clone copies it
    // per RPC call; renderer asks only for fixed UI icons + names matchIcons returned.
    registerInvoke("assets", "getIcons", (names) => {
        if (!Array.isArray(names) || names.length > 2048) reject("names must be an array of at most 2048 entries");
        const all = loadFileIcons();
        const subset: Record<string, unknown> = {};
        for (const name of names as unknown[]) {
            if (typeof name !== "string" || name.length > 128) {
                reject("icon names must be strings of at most 128 characters");
            }
            // Sanitised on the way out (numeric dimensions, no
            // script/handlers in svg): the renderer interpolates
            // these into viewBox/innerHTML. Unsafe entries are
            // dropped, not rejected — one bad icon must not break
            // the whole listing; the generic icon renders instead.
            if (Object.hasOwn(all, name as string)) {
                const icon = sanitizeIcon(all[name as string]);
                if (icon) subset[name as string] = icon;
            }
        }
        return subset;
    });
    // Matching needs only the matcher table, not the 3.1MB icon JSON: load file-icons-match.js alone
    // so matchIcons never parses SVG data; ctx.matchIcon is reused when boot already loaded it.
    let matchIconFn: ((name: string) => unknown) | null = null;
    const loadMatchIcon = (): ((name: string) => unknown) => {
        if (matchIconFn) return matchIconFn;
        if (ctx.matchIcon) {
            matchIconFn = ctx.matchIcon;
            return matchIconFn;
        }
        matchIconFn = loadMatchIconFrom(assetsDir);
        return matchIconFn;
    };
    // Bounded name->icon memo (pure function; re-listings re-match the same names). FIFO with
    // batched eviction: an LRU touch (delete+set) on every hit cost ~4x a plain get at 20000
    // hits, and a hot name evicted early simply re-matches once and re-inserts. Cap must exceed
    // two full listings (20000 each, the matchIcons/listDir cap) plus fixed/other-dir names:
    // at one-listing cap, alternating two 20000-name dirs thrashes FIFO to 0 hits and
    // re-matches ~65-95ms per listing (measured). A 2-generation memo measured the same
    // hits/memory with a slower hit path, so the cap simply doubles; 49152 entries of
    // short name->icon-name strings cost roughly 4-8MiB.
    const iconMemo = new Map<string, unknown>();
    const matchIconMemoized = (name: string, matcher: (name: string) => unknown): unknown => {
        // null sentinel for "no icon" so one get() distinguishes
        // a memo hit from a miss.
        const hit = iconMemo.get(name);
        if (hit !== undefined) return hit === null ? undefined : hit;
        const icon = matcher(name);
        iconMemo.set(name, icon ?? null);
        if (iconMemo.size > 49152) {
            let evict = 4096;
            for (const key of iconMemo.keys()) {
                if (evict-- <= 0) break;
                iconMemo.delete(key);
            }
        }
        return icon;
    };
    registerInvoke("assets", "matchIcons", async (names) => {
        // Shared listDir cap (lib/limits): a lower cap here
        // rejected directories listDir had just accepted.
        if (!Array.isArray(names) || names.length > MAX_LIST_ENTRIES)
            reject(`names must be an array of at most ${MAX_LIST_ENTRIES} entries`);
        const matcher = loadMatchIcon();
        const list = names as unknown[];
        const out = new Array<unknown>(list.length);
        // Time-budget yield: first 20000-name match blocked main
        // ~45-120ms sync, and a fixed 1024-name chunk stretched to
        // ~46-74ms on long no-match names (measured) while short
        // names yielded needlessly. Checking the clock every 32
        // names caps a slice at 8ms plus at most 32 matches.
        let sliceStart = performance.now();
        for (let i = 0; i < list.length; i++) {
            if (i > 0 && i % 32 === 0 && performance.now() - sliceStart >= 8) {
                await new Promise<void>((resolve) => setImmediate(resolve));
                sliceStart = performance.now();
            }
            const name = list[i];
            if (typeof name !== "string" || name.length > 512) {
                reject("icon names must be strings of at most 512 characters");
            }
            out[i] = matchIconMemoized(name as string, matcher);
        }
        return out;
    });
}
