// Cols/rows wire format shared by renderer sendSizeToServer and bridge parseTerminalResize:
// clamp 1-1000, zero-pad to 3 digits. Callers normalize input first; this only clamps/formats.
export function formatTerminalDimension(value: number): string {
    return String(Math.min(1000, Math.max(1, value))).padStart(3, "0");
}
