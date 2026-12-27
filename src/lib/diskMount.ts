// systeminformation mount fields are not guaranteed absolute (unmounted = "" or bare device),
// so filter through isAbsoluteMountPath before offering a mount to the bridge/matching usage.

// Absolute mount spelling per platform: POSIX "/...", Windows
// drive ("C:\...", "C:/...") or UNC ("\\server\share", also the
// forward-slash spelling "//server/share" Windows accepts).
export function isAbsoluteMountPath(mount: unknown, platform?: string): mount is string {
    if (typeof mount !== "string" || mount.length === 0) return false;
    if (platform === "win32") return /^[A-Za-z]:[\\/]/.test(mount) || /^[\\/]{2}[^\\/]/.test(mount);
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
    // Windows accepts both separators in mount and target
    // independently (si reports "C:\" while the cwd may arrive as
    // "C:/Users", UNC as either slash form): normalize to "/"
    // before comparing, or the same volume never matches itself.
    const normalize = (value: string): string => {
        const folded = platform === "win32" || platform === "darwin" ? value.toLowerCase() : value;
        return platform === "win32" ? folded.replace(/\\/g, "/") : folded;
    };
    const target = normalize(targetPath);
    let best: T | null = null;
    let bestLength = -1;
    for (const block of blocks) {
        if (!block || typeof block.mount !== "string") continue;
        const mount = normalize(block.mount);
        const isDriveMount = platform === "win32" && /^[a-z]:$/.test(mount);
        if (!isDriveMount && !isAbsoluteMountPath(block.mount, platform)) continue;
        const boundary =
            target === mount ||
            (isDriveMount
                ? // "C:" claims "C:/..." only; drive-relative
                  // "C:foo" is a different (cwd-relative) place.
                  target.startsWith(`${mount}/`)
                : mount.endsWith("/")
                  ? target.startsWith(mount)
                  : target.startsWith(`${mount}/`));
        if (boundary && mount.length > bestLength) {
            best = block;
            bestLength = mount.length;
        }
    }
    return best;
}
