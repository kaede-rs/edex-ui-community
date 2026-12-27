// Effective xterm font size: configured size divided by
// devicePixelRatio keeps physical glyph size at the upstream value
// under fractional Wayland scaling. A non-positive/non-finite
// configured size (hand-edited settings) falls back to 15 instead
// of handing xterm a negative/Infinity font size.
export function terminalFontSize(configured: unknown, devicePixelRatio: unknown): number {
    const configuredSize = Number(configured);
    const size = Number.isFinite(configuredSize) && configuredSize > 0 ? configuredSize : 15;
    const scale = Number(devicePixelRatio);
    if (!Number.isFinite(scale) || scale <= 0) return size;
    return size / scale;
}
