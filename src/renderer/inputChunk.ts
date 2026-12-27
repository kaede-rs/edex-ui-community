// Split terminal input into WebSocket frames safely under the
// server's 1MiB maxPayloadLength: one oversized paste frame
// closed the socket (1009) and killed the tab. Budget is UTF-8
// bytes, not code units, and a surrogate pair is never split.
const MAX_FRAME_BYTES = 256 * 1024;

export function chunkTerminalInput(text: string): string[] {
    // Fast path: 3 bytes/code unit is the BMP worst case (a
    // surrogate pair is 4 bytes per 2 units), so short input
    // provably fits one frame without measuring it.
    if (text.length * 3 <= MAX_FRAME_BYTES) return text ? [text] : [];
    const chunks: string[] = [];
    let start = 0;
    let bytes = 0;
    for (let i = 0; i < text.length;) {
        const code = text.codePointAt(i) as number;
        const units = code > 0xffff ? 2 : 1;
        const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
        if (bytes + size > MAX_FRAME_BYTES && i > start) {
            chunks.push(text.slice(start, i));
            start = i;
            bytes = 0;
        }
        bytes += size;
        i += units;
    }
    if (start < text.length) chunks.push(text.slice(start));
    return chunks;
}
