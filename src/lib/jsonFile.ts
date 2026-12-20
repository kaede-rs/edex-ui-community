// Bounded JSON config reads: user-editable files must not wedge main in readFileSync+JSON.parse
// at boot. Cap matches the other 1MiB bridge bounds, far above real configs (settings saves
// capped 256KiB, largest bundled keyboard layout ~16KiB).
import * as fs from "node:fs";

export const MAX_JSON_FILE_BYTES = 1024 * 1024;

export function readJsonFile(filePath: string, maxBytes: number = MAX_JSON_FILE_BYTES): unknown {
    // Open first, then fstat the handle: stat-then-readFileSync on a
    // symlink to /dev/zero or a FIFO blocks or reads without bound,
    // and the path could be swapped between the two calls anyway.
    // O_NONBLOCK so opening a FIFO does not wait for a writer; the
    // fstat regular-file check then refuses it (and devices) outright.
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) {
            throw new Error(`JSON file is not a regular file: ${filePath}`);
        }
        if (stat.size > maxBytes) {
            throw new Error(`JSON file is too large (${stat.size} bytes, limit ${maxBytes}): ${filePath}`);
        }
        // Allocate for the fstat size (+1 to spot growth), not the
        // 1MiB cap: zero-filling 1MiB per settings/theme read cost
        // ~0.1ms a call for a few hundred bytes of JSON. A file
        // growing after fstat still cannot exceed the cap: growth
        // past the first buffer re-reads into a cap-sized one.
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
        if (total > maxBytes) {
            throw new Error(`JSON file is too large (over ${maxBytes} bytes): ${filePath}`);
        }
        return JSON.parse(buffer.toString("utf-8", 0, total));
    } finally {
        fs.closeSync(fd);
    }
}

// One-line bounded rendering of an untrusted string for the log: JSON escaping stops newline/
// control forgery of extra log lines, truncation stops a huge key flooding it.
export function sanitizeForLog(value: string, maxLength: number = 64): string {
    const text = String(value);
    const clipped = text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
    return JSON.stringify(clipped);
}
