// systeminformation mount fields are not guaranteed absolute (unmounted = "" or bare device),
// so filter through isAbsoluteMountPath before offering a mount to the bridge/matching usage.

// Absolute mount spelling per platform: POSIX "/...", Windows
// drive ("C:\...", "C:/...") or UNC ("\\server\share").
export function isAbsoluteMountPath(mount: unknown, platform?: string): mount is string {
    if (typeof mount !== "string" || mount.length === 0) return false;
    if (platform === "win32") return /^[A-Za-z]:[\\/]/.test(mount) || mount.startsWith("\\\\");
    return mount.startsWith("/");
}

// fsSize block containing targetPath, longest mount wins (nested mounts beat / regardless of
// order). Match on a path boundary (/home does not claim /home2); bare "C:" matches its drive.
// Windows/macOS case-insensitive (APFS default, matching FsCapabilities); Linux sensitive.
// Non-absolute mounts never match ("" prefixes everything).
export function longestMountMatch<T extends { mount: string }>(
    targetPath: string,
    blocks: readonly T[],
    platform?: string
): T | null {
    const fold = (value: string): string =>
        platform === "win32" || platform === "darwin" ? value.toLowerCase() : value;
    const target = fold(targetPath);
    let best: T | null = null;
    for (const block of blocks) {
        if (!block || typeof block.mount !== "string") continue;
        const mount = fold(block.mount);
        const isDriveMount = platform === "win32" && /^[a-z]:$/.test(mount);
        if (!isDriveMount && !isAbsoluteMountPath(block.mount, platform)) continue;
        const boundary =
            target === mount ||
            (mount.endsWith("/") || mount.endsWith("\\") || isDriveMount
                ? target.startsWith(mount)
                : target.startsWith(`${mount}/`) || target.startsWith(`${mount}\\`));
        if (boundary && (best === null || block.mount.length > best.mount.length)) best = block;
    }
    return best;
}
