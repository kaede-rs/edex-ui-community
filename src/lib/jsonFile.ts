// Bounded JSON config reads: user-editable files must not wedge main in readFileSync+JSON.parse
// at boot. Cap matches the other 1MiB bridge bounds, far above real configs (settings saves
// capped 256KiB, largest bundled keyboard layout ~16KiB).
import * as fs from "node:fs";

export const MAX_JSON_FILE_BYTES = 1024 * 1024;

// Bounded local-file read: O_NONBLOCK so a planted FIFO cannot hang the
// open, fstat refuses non-regular files, cap enforced as bytes arrive
// (growth after fstat included). Allocate for the fstat size, not the
// cap: zero-filling 1MiB per settings/theme read cost ~0.1ms a call.
export function readFileCappedSync(filePath: string, maxBytes: number): Buffer {
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) throw new Error(`file is not a regular file: ${filePath}`);
        if (stat.size > maxBytes) {
            throw new Error(`file is too large (${stat.size} bytes, limit ${maxBytes}): ${filePath}`);
        }
        let buffer = Buffer.alloc(Math.min(stat.size + 1, maxBytes + 1));
        let total = 0;
        for (;;) {
            while (total < buffer.length) {
                const read = fs.readSync(fd, buffer, total, buffer.length - total, null);
                if (read === 0) break;
                total += read;
            }
            if (total < buffer.length || buffer.length > maxBytes) break;
            const grown = Buffer.alloc(maxBytes + 1);
            buffer.copy(grown, 0, 0, total);
            buffer = grown;
        }
        if (total > maxBytes) throw new Error(`file is too large (over ${maxBytes} bytes): ${filePath}`);
        return buffer.subarray(0, total);
    } finally {
        fs.closeSync(fd);
    }
}

export async function readFileCapped(filePath: string, maxBytes: number): Promise<Buffer> {
    const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw new Error(`file is not a regular file: ${filePath}`);
        if (stat.size > maxBytes) {
            throw new Error(`file is too large (${stat.size} bytes, limit ${maxBytes}): ${filePath}`);
        }
        const chunks: Buffer[] = [];
        let total = 0;
        for (;;) {
            const chunk = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - total));
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
            if (bytesRead === 0) break;
            total += bytesRead;
            if (total > maxBytes) throw new Error(`file is too large (over ${maxBytes} bytes): ${filePath}`);
            chunks.push(chunk.subarray(0, bytesRead));
        }
        return Buffer.concat(chunks, total);
    } finally {
        await handle.close();
    }
}

export function readJsonFile(filePath: string, maxBytes: number = MAX_JSON_FILE_BYTES): unknown {
    try {
        return JSON.parse(readFileCappedSync(filePath, maxBytes).toString("utf-8"));
    } catch (err) {
        // Keep the JSON-specific wording callers/logs already show.
        if (err instanceof Error && err.message.startsWith("file is")) {
            throw new Error(`JSON ${err.message}`, { cause: err });
        }
        throw err;
    }
}

// One-line bounded rendering of an untrusted string for the log: JSON escaping stops newline/
// control forgery of extra log lines, truncation stops a huge key flooding it.
export function sanitizeForLog(value: string, maxLength: number = 64): string {
    const text = String(value);
    const clipped = text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
    return JSON.stringify(clipped);
}
