// Network totals: pretty-bytes (default options) port, 1000-based; parity pinned vs 7.2.0 in
// tests. ESM-only upstream + sandboxed renderer, hence the port.
const BYTE_UNITS = ["B", "kB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"];

export function formatNetworkBytes(number: number): string {
    if (!Number.isFinite(number)) {
        throw new TypeError(`Expected a finite number, got ${typeof number}: ${number}`);
    }

    const isNegative = number < 0;
    const prefix = isNegative ? "-" : "";

    if (isNegative) {
        number = -number;
    }

    if (number < 1) {
        return prefix + number + " " + BYTE_UNITS[0];
    }

    const exponent = Math.min(Math.floor(Math.log10(number) / 3), BYTE_UNITS.length - 1);
    number /= Math.pow(1000, exponent);

    let numberString = Number(number.toPrecision(3));

    // pretty-bytes 7.x: a value that rounds up to the base is promoted to
    // the next unit (999500 bytes -> "1 MB", not "1000 kB").
    let unitIndex = exponent;
    if (numberString >= 1000 && unitIndex < BYTE_UNITS.length - 1) {
        numberString /= 1000;
        unitIndex += 1;
    }

    return prefix + numberString + " " + BYTE_UNITS[unitIndex];
}

// Disk/file sizes: 1024-based, "KB", 2 decimals. Kept distinct from the
// network format above so neither display changes.
export function formatDiskSize(bytes: number, decimals?: number): string {
    if (bytes === 0) return "0 Bytes";
    const base = 1024;
    const places = decimals || 2;
    const units = ["Bytes", "KB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"];
    const exponent = Math.floor(Math.log(bytes) / Math.log(base));
    return parseFloat((bytes / Math.pow(base, exponent)).toFixed(places)) + " " + units[exponent];
}
