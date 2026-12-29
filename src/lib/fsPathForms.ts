// Pure path-form helpers split out of fsCapabilities: UNC
// spelling canonicalization, share-root shape, macOS mount
// candidates, and display-only listing shaping. No capability
// state — FsCapabilities and the fs bridge share these verdicts.
import { FS_ENTRY_KIND } from "../shared/rpcSchema.js";

// Display-only (ancestor) listings return names/kinds only — sizes/mtimes of unopened dirs are
// not the renderer's business. Browser renders "--", exactly as for lstat failures. No path:
// every listDir entry is a direct child, so the renderer rebuilds dirpath + name (the payload
// path duplicated the dir prefix 20000 times, ~0.9MiB of JSON on a full listing).
interface DisplayEntryInput {
    name: string;
    isDirectory?: unknown;
    isFile?: unknown;
    isSymbolicLink?: unknown;
    lstatFailed?: unknown;
}

interface DisplayEntry {
    name: string;
    kind: number;
}

export function displayOnlyEntries(entries: readonly DisplayEntryInput[]): DisplayEntry[] {
    return entries.map((entry) => ({
        name: entry.name,
        kind:
            (entry.isDirectory ? FS_ENTRY_KIND.directory : 0) |
            (entry.isFile ? FS_ENTRY_KIND.file : 0) |
            (entry.isSymbolicLink ? FS_ENTRY_KIND.symlink : 0) |
            (entry.lstatFailed ? FS_ENTRY_KIND.lstatFailed : 0),
    }));
}

// Canonical Windows UNC spelling (\\server\share\...) for every
// form that reaches a network share: plain UNC, extended/device
// UNC (\\?\UNC\..., \\.\UNC\..., \??\UNC\...), and the MUP /
// LanmanRedirector device namespace (\\?\GLOBALROOT\Device\Mup\
// server\share, \Device\Mup\...). Null for local paths (drive
// letters incl. \\?\C:\..., \\.\pipe\..., other devices). A
// server-only spelling canonicalizes to \\server (no share): it
// still names a network host, so callers must not touch it, but
// it is never a grant candidate. NOT verified on real Windows.
export function canonicalUncPath(p: string): string | null {
    const spelled = p.replace(/\//g, "\\");
    let rest: string | null = null;
    const plain = /^\\\\([^\\]+)(?:\\([\s\S]*))?$/.exec(spelled);
    if (plain && plain[1] !== "." && plain[1] !== "?" && plain[1] !== "??") {
        const tail = plain[2] ? `\\${plain[2]}` : "";
        return stripTrailingSeparator(`\\\\${plain[1]}${tail}`);
    }
    if (plain) {
        rest = plain[2] ?? "";
    } else if (/^\\\?\?\\/.test(spelled)) {
        rest = spelled.slice(4);
    } else if (/^\\Device(?:\\|$)/i.test(spelled)) {
        rest = spelled.slice(1);
    }
    if (rest === null) return null;
    const unc = /^UNC(?:\\([\s\S]*))?$/i.exec(rest);
    if (unc) return stripTrailingSeparator(unc[1] ? `\\\\${unc[1]}` : "\\\\");
    const device = /^(?:GLOBALROOT\\)?Device\\([^\\]+)(?:\\([\s\S]*))?$/i.exec(rest);
    if (device && /^(?:mup|.*redirector)$/i.test(device[1] as string)) {
        // MUP form may carry a provider segment: Mup\;LanmanRedirector\server\share.
        const tail = (device[2] ?? "").replace(/^;[^\\]+(?:\\|$)/, "");
        return stripTrailingSeparator(tail ? `\\\\${tail}` : "\\\\");
    }
    return null;
}

function stripTrailingSeparator(p: string): string {
    return p.length > 2 && p.endsWith("\\") ? p.slice(0, -1) : p;
}

// Windows UNC share root, any spelling (see canonicalUncPath): a
// mount root by form, like a drive root, so disk-view UNC mounts
// are grantable after confirmation. Subpaths and server-only
// spellings are not candidates. NOT verified on real Windows.
export function isUncShareRoot(dir: string): boolean {
    const canonical = canonicalUncPath(dir);
    return canonical !== null && /^\\\\[^\\]+\\[^\\]+$/.test(canonical);
}

// macOS mount candidates: root volume + every /Volumes directory (no /proc/mounts; blockDevices
// does not cover grantMount's known set). Injected lookups for tests; unreadable /Volumes
// yields just "/". Entries are often symlinks (boot -> "/"): resolve + dedupe so the set holds
// the real path the grant covers. APFS volumes /Volumes does not list stay ungrantable.
export function darwinMountRoots(
    listVolumes: () => string[],
    isDirectory: (volumePath: string) => boolean,
    realpath: (volumePath: string) => string = (volumePath) => volumePath
): string[] {
    let names: string[];
    try {
        names = listVolumes();
    } catch {
        return ["/"];
    }
    const volumes = names
        .filter((name) => typeof name === "string" && name.length > 0 && !name.includes("/"))
        .map((name) => `/Volumes/${name}`)
        .filter((volumePath) => {
            try {
                return isDirectory(volumePath);
            } catch {
                return false;
            }
        })
        .map((volumePath) => {
            try {
                return realpath(volumePath);
            } catch {
                return volumePath;
            }
        })
        .filter((volumePath) => volumePath.startsWith("/"));
    const unique = [...new Set(volumes)].filter((volumePath) => volumePath !== "/").sort();
    return ["/", ...unique];
}
