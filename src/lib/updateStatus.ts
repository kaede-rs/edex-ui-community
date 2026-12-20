// Pure update-check version comparison (latest/dev/available).
export type UpdateStatus = "latest" | "dev" | "available";

// Tags and running version may or may not carry "v": normalise both sides instead of slicing
// the tag's first character, which turned bare "2.2.8" into ".2.8".
function normalizeVersion(version: string): string {
    return String(version).trim().replace(/^v/i, "");
}

interface ParsedVersion {
    core: number[];
    prerelease: string[];
}

// Semver parse: numeric core, prerelease after "-", build metadata after "+" ignored, missing
// core segments = 0. Unparseable -> null; caller falls back to string equality so a garbage
// tag never claims an update numerically (bridge rejects non-semver tags first).
function parseVersion(version: string): ParsedVersion | null {
    const withoutBuild = normalizeVersion(version).split("+", 1)[0] ?? "";
    const dash = withoutBuild.indexOf("-");
    const coreText = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
    const prereleaseText = dash === -1 ? "" : withoutBuild.slice(dash + 1);
    if (!/^\d+(\.\d+)*$/.test(coreText)) return null;
    const prerelease = prereleaseText === "" ? [] : prereleaseText.split(".");
    if (prerelease.some((id) => !/^[0-9A-Za-z-]+$/.test(id))) return null;
    return { core: coreText.split(".").map(Number), prerelease };
}

// Semver precedence: core numerically (3.10.0 < 4.0.0; digit concatenation got it backwards),
// prerelease before its release, identifiers numeric-vs-numeric numerically, numeric before
// alphanumeric, shorter prefix list first.
function compareParsed(a: ParsedVersion, b: ParsedVersion): number {
    const coreLength = Math.max(a.core.length, b.core.length);
    for (let i = 0; i < coreLength; i++) {
        const diff = (a.core[i] ?? 0) - (b.core[i] ?? 0);
        if (diff !== 0) return diff;
    }
    if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
    if (a.prerelease.length === 0) return 1; // release after its prereleases
    if (b.prerelease.length === 0) return -1;
    const preLength = Math.max(a.prerelease.length, b.prerelease.length);
    for (let i = 0; i < preLength; i++) {
        const left = a.prerelease[i];
        const right = b.prerelease[i];
        if (left === undefined) return -1;
        if (right === undefined) return 1;
        if (left === right) continue;
        const leftNumeric = /^\d+$/.test(left);
        const rightNumeric = /^\d+$/.test(right);
        if (leftNumeric && rightNumeric) return Number(left) - Number(right);
        if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
        return left < right ? -1 : 1;
    }
    return 0;
}

export function compareUpdateStatus(current: string, tag: string): UpdateStatus {
    const running = parseVersion(current);
    const latest = parseVersion(tag);
    if (!running || !latest) {
        return normalizeVersion(current) === normalizeVersion(tag) ? "latest" : "available";
    }
    const order = compareParsed(latest, running);
    if (order === 0) return "latest";
    return order < 0 ? "dev" : "available";
}
