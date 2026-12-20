// Payload caps for every bridge handler. (Electron-era sender/frame check is gone: Electrobun
// RPC is bound to the one BrowserView, and navigationRules pin it to views://mainview/*.)
const MAX_PAYLOAD_BYTES = 12 * 1024 * 1024;
const MAX_STRING_LENGTH = 10 * 1024 * 1024;
// 20000, not 10000: listDir returns up to 20000 entries and the renderer sends that many names
// to matchIcons in one call; a lower cap rejected those dirs before the handler's cap ran.
// The byte cap above is the real payload bound.
const MAX_ARRAY_LENGTH = 20000;
const MAX_OBJECT_KEYS = 1000;
const MAX_DEPTH = 8;
const MAX_ARGS = 8;

function estimatePayloadSize(value: unknown, depth: number): number {
    if (depth > MAX_DEPTH) throw new Error("IPC payload too deeply nested");
    if (value === null || value === undefined) return 8;
    switch (typeof value) {
        case "string":
            if (value.length > MAX_STRING_LENGTH) throw new Error("IPC payload string too large");
            return value.length * 2;
        case "number":
        case "boolean":
            return 8;
        case "object": {
            if (Array.isArray(value)) {
                if (value.length > MAX_ARRAY_LENGTH) throw new Error("IPC payload array too large");
                return value.reduce((sum, item) => sum + estimatePayloadSize(item, depth + 1), 16);
            }
            if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
                const bytes = value.byteLength || 0;
                if (bytes > MAX_PAYLOAD_BYTES) throw new Error("IPC payload too large");
                return bytes;
            }
            const record = value as Record<string, unknown>;
            const keys = Object.keys(record);
            if (keys.length > MAX_OBJECT_KEYS) throw new Error("IPC payload object too large");
            return keys.reduce((sum, key) => sum + key.length * 2 + estimatePayloadSize(record[key], depth + 1), 16);
        }
        default:
            throw new Error(`IPC payload contains unsupported type: ${typeof value}`);
    }
}

export function assertPayload(args: readonly unknown[]): void {
    if (args.length > MAX_ARGS) throw new Error("IPC payload has too many arguments");
    const total = args.reduce<number>((sum, arg) => sum + estimatePayloadSize(arg, 0), 0);
    if (total > MAX_PAYLOAD_BYTES) throw new Error("IPC payload too large");
}
