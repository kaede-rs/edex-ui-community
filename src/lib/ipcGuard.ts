import { MAX_LIST_ENTRIES } from "./limits.js";

// Payload caps for every bridge handler. (Electrobun RPC is
// bound to the one BrowserView, and navigationRules pin it to
// views://mainview/*.)
const MAX_PAYLOAD_BYTES = 12 * 1024 * 1024;
const MAX_STRING_LENGTH = 10 * 1024 * 1024;
// Derived from the listDir cap (lib/limits): a lower array cap
// rejected full listings before the handler's cap ran.
const MAX_ARRAY_LENGTH = MAX_LIST_ENTRIES;
const MAX_OBJECT_KEYS = 1000;
const MAX_DEPTH = 8;
const MAX_ARGS = 8;

// Budget-threaded estimate: every node is charged against the
// remaining budget and the walk aborts the moment the cap is
// passed, instead of sizing the whole (renderer-controlled)
// payload first — a payload far over the cap must not cost a
// full traversal, getters included, to refuse.
function estimatePayloadSize(value: unknown, depth: number, budget: number): number {
    if (depth > MAX_DEPTH) throw new Error("IPC payload too deeply nested");
    if (value === null || value === undefined) return 8;
    switch (typeof value) {
        case "string": {
            if (value.length > MAX_STRING_LENGTH) throw new Error("IPC payload string too large");
            const size = value.length * 2;
            if (size > budget) throw new Error("IPC payload too large");
            return size;
        }
        case "number":
        case "boolean":
            return 8;
        case "object": {
            if (Array.isArray(value)) {
                if (value.length > MAX_ARRAY_LENGTH) throw new Error("IPC payload array too large");
                let sum = 16;
                for (const item of value) {
                    sum += estimatePayloadSize(item, depth + 1, budget - sum);
                    if (sum > budget) throw new Error("IPC payload too large");
                }
                return sum;
            }
            if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
                const bytes = value.byteLength || 0;
                if (bytes > MAX_PAYLOAD_BYTES || bytes > budget) throw new Error("IPC payload too large");
                return bytes;
            }
            const record = value as Record<string, unknown>;
            const keys = Object.keys(record);
            if (keys.length > MAX_OBJECT_KEYS) throw new Error("IPC payload object too large");
            let sum = 16;
            for (const key of keys) {
                sum += key.length * 2 + estimatePayloadSize(record[key], depth + 1, budget - sum);
                if (sum > budget) throw new Error("IPC payload too large");
            }
            return sum;
        }
        default:
            throw new Error(`IPC payload contains unsupported type: ${typeof value}`);
    }
}

export function assertPayload(args: readonly unknown[]): void {
    if (args.length > MAX_ARGS) throw new Error("IPC payload has too many arguments");
    let total = 0;
    for (const arg of args) {
        total += estimatePayloadSize(arg, 0, MAX_PAYLOAD_BYTES - total);
        if (total > MAX_PAYLOAD_BYTES) throw new Error("IPC payload too large");
    }
}
