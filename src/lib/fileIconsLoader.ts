// Lazy file-icons loader: file-icons.json is ~3.2MB/1664 icons and the matcher require
// costs 18-30ms of main-thread time, so neither loads at boot. Icons and matcher load
// separately: getIcons (fixed UI icons, first listing) parses only the JSON and never
// pays the matcher require; matchIcons loads only the matcher. warmUp moves both
// first-load costs off the first listing on the intro path: boot schedules it after
// window creation and it waits out the window's first paint. Skip/nointro listings
// can beat it, so the renderer pre-warms both loads at shell build instead
// (filesystemState attach). A warm-up failure is reported, not fatal — the
// failed half stays unset, so the first listing retries that load exactly as before
// warm-up existed.
import * as path from "node:path";
import { createRequire } from "node:module";
import { parseFileIcons } from "./fileIcons.js";
import { readFileCappedSync } from "./jsonFile.js";

// file-icons.json is ~3.2MB bundled; cap far above that so a replaced
// local copy cannot balloon main on first listing.
const MAX_FILE_ICONS_BYTES = 16 * 1024 * 1024;

export function loadMatchIconFrom(assetsDir: string): (name: string) => unknown {
    const require = createRequire(import.meta.url);
    const matcher: unknown = require(path.join(assetsDir, "misc", "file-icons-match.js"));
    return (typeof matcher === "function" ? matcher : (matcher as { default: unknown }).default) as (
        name: string
    ) => unknown;
}

export interface FileIconsLoader {
    loadFileIcons: () => Record<string, unknown>;
    loadMatchIcon: () => (name: string) => unknown;
    readonly matchIcon: ((name: string) => unknown) | null;
    warmUp: (onError: (err: unknown) => void) => void;
}

export function createFileIconsLoader(assetsDir: string): FileIconsLoader {
    let matchIcon: ((name: string) => unknown) | null = null;
    let fileIcons: Record<string, unknown> | null = null;
    const loadFileIcons = (): Record<string, unknown> => {
        if (!fileIcons) {
            // The raw text is a temporary: parseFileIcons keeps
            // only the object graph, not the ~3.2MB source.
            fileIcons = parseFileIcons(
                readFileCappedSync(path.join(assetsDir, "icons", "file-icons.json"), MAX_FILE_ICONS_BYTES).toString(
                    "utf8"
                )
            );
        }
        return fileIcons;
    };
    const loadMatchIcon = (): ((name: string) => unknown) => {
        if (!matchIcon) matchIcon = loadMatchIconFrom(assetsDir);
        return matchIcon;
    };
    return {
        loadFileIcons,
        loadMatchIcon,
        get matchIcon() {
            return matchIcon;
        },
        warmUp: (onError) => {
            // 1500ms: setTimeout(0) landed both loads (~40ms of
            // main) right on window creation/first paint, and
            // 350ms still sat in the sysinfo/terminal start burst.
            // Only the intro path relies on this timer (boot log +
            // title + initUI's ~3.2s delay chain put the first
            // listing well past it); skip/nointro pre-warm from
            // the renderer at shell build, so shortening this
            // would only move the block into the start burst.
            // Halves in separate macrotasks so neither block
            // stacks on the other.
            setTimeout(() => {
                let failure: unknown = null;
                try {
                    loadFileIcons();
                } catch (err) {
                    failure = err;
                }
                setTimeout(() => {
                    // Independent halves: one failing (e.g. icons
                    // not mirrored yet) must not skip the other.
                    try {
                        loadMatchIcon();
                    } catch (err) {
                        failure ??= err;
                    }
                    if (failure !== null) onError(failure);
                }, 0).unref();
            }, 1500).unref();
        },
    };
}
