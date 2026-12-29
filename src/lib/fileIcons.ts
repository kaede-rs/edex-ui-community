// file-icons.json (~3.2MB/1664 icons) parsing. Measured on the
// shipped minified file: a lazy span index costs about the same
// as a whole-document parse (index ~1.2-2.8ms vs parse
// ~1.9-2.9ms) while pinning the raw text plus index for the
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

export interface SanitizedIcon {
    width: number;
    height: number;
    svg: string;
}

// Runtime check before an icon crosses to the renderer, which
// interpolates width/height into a viewBox and svg into
// innerHTML. The bundled JSON is trusted, but a replaced/corrupt
// copy must not become markup injection: dimensions must be
// positive finite numbers (numeric strings in the shipped file
// coerce; null/string payloads drop the entry, and the renderer
// falls back to its generic icon), and the svg must carry no
// active content: <script>, on*= handlers however separated
// ("/onload=" and '"onload=' right after a quoted value are
// valid markup), <style> (document-global CSS once inlined;
// the shipped .stN rules stay rejected too — .st0 means a
// different fill, even display:none, across the 56 styled
// icons, so inlining them restyles sibling icons), <a> (click
// target), <foreignObject> (embedded HTML), SMIL
// <animate>/<set> (can retarget href), or embedding/reference
// elements (<image>/<use>/<feImage> fetch or clone external
// content, <iframe>/<object>/<embed>/<form> embed active
// content, <math> re-enters HTML parsing). Rejection is
// whole-icon, never regex-stripping, so malformed nesting
// cannot smuggle a survivor past. Lightweight by design — a
// full SVG sanitizer for a bundled asset is out of scope.
const MAX_ICON_DIMENSION = 100_000;
const UNSAFE_SVG =
    /<script\b|<\/?(?:style|a|foreignObject|animate(?:Transform|Motion|Color)?|set|image|use|feImage|iframe|object|embed|math|form)\b|[\s/"'`]on[a-z]+\s*=/i;

export function sanitizeIcon(value: unknown): SanitizedIcon | null {
    if (!value || typeof value !== "object") return null;
    const { width, height, svg } = value as { width?: unknown; height?: unknown; svg?: unknown };
    const dimension = (input: unknown): number | null => {
        const num =
            typeof input === "number" ? input : typeof input === "string" && input.trim() !== "" ? Number(input) : NaN;
        return Number.isFinite(num) && num > 0 && num <= MAX_ICON_DIMENSION ? num : null;
    };
    const w = dimension(width);
    const h = dimension(height);
    if (w === null || h === null || typeof svg !== "string" || UNSAFE_SVG.test(svg)) return null;
    return { width: w, height: h, svg };
}
