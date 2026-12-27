// Public-IP classification for the geo bridge: private/loopback/
// link-local addresses are "no geo record", not an error.
import * as net from "node:net";

function isPublicIpv4(a: number, b: number): boolean {
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
    if (a >= 224) return false; // multicast / reserved
    return true;
}

// Expand an IPv6 literal to its eight 16-bit groups, embedded
// dotted-quad tail included; null when unparseable. Callers have
// already validated with net.isIP, so this only normalizes.
function ipv6Groups(ip: string): number[] | null {
    let text = ip.toLowerCase();
    const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
    if (dotted) {
        const [a = 0, b = 0, c = 0, d = 0] = (dotted[1] as string).split(".").map(Number);
        text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
    const halves = text.split("::");
    if (halves.length > 2) return null;
    const parseHalf = (half: string): number[] =>
        half === "" ? [] : half.split(":").map((group) => parseInt(group, 16));
    const head = parseHalf(halves[0] as string);
    const tail = halves.length === 2 ? parseHalf(halves[1] as string) : [];
    const groups = halves.length === 2 ? [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail] : head;
    return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff)
        ? groups
        : null;
}

export function isPublicIp(ip: unknown): boolean {
    if (typeof ip !== "string") return false;
    const version = net.isIP(ip);
    if (version === 4) {
        const [a = -1, b = -1] = ip.split(".").map(Number);
        return isPublicIpv4(a, b);
    }
    if (version === 6) {
        const groups = ipv6Groups(ip);
        if (!groups) return false;
        const [first = 0] = groups;
        if (groups.every((group) => group === 0)) return false; // ::
        if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return false; // ::1
        // fe80::/10 link-local, fc00::/7 unique-local, ff00::/8 multicast
        if ((first & 0xffc0) === 0xfe80) return false;
        if ((first & 0xfe00) === 0xfc00) return false;
        if ((first & 0xff00) === 0xff00) return false;
        // IPv4-mapped ::ffff:0:0/96 in any spelling (dotted,
        // hex ::ffff:7f00:1, fully expanded): classify by the
        // embedded IPv4, never as a public IPv6.
        if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
            return isPublicIpv4((groups[6] as number) >> 8, (groups[6] as number) & 0xff);
        }
        return true;
    }
    return false;
}
