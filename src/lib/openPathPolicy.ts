// openPath hands the target to the OS association — for
// script/executable types that runs it. A denylist misses whole
// classes (.lnk/.url/.hta/.js/.vbs/.reg/.msc/.cpl/.scf,
// .html/.svg, .app as directory), so: allowlist opens directly,
// known-dangerous refused, everything else
// (unknown/extensionless) confirms in main showing the path. Executable-bit refused on POSIX
// even when allowlisted. Main-owned configs exempted by caller via fsCaps.isProtected.
import { sanitizeConfirmText } from "./confirmText.js";

// Types whose OS association executes code or script, plus
// script-bearing documents (.html/.svg run script in a browser)
// and installers. Refused, no confirmation bypass.
const REFUSED_EXTENSIONS = new Set([
    // Executables / installers / packages
    ".exe",
    ".bat",
    ".cmd",
    ".com",
    ".scr",
    ".pif",
    ".msi",
    // Windows Update / patch packages: opening installs them.
    ".msu",
    ".msp",
    // Shell scrap / internet location / Flatpak ref: opening
    // launches the embedded target or installs the app.
    ".shb",
    ".inetloc",
    ".flatpakref",
    ".appx",
    ".msix",
    ".msixbundle",
    ".appxbundle",
    // MSIX app-installer descriptor: opening installs the app.
    ".appinstaller",
    ".pkg",
    ".dmg",
    // Signed macOS installer archive; opening installs it.
    ".xip",
    ".deb",
    ".rpm",
    ".appimage",
    ".run",
    ".bin",
    ".jar",
    // Java Web Start descriptor: opening downloads and runs the app.
    ".jnlp",
    // Native library: opening can invoke its entry points (rundll32 association).
    ".dll",
    ".application",
    ".xbap",
    ".gadget",
    // Disk images: opening mounts them (auto-run surface inside).
    ".iso",
    ".cdr",
    ".vhd",
    ".vhdx",
    // Shortcuts / links that launch something else
    ".lnk",
    ".url",
    ".scf",
    ".desktop",
    ".terminal",
    ".webloc",
    ".appref-ms",
    ".search-ms",
    ".library-ms",
    // Config/profile payloads that apply on open
    ".mobileconfig",
    ".rdp",
    ".sct",
    ".diagcab",
    ".mpkg",
    // Script hosts and shell scripts
    ".ps1",
    ".psm1",
    ".sh",
    ".bash",
    ".zsh",
    ".command",
    ".tool",
    ".workflow",
    ".action",
    ".scpt",
    // macOS bundles that run code on open (script bundle, pref pane, QuickLook generator, screen
    // saver, service, app) are directories: the directory branch must refuse them too.
    ".scptd",
    ".prefpane",
    ".qlgenerator",
    ".saver",
    ".service",
    ".app",
    ".hta",
    ".js",
    ".mjs",
    ".cjs",
    ".jse",
    ".vbs",
    ".vbe",
    ".wsf",
    ".wsh",
    ".ws",
    ".wsc",
    // System configuration that applies on open
    ".reg",
    ".msc",
    ".cpl",
    ".inf",
    ".ins",
    ".isp",
    // Script-bearing documents
    ".html",
    ".htm",
    ".xhtml",
    ".mht",
    ".mhtml",
    ".svg",
    ".chm",
    // Tails of the classes above: AutoHotkey/AutoIt macros and the
    // remaining shell-script spellings run on open like .sh/.ps1,
    // Python zipapps execute, Flatpak/Snap bundles and browser/
    // editor extension packages install, .img mounts like .iso,
    // Citrix .ica launches a session, .settingcontent-ms applies
    // settings, .shs/.xnk launch their embedded target, .mst is an
    // MSI transform, macOS .alias launches its target, .wdgt/.air/
    // .swf are widget/installer/script payloads.
    ".ahk",
    ".au3",
    ".fish",
    ".ksh",
    ".csh",
    ".tcsh",
    ".pyz",
    ".pyzw",
    ".flatpak",
    ".snap",
    ".crx",
    ".xpi",
    ".vsix",
    ".img",
    ".ica",
    ".settingcontent-ms",
    ".shs",
    ".xnk",
    ".mst",
    ".alias",
    ".wdgt",
    ".air",
    ".swf",
]);

// Bridge writes to a refused type confirm like config files
// (fsCapabilities.requiresWriteConfirmation): overwriting an
// .exe/.lnk/.reg/.service is persistence, whatever the editor
// buffer holds. Ordinary source files confirm too: the editor
// save path only proves the file was read once, so a silent
// overwrite of a .ts/.py/.rs the user is not looking at is the
// same persistence shape (the next build/run executes it), and
// the confirm dialog already shows path, sizes, preview and hash.
// Plain documents (.txt/.md) stay prompt-free.
const SOURCE_EXTENSIONS = new Set([
    ".js",
    ".mjs",
    ".cjs",
    ".jsx",
    ".ts",
    ".tsx",
    ".mts",
    ".cts",
    ".py",
    ".pyw",
    ".rb",
    ".php",
    ".pl",
    ".pm",
    ".lua",
    ".r",
    ".jl",
    ".swift",
    ".kt",
    ".kts",
    ".scala",
    ".hs",
    ".ml",
    ".clj",
    ".cljs",
    ".ex",
    ".exs",
    ".erl",
    ".go",
    ".rs",
    ".java",
    ".c",
    ".h",
    ".cc",
    ".cpp",
    ".cxx",
    ".hpp",
    ".cs",
    ".fs",
    ".fsx",
    ".vb",
    ".dart",
    ".groovy",
    ".gradle",
    ".zig",
    ".nim",
    ".elm",
    ".sql",
    ".ipynb",
    ".html",
    ".htm",
    ".xhtml",
    ".svg",
    ".css",
    ".scss",
    ".sass",
    ".less",
    ".vue",
    ".svelte",
    ".astro",
    // Build-adjacent config: package/tool settings the next
    // build or tool run consumes (package.json already confirms
    // by name; these are its generic spellings).
    ".json",
    ".jsonc",
    ".toml",
    ".yaml",
    ".yml",
    // More script/source types whose next run executes them
    // (Nushell/Elvish/xonsh, PowerShell module manifests, Emacs
    // Lisp/Vimscript, Tcl/Awk, and current language sources).
    ".nu",
    ".elv",
    ".xsh",
    ".psd1",
    ".el",
    ".vim",
    ".tcl",
    ".awk",
    ".cr",
    ".d",
    ".gleam",
    ".odin",
    ".prisma",
    ".rego",
    ".bicep",
    ".dhall",
    ".pkl",
    ".sol",
    ".move",
]);
// Types opening stays a confirmation (unknown-type path) but
// writing confirms like the refused set: kernel drivers / EFI
// binaries / Android packages / ActiveX controls are persistence
// or install payloads, and .theme/.searchconnector-ms apply
// system configuration when the written file is later opened.
// Native libraries/kernel modules join that set: overwriting one
// is persistence, opening one stays a confirmation.
const WRITE_CONFIRM_ONLY_EXTENSIONS = new Set([
    ".sys",
    ".efi",
    ".apk",
    ".ocx",
    ".theme",
    ".searchconnector-ms",
    ".dylib",
    ".so",
    ".ko",
]);
const WRITE_CONFIRM_EXTENSIONS: ReadonlySet<string> = new Set([
    ...REFUSED_EXTENSIONS,
    ...WRITE_CONFIRM_ONLY_EXTENSIONS,
    ...SOURCE_EXTENSIONS,
]);

// Package dirs whose association does more than show a folder (sparsebundle mounts,
// photoslibrary opens Photos, xcodeproj runs project build behaviour): legitimate to open, but
// never a silent allow — confirmation minimum, file spelling too. Legacy .doc/.xls/.ppt/.rtf join:
// macro/exploit-bearing, unlike modern OOXML/ODF below.
const CONFIRM_EXTENSIONS = new Set([".sparsebundle", ".photoslibrary", ".xcodeproj", ".doc", ".xls", ".ppt", ".rtf"]);

// Document/image/media/text/archive/font types opening in a viewer/editor. Source code absent
// deliberately: its association may be an interpreter (notably Windows), so it confirms.
const ALLOWED_EXTENSIONS = new Set([
    // Documents / text / data
    ".pdf",
    ".txt",
    ".text",
    ".md",
    ".markdown",
    ".rst",
    ".log",
    ".json",
    ".jsonc",
    ".yaml",
    ".yml",
    ".toml",
    ".ini",
    ".cfg",
    ".conf",
    ".csv",
    ".tsv",
    ".docx",
    ".odt",
    ".xlsx",
    ".ods",
    ".pptx",
    ".odp",
    ".epub",
    ".mobi",
    ".azw3",
    // Images (no .svg: script-bearing)
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".bmp",
    ".ico",
    ".tif",
    ".tiff",
    ".avif",
    ".heic",
    ".heif",
    // Audio / video
    ".mp3",
    ".wav",
    ".flac",
    ".ogg",
    ".oga",
    ".m4a",
    ".aac",
    ".opus",
    ".wma",
    ".mp4",
    ".m4v",
    ".mkv",
    ".webm",
    ".mov",
    ".avi",
    ".wmv",
    ".mpg",
    ".mpeg",
    ".3gp",
    // Archives
    ".zip",
    ".tar",
    ".gz",
    ".tgz",
    ".bz2",
    ".xz",
    ".7z",
    ".rar",
    ".zst",
    ".lz4",
    // Fonts
    ".ttf",
    ".otf",
    ".ttc",
    ".woff",
    ".woff2",
]);

// Directory suffixes that are application bundles, not folders:
// opening one launches the app.
const BUNDLE_SUFFIXES = [".app", ".appx", ".appxbundle", ".msix", ".msixbundle"];

// Windows strips trailing dots/spaces before resolving the association ("evil.exe." opens as
// .exe): normalise before reading the extension. NTFS ADS hide behind a colon
// ("innocent.txt:evil.exe"): the stream's extension wins when it has one, else the main name's.
function normalizeOpenPathName(name: string): string {
    return name.replace(/[. ]+$/, "");
}

// Lowercased extension including the dot, or "".
function extensionOf(name: string): string {
    const normalized = normalizeOpenPathName(name);
    const colon = normalized.indexOf(":");
    if (colon > 0) {
        const streamExtension = extensionOf(normalized.slice(colon + 1));
        if (streamExtension) return streamExtension;
        return extensionOf(normalized.slice(0, colon));
    }
    const dot = normalized.lastIndexOf(".");
    if (dot < 0) return "";
    // A dotfile name is extension-shaped (".exe", ".bashrc"):
    // report it whole so refused types match; unknown dotfiles
    // still fall through to confirmation either way.
    return normalized.slice(dot).toLowerCase();
}

// Every ADS part's extension ("evil.exe:hidden.txt" -> [.exe, .txt]): which side Windows honours
// varies, so a refused type on either side denies — extensionOf alone would allow it as text.
function allExtensionsOf(name: string): string[] {
    return normalizeOpenPathName(name)
        .split(":")
        .map((part) => extensionOf(part));
}

// Write-side twin of the refused check: any ADS side or trailing
// dot spelling of a write-confirm type counts ("evil.txt:payload.exe",
// "evil.exe."), judged on the basename alone.
export function hasWriteConfirmExtension(name: string): boolean {
    return allExtensionsOf(name).some((ext) => WRITE_CONFIRM_EXTENSIONS.has(ext));
}

export interface OpenPathTarget {
    // Basename of the target as spelled by the caller.
    name: string;
    // Realpath basename judged alongside the spelled name: a symlink "notes.txt" -> "evil.app" must
    // not inherit the spelled verdict, and a refused spelled name stays refused. Stricter wins.
    realName?: string;
    isDirectory: boolean;
    // Main found Contents/Info.plist inside a directory (a bundle
    // whose name carries no bundle suffix).
    hasInfoPlist?: boolean;
    executableBit?: boolean;
    platform?: string;
}

export interface OpenPathVerdict {
    action: "allow" | "deny" | "confirm";
    extension: string;
    reason: string;
}

// Verdict for one spelling of the target's basename.
function verdictForName(name: string, target: OpenPathTarget): OpenPathVerdict {
    const extensions = allExtensionsOf(name);
    // A refused type on either side of an ADS colon denies, and
    // is the extension reported; otherwise the stream-wins
    // extensionOf result stands.
    const refused = extensions.find((ext) => REFUSED_EXTENSIONS.has(ext));
    const extension = refused ?? extensionOf(name);
    const confirmExtension = extensions.find((ext) => CONFIRM_EXTENSIONS.has(ext));
    if (target.isDirectory) {
        const lowerName = normalizeOpenPathName(name).toLowerCase();
        // Bundles are directories: .workflow/.scptd/.pkg/... must
        // not slip through the directory branch just because the
        // target is not a regular file.
        if (refused || BUNDLE_SUFFIXES.some((suffix) => lowerName.endsWith(suffix)) || target.hasInfoPlist) {
            return { action: "deny", extension, reason: "application bundles are not opened" };
        }
        if (confirmExtension) {
            return {
                action: "confirm",
                extension: confirmExtension,
                reason: `package directory (${sanitizeConfirmText(confirmExtension)}) opens in its application, not as a folder`,
            };
        }
        return { action: "allow", extension, reason: "directory" };
    }
    if (target.platform !== "win32" && target.executableBit) {
        return { action: "deny", extension, reason: "executable files are not opened" };
    }
    if (refused) {
        return {
            action: "deny",
            extension,
            reason: `executable or script-bearing file type (${sanitizeConfirmText(extension)})`,
        };
    }
    if (confirmExtension) {
        return {
            action: "confirm",
            extension: confirmExtension,
            reason: `package type (${sanitizeConfirmText(confirmExtension)}) opens in its application`,
        };
    }
    // Allow only when every ADS side is allowlisted (or has no
    // extension): "note.txt:stream.xyz" is not a plain text open.
    if (ALLOWED_EXTENSIONS.has(extension) && extensions.every((ext) => !ext || ALLOWED_EXTENSIONS.has(ext))) {
        return { action: "allow", extension, reason: "allowlisted document/media type" };
    }
    return {
        action: "confirm",
        extension,
        reason: extension ? `unknown file type (${sanitizeConfirmText(extension)})` : "file has no extension",
    };
}

const ACTION_RANK = { allow: 0, confirm: 1, deny: 2 } as const;

// Decide whether shell.openPath may open a target: spelled + realpath basenames both judged,
// stricter wins, so a symlink cannot launder a refused/confirm type behind an innocent name.
export function openPathVerdict(target: OpenPathTarget): OpenPathVerdict {
    const spelled = verdictForName(target.name, target);
    if (!target.realName || target.realName === target.name) return spelled;
    const real = verdictForName(target.realName, target);
    if (ACTION_RANK[real.action] <= ACTION_RANK[spelled.action]) return spelled;
    return { ...real, reason: `${real.reason} (real target: ${sanitizeConfirmText(target.realName)})` };
}
