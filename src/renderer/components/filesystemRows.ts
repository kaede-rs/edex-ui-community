// Filesystem row construction, split from filesystemState: pure
// descriptor building (action/icon/type/key/signature) plus the
// row inner-HTML builder. The state class keeps diff/placement/
// reveal; this module only reads the listing + icon registries
// it is handed (media type is stamped back onto entries, as
// openMedia reads it off cwd).
import { iconOrFallback } from "./iconFallback.js";
import type { Icon } from "./componentTypes.js";

export type FsEntry = {
    name: string;
    path?: string;
    type: string;
    category?: string;
    hidden?: boolean;
    size?: number | string | undefined;
    mtimeMs?: number | string | undefined;
};

export type FsRow = {
    key: string;
    html: string;
    className: string;
    action: string;
    // Inner HTML built lazily from these fields (shared builder
    // below, no per-row closure): only create/changed rows (or
    // mid-reveal leftovers) set innerHTML, so an identical listing
    // must not pay for 20000 closures or icon-SVG markup.
    icon: Icon;
    name: string;
    type: string;
    size: number | string | undefined;
    mtimeMs: number | string | undefined;
    blockIndex: number;
};

// Shared frame-slice budget for one render: rows/diff/reveal
// phases share the 8ms budget instead of stacking 8ms each.
// yield() resolves true when the render was superseded.
export type SliceBudget = {
    start: number;
    sinceCheck: number;
    yield: () => Promise<boolean>;
};

// Reused across listings: constructing Intl objects per entry
// (date) dominated large dirs. Default locale, matching
// toLocaleString().
const DATE_FORMAT = new Intl.DateTimeFormat();

// Name/meta are paragraphs, not headings: the row itself is
// a role=button, and h3/h4 inside it polluted the heading
// outline with every file in the listing.
export function buildRowInnerHTML(
    row: FsRow,
    iconColor: string,
    formatBytes: (bytes: number, decimals?: number) => string
): string {
    const icon = iconOrFallback(row.icon);
    return `<svg viewBox="0 0 ${icon.width} ${icon.height}" fill="${iconColor}" aria-hidden="true" focusable="false">
                                ${icon.svg}
                            </svg>
                            <p class="fs_row_name">${window._escapeHtml(row.name)}</p>
                            <p class="fs_row_meta fs_row_type">${window._escapeHtml(row.type)}</p>
                            <p class="fs_row_meta fs_row_size">${window._escapeHtml(typeof row.size === "number" ? formatBytes(row.size) : "--")}</p>
                            <p class="fs_row_meta fs_row_date">${window._escapeHtml(typeof row.mtimeMs === "number" ? DATE_FORMAT.format(row.mtimeMs) : "--")}</p>`;
}

export type FsRowContext = {
    icons: Record<string, Icon>;
    edexIcons: Record<string, Icon>;
    cwd: FsEntry[];
    iconColor: string;
};

// Row descriptors for the listing, or null when superseded
// mid-build.
export async function buildFsRows(
    blockList: FsEntry[],
    iconNames: Array<string | undefined>,
    ctx: FsRowContext,
    budget: SliceBudget
): Promise<FsRow[] | null> {
    const rows: FsRow[] = new Array(blockList.length);
    // Duplicate action:path rows (disk view: several devices on
    // one mount) need distinct keys or row reuse collapses them
    // into one element; later duplicates get an ordinal suffix.
    const seenRowKeys = new Map<string, number>();
    for (let blockIndex = 0; blockIndex < blockList.length; blockIndex++) {
        const e = blockList[blockIndex] as FsEntry;
        const hidden = e.hidden ? " hidden" : "";

        // Click action dispatched by the delegated listener
        // (_handleFsClick); Ctrl/Shift prefix lives there,
        // showDisks/up have none.
        let action: string;
        if (e.type === "showDisks") {
            action = "show-disks";
        } else if (e.type === "up") {
            action = "up";
        } else if (e.type === "dir" || e.type.endsWith("Dir")) {
            action = "cd-dir";
        } else if (e.type === "disk" || e.type === "rom" || e.type === "usb") {
            action = "cd-disk";
        } else if (e.type === "file") {
            action = "open-file";
        } else if (e.type === "system") {
            action = "none";
        } else if (e.type === "edex-theme") {
            action = "theme";
        } else if (e.type === "edex-kblayout") {
            action = "kblayout";
        } else if (e.type === "edex-settings") {
            action = "settings";
        } else if (e.type === "edex-shortcuts") {
            action = "shortcuts";
        } else {
            action = "write-path";
        }

        let icon: Icon;
        let type = "";
        switch (e.type) {
            case "showDisks":
                icon = ctx.icons.showDisks as Icon;
                type = "--";
                break;
            case "up":
                icon = ctx.icons.up as Icon;
                type = "--";
                break;
            case "symlink":
                icon = ctx.icons.symlink as Icon;
                break;
            case "disk":
                icon = ctx.icons.disk as Icon;
                break;
            case "rom":
                icon = ctx.icons.rom as Icon;
                break;
            case "usb":
                icon = ctx.icons.usb as Icon;
                break;
            case "edex-theme":
                icon = ctx.edexIcons.theme as Icon;
                type = "eDEX-UI theme";
                break;
            case "edex-kblayout":
                icon = ctx.edexIcons.kblayout as Icon;
                type = "eDEX-UI keyboard layout";
                break;
            case "edex-settings":
            case "edex-shortcuts":
                icon = ctx.edexIcons.settings as Icon;
                type = "eDEX-UI config file";
                break;
            case "system":
                icon = ctx.edexIcons.settings as Icon;
                break;
            case "edex-themesDir":
                icon = ctx.edexIcons.themesDir as Icon;
                type = "eDEX-UI themes folder";
                break;
            case "edex-kblayoutsDir":
                icon = ctx.edexIcons.kblayoutsDir as Icon;
                type = "eDEX-UI keyboards folder";
                break;
            default: {
                const iconName = iconNames[blockIndex];
                icon = ctx.icons[iconName as string] as Icon;
                if (typeof icon === "undefined") {
                    if (e.type === "file") icon = ctx.icons.file as Icon;
                    if (e.type === "dir") {
                        icon = ctx.icons.dir as Icon;
                        type = "folder";
                    }
                    if (typeof icon === "undefined") icon = ctx.icons.other as Icon;
                } else if (e.category !== "dir") {
                    type = (iconName as string).replace("icon-", "");
                } else {
                    type = "special folder";
                }
                break;
            }
        }

        // Final fallback: a registry miss at every level
        // above (matched/file/dir/other) still renders.
        icon = iconOrFallback(icon);
        if (type === "") type = e.type;

        // Handle displayable media (stamped onto cwd for
        // openMedia; re-render derives it again from the icon).
        if (type === "video" || type === "audio" || type === "image") {
            e.type = type;
            const cwdEntry = ctx.cwd[blockIndex];
            if (cwdEntry && cwdEntry.path === e.path) cwdEntry.type = type;
            action = "open-media";
        }

        const safeTypeClass = String(type).replace(/[^A-Za-z0-9_-]/g, "-");
        const className = `fs_disp_${safeTypeClass}${hidden}`;
        // Size/date stay raw here: formatting 20000 rows just
        // to diff signatures cost ~10ms per refresh; only
        // created/changed rows format, in the builder.
        const baseKey = `${action}:${e.path || e.name}`;
        const dupCount = seenRowKeys.get(baseKey) ?? 0;
        seenRowKeys.set(baseKey, dupCount + 1);
        rows[blockIndex] = {
            // Identity across renders: action + path (name for path-less showDisks/up). Signature is the
            // raw field tuple, not built HTML (which embeds the whole icon SVG).
            key: dupCount === 0 ? baseKey : `${baseKey}#${dupCount}`,
            html: `${className}\0${action}\0${e.name}\0${type}\0${e.size ?? ""}\0${e.mtimeMs ?? ""}\0${iconNames[blockIndex] || ""}\0${ctx.iconColor}`,
            className,
            action,
            icon,
            name: e.name,
            type,
            size: e.size,
            mtimeMs: e.mtimeMs,
            blockIndex,
        };
        if (++budget.sinceCheck >= 128) {
            budget.sinceCheck = 0;
            if (await budget.yield()) return null;
        }
    }

    return rows;
}
