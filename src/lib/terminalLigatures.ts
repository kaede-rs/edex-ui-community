// Ligatures addon gate: the addon (~195KB) only joins glyphs the
// font actually ligates, so fonts with no programming ligatures
// skip the import entirely. Only positively-known no-ligature
// families are listed; unknown/custom fonts load the addon (the
// safe side — a missed ligature font would silently lose them).
const NO_LIGATURE_FONTS = new Set([
    "fira mono",
    "menlo",
    "monaco",
    "consolas",
    "courier new",
    "dejavu sans mono",
    "liberation mono",
]);

export function shouldLoadLigatures(fontFamily: string | undefined): boolean {
    if (!fontFamily) return true;
    // First family of the stack decides: fallbacks only render
    // glyphs the primary lacks.
    const primary = (fontFamily.split(",")[0] ?? "")
        .trim()
        .replace(/^["']|["']$/g, "")
        .toLowerCase();
    return !NO_LIGATURE_FONTS.has(primary);
}
