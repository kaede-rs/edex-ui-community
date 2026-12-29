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
// innerHTML inside an <svg> element. The bundled JSON is
// trusted, but a replaced/corrupt copy must not become markup
// injection: dimensions must be positive finite numbers
// (numeric strings in the shipped file coerce; null/string
// payloads drop the entry, and the renderer falls back to its
// generic icon), and the svg is allowlist-parsed, not
// denylist-scanned: only shape elements (path/polygon/polyline/
// line/circle/ellipse/rect/g), only presentation attributes
// with value shapes that cannot carry a URL, handler or style
// breakout, comments, and whitespace text. Everything else —
// </svg> breakout, HTML elements (div/input/form/...), <style>
// (document-global CSS once inlined; the shipped .stN rules
// stay rejected too — .st0 means a different fill, even
// display:none, across the 56 styled icons, so inlining them
// restyles sibling icons), href/xlink:href, on*= handlers,
// class names outside the bundled stN/cls-N shapes (an app
// class could restyle/overlay), fill=url(...) — rejects the
// whole icon. A style attribute survives only as safe
// fill-rule/clip-rule-style declarations (the one bundled
// carrier, sorbet, keeps rendering). Measured on the shipped
// 1664 icons: exactly the pre-existing 86 fallbacks reject
// (56 styled + 30 null-dimension), the rest pass; the length
// cap sits above the largest shipped icon (83063 chars).
const MAX_ICON_DIMENSION = 100_000;
const MAX_ICON_SVG_CHARS = 128 * 1024;
const ICON_TAGS = new Set(["path", "polygon", "polyline", "line", "circle", "ellipse", "rect", "g"]);
// Attribute value shapes by name; an attribute not listed here
// (href, id, on*, ...) rejects the icon.
const ICON_ATTR_VALUES: Record<string, RegExp> = {
    d: /^[A-Za-z0-9\s.,+\-eE()]+$/,
    points: /^[A-Za-z0-9\s.,+\-eE()]+$/,
    transform: /^[A-Za-z0-9\s.,+\-eE()]+$/,
    class: /^(?:st\d+|cls-\d+)(?: (?:st\d+|cls-\d+))*$/,
    fill: /^(?:none|currentColor|#[0-9a-fA-F]{3,8}|[a-z]+)$/,
    stroke: /^(?:none|currentColor|#[0-9a-fA-F]{3,8}|[a-z]+)$/,
    "fill-rule": /^(?:nonzero|evenodd)$/,
    "clip-rule": /^(?:nonzero|evenodd)$/,
    "stroke-linecap": /^(?:butt|round|square)$/,
    "stroke-linejoin": /^(?:miter|round|bevel)$/,
    "stroke-dasharray": /^[0-9\s.,%+-]+$/,
};
const ICON_NUMERIC_ATTRS = new Set([
    "cx",
    "cy",
    "r",
    "rx",
    "ry",
    "x",
    "y",
    "x1",
    "y1",
    "x2",
    "y2",
    "width",
    "height",
    "stroke-width",
    "opacity",
    "fill-opacity",
    "stroke-opacity",
]);
const ICON_NUMERIC_VALUE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?%?$/i;
// Safe style declarations only: paint/rule properties with
// plain values, no url()/expression/positioning.
const ICON_STYLE_DECL =
    /^(?:fill-rule|clip-rule|fill|stroke|stroke-width|opacity|fill-opacity|stroke-opacity)\s*:\s*(?:none|currentColor|nonzero|evenodd|#[0-9a-fA-F]{3,8}|[a-z]+|[+-]?(?:\d+\.?\d*|\.\d+)%?)$/;

function isSafeIconSvg(svg: string): boolean {
    if (svg.length > MAX_ICON_SVG_CHARS) return false;
    let index = 0;
    while (index < svg.length) {
        const lt = svg.indexOf("<", index);
        const text = lt === -1 ? svg.slice(index) : svg.slice(index, lt);
        // Text nodes: whitespace only (the shipped set has no
        // other text outside its rejected <style> elements).
        if (text.trim() !== "") return false;
        if (lt === -1) return true;
        if (svg.startsWith("<!--", lt)) {
            const end = svg.indexOf("-->", lt + 4);
            if (end === -1) return false;
            index = end + 3;
            continue;
        }
        const tag = /^<(\/?)([A-Za-z][A-Za-z0-9-]*)/.exec(svg.slice(lt));
        if (!tag || !ICON_TAGS.has(tag[2] as string)) return false;
        index = lt + tag[0].length;
        if (tag[1] === "/") {
            // Closing tag: only optional whitespace before >.
            const close = /^\s*>/.exec(svg.slice(index));
            if (!close) return false;
            index += close[0].length;
            continue;
        }
        const seenAttrs = new Set<string>();
        for (;;) {
            const rest = svg.slice(index);
            const end = /^\s*(\/?)>/.exec(rest);
            if (end) {
                index += end[0].length;
                break;
            }
            // Attributes are whitespace-separated name="value"
            // (or single-quoted); unquoted values and stray
            // characters reject, so no separator trick ("/onload=",
            // '"onload=') can smuggle a handler past the parser.
            const attr = /^\s+([A-Za-z][A-Za-z0-9-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/.exec(rest);
            if (!attr) return false;
            index += attr[0].length;
            const name = attr[1] as string;
            const value = attr[2] ?? attr[3];
            if (value === undefined || seenAttrs.has(name)) return false;
            seenAttrs.add(name);
            if (name === "style") {
                const decls = value
                    .split(";")
                    .map((decl) => decl.trim())
                    .filter(Boolean);
                if (!decls.length || !decls.every((decl) => ICON_STYLE_DECL.test(decl))) return false;
            } else if (ICON_NUMERIC_ATTRS.has(name)) {
                if (!ICON_NUMERIC_VALUE.test(value)) return false;
            } else {
                const shape = ICON_ATTR_VALUES[name];
                if (!shape || !shape.test(value)) return false;
            }
        }
    }
    return true;
}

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
    if (w === null || h === null || typeof svg !== "string" || !isSafeIconSvg(svg)) return null;
    return { width: w, height: h, svg };
}
