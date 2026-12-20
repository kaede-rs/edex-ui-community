// file-icons.json (~3.2MB/1664 icons) parsing. Measured on the
// shipped minified file: the old lazy index cost about the same
// as a whole-document parse (index ~1.2-2.8ms vs parse
// ~1.9-2.9ms) while pinning the raw text plus span index for the
// process lifetime, so parse plainly and let the raw text go.
// Loading itself stays lazy (lib/fileIconsLoader): nothing here
// runs until the first getIcons, and the matcher is a separate
// load, so fixed-icon fetches never pay the matcher require.

// Parsed-icon cache bound shared with the renderer: merged
// listing icons would grow to the whole 1664 set. Evict oldest
// down to the cap, never a name in keep (fixed UI + current
// listing), so an over-cap listing still renders complete;
// evicted icons refetch on demand.
export const ICON_CACHE_MAX = 256;

export function pruneIconCache<T>(
    icons: Record<string, T>,
    keep: ReadonlySet<string>,
    cap: number = ICON_CACHE_MAX
): void {
    let excess = Object.keys(icons).length - cap;
    if (excess <= 0) return;
    for (const name of Object.keys(icons)) {
        if (excess <= 0) break;
        if (keep.has(name)) continue;
        delete icons[name];
        excess--;
    }
}

export function parseFileIcons(rawText: string): Record<string, unknown> {
    return JSON.parse(rawText) as Record<string, unknown>;
}
