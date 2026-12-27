// Websocket frames may arrive as Buffers; terminal input
// handling expects the string form.
export function normalizeWsMessage(msg: string | { toString(): string }): string {
    return typeof msg === "string" ? msg : msg.toString();
}
