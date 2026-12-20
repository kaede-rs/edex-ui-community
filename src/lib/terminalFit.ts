// Fit correction (upstream #302): some resolutions need a cols/rows nudge over FitAddon. Keyed
// on the window's own size, not screen: multi-monitor/windowed screen != terminal size.
// Fullscreen unchanged (inner == display there).

export interface TerminalFitCorrection {
    x: number;
    y: number;
}

/** @param width/height window inner size (CSS px); @param termFontSize configured font size */
export function terminalFitCorrection(width: number, height: number, termFontSize: number): TerminalFitCorrection {
    const w = Math.round(width);
    const h = Math.round(height);
    let x = 1;
    let y = 0;
    if (w > 0 && h > 0) {
        const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
        const d = gcd(w, h);
        if (d === 100) {
            y = 1;
            x = 3;
        }
        if (d === 256) x = 2;
    }
    if (termFontSize < 15) y = y - 1;
    return { x, y };
}
