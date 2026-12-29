// Component owns only the static skeleton; rows stay imperative:
// planRowDiff keyed reuse (identical listing touches no DOM,
// scroll/hover survive refreshes — reactive {#each} cannot
// guarantee), sequential reveal (30ms + sound per new row, cap
// 40, render token aborts superseded renders), icon SVG via
// innerHTML with escaped fields.
import { flushSync, mount, unmount } from "svelte";
import { planRowDiff } from "../../lib/fsRowDiff.js";
import { pollWhileVisible, type PollHandle } from "../../lib/pollWhileVisible.js";
import { iconOrFallback } from "./iconFallback.js";
import { formatDiskSize } from "../../lib/formatBytes.js";
import { cdShellCommand, quoteShellArg, relativeCdCommand } from "../../lib/shellQuote.js";
import { ICON_CACHE_MAX, pruneIconCache } from "../../lib/fileIcons.js";
import { isAbsoluteMountPath, longestMountMatch } from "../../lib/diskMount.js";
import { Modal } from "./modalApi.js";
import type { Icon } from "./componentTypes.js";
import { currentTerm } from "../windowGlobals.js";
import { FS_ENTRY_KIND, type Theme } from "../../shared/rpcSchema.js";
// DocReader/MediaPlayer are dynamic-imported at open time
// (modal-only surfaces; keeps pdf/media UI out of the boot bundle).

type FsEntry = {
    name: string;
    path?: string;
    type: string;
    category?: string;
    hidden?: boolean;
    size?: number | string | undefined;
    mtimeMs?: number | string | undefined;
};
type FsBlock = { mount: string; use: number; size: number; used: number };
type FsRow = {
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
type SliceBudget = {
    start: number;
    sinceCheck: number;
    yield: () => Promise<boolean>;
};

// Reused across listings: constructing Intl objects per entry
// (date) / per comparison (name sort) dominated large dirs.
// Default locale, matching toLocaleString()/localeCompare().
const NAME_COLLATOR = new Intl.Collator();
const DATE_FORMAT = new Intl.DateTimeFormat();

function buildRowInnerHTML(
    row: FsRow,
    iconColor: string,
    formatBytes: (bytes: number, decimals?: number) => string
): string {
    const icon = iconOrFallback(row.icon);
    return `<svg viewBox="0 0 ${icon.width} ${icon.height}" fill="${iconColor}" aria-hidden="true" focusable="false">
                                ${icon.svg}
                            </svg>
                            <h3>${window._escapeHtml(row.name)}</h3>
                            <h4>${window._escapeHtml(row.type)}</h4>
                            <h4>${window._escapeHtml(typeof row.size === "number" ? formatBytes(row.size) : "--")}</h4>
                            <h4>${window._escapeHtml(typeof row.mtimeMs === "number" ? DATE_FORMAT.format(row.mtimeMs) : "--")}</h4>`;
}

// Frame yield for sliced DOM work (20000-row listings): rAF so
// slices land between paints, timer fallback where rAF is absent.
const nextFrame = (): Promise<void> =>
    new Promise((resolve) => {
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => resolve());
        else setTimeout(resolve, 0);
    });

const ENTRY_ORDERING: Record<string, number> = { dir: 0, symlink: 1, file: 2, other: 3 };

// Category-then-name sort, frame-sliced past 4096 entries: a sync
// Intl.Collator sort of 20000 blocked the renderer ~25ms (measured);
// sorted 2048-runs merged pairwise on the same 8ms budget cap the
// block at one slice, order identical (stable, left run wins ties).
async function sortEntriesSliced(entries: FsEntry[]): Promise<FsEntry[]> {
    const compare = (a: FsEntry, b: FsEntry): number =>
        ENTRY_ORDERING[a.category as string]! - ENTRY_ORDERING[b.category as string]! ||
        NAME_COLLATOR.compare(a.name, b.name);
    if (entries.length <= 4096) {
        entries.sort(compare);
        return entries;
    }
    let sliceStart = performance.now();
    const maybeYield = async (): Promise<void> => {
        if (performance.now() - sliceStart < 8) return;
        await nextFrame();
        sliceStart = performance.now();
    };
    let runs: FsEntry[][] = [];
    for (let i = 0; i < entries.length; i += 2048) {
        const run = entries.slice(i, i + 2048);
        run.sort(compare);
        runs.push(run);
        await maybeYield();
    }
    while (runs.length > 1) {
        const next: FsEntry[][] = [];
        for (let i = 0; i < runs.length; i += 2) {
            const left = runs[i] as FsEntry[];
            const right = runs[i + 1];
            if (!right) {
                next.push(left);
                continue;
            }
            const out = new Array<FsEntry>(left.length + right.length);
            let x = 0;
            let y = 0;
            let k = 0;
            while (x < left.length && y < right.length) {
                out[k++] =
                    compare(left[x] as FsEntry, right[y] as FsEntry) <= 0
                        ? (left[x++] as FsEntry)
                        : (right[y++] as FsEntry);
                if (k % 512 === 0) await maybeYield();
            }
            while (x < left.length) out[k++] = left[x++] as FsEntry;
            while (y < right.length) out[k++] = right[y++] as FsEntry;
            next.push(out);
        }
        runs = next;
    }
    return runs[0] as FsEntry[];
}

// file-icons.json is 3.1MB in main; renderer never receives it whole. Fixed UI icons fetched once
// (shared promise), per listing only the icon objects matchIcons named that it does not hold.
let sharedFixedIconsPromise: Promise<Record<string, Icon>> | null = null;
const FIXED_ICON_NAMES = [
    "showDisks",
    "up",
    "symlink",
    "disk",
    "rom",
    "usb",
    "file",
    "dir",
    "other",
    "zoom-in",
    "zoom-out",
    "backwards",
    "forwards",
    "play",
    "pause",
    "volume",
    "mute",
    "fullscreen",
    "fullscreen-exit",
];

// Single audited innerHTML sink for this module: callers pass
// static markup or markup whose interpolations are escaped
// (row builder, disk-usage mount name). Everything else uses
// textContent/DOM APIs.
function setStaticHtml(el: HTMLElement, html: string): void {
    // eslint-disable-next-line no-restricted-syntax -- audited sink, see above
    el.innerHTML = html;
}

// Fixed eDEX icons (theme/kb/settings entries): built from the
// loaded theme only for the folder-badge fill, so this stays a
// pure module function instead of attach() inline state.
function buildEdexIcons(theme: Theme): Record<string, Icon> {
    return {
        theme: {
            width: 24,
            height: 24,
            svg: '<path d="M 17.9994,3.99805L 17.9994,2.99805C 17.9994,2.44604 17.5514,1.99805 16.9994,1.99805L 4.9994,1.99805C 4.4474,1.99805 3.9994,2.44604 3.9994,2.99805L 3.9994,6.99805C 3.9994,7.55005 4.4474,7.99805 4.9994,7.99805L 16.9994,7.99805C 17.5514,7.99805 17.9994,7.55005 17.9994,6.99805L 17.9994,5.99805L 18.9994,5.99805L 18.9994,9.99805L 8.9994,9.99805L 8.9994,20.998C 8.9994,21.55 9.4474,21.998 9.9994,21.998L 11.9994,21.998C 12.5514,21.998 12.9994,21.55 12.9994,20.998L 12.9994,11.998L 20.9994,11.998L 20.9994,3.99805L 17.9994,3.99805 Z"/>',
        },
        themesDir: {
            width: 24,
            height: 24,
            svg: `<path d="m9.9994 3.9981h-6c-1.105 0-1.99 0.896-1.99 2l-0.01 12c0 1.104 0.895 2 2 2h16c1.104 0 2-0.896 2-2v-9.9999c0-1.104-0.896-2-2-2h-8l-1.9996-2z" stroke-width=".2"/><path stroke-linejoin="round" d="m18.8 9.3628v-0.43111c0-0.23797-0.19314-0.43111-0.43111-0.43111h-5.173c-0.23797 0-0.43111 0.19313-0.43111 0.43111v1.7244c0 0.23797 0.19314 0.43111 0.43111 0.43111h5.1733c0.23797 0 0.43111-0.19314 0.43111-0.43111v-0.43111h0.43111v1.7244h-4.3111v4.7422c0 0.23797 0.19314 0.43111 0.43111 0.43111h0.86221c0.23797 0 0.43111-0.19314 0.43111-0.43111v-3.879h3.449v-3.4492z" stroke-width=".086221" fill="${theme.colors.light_black}"/>`,
        },
        kblayout: {
            width: 24,
            height: 24,
            svg: '<path d="M 18.9994,9.99807L 16.9994,9.99807L 16.9994,7.99807L 18.9994,7.99807M 18.9994,12.9981L 16.9994,12.9981L 16.9994,10.9981L 18.9994,10.9981M 15.9994,9.99807L 13.9994,9.99807L 13.9994,7.99807L 15.9994,7.99807M 15.9994,12.9981L 13.9994,12.9981L 13.9994,10.9981L 15.9994,10.9981M 15.9994,16.9981L 7.99941,16.9981L 7.99941,14.9981L 15.9994,14.9981M 6.99941,9.99807L 4.99941,9.99807L 4.99941,7.99807L 6.99941,7.99807M 6.99941,12.9981L 4.99941,12.9981L 4.99941,10.9981L 6.99941,10.9981M 7.99941,10.9981L 9.99941,10.9981L 9.99941,12.9981L 7.99941,12.9981M 7.99941,7.99807L 9.99941,7.99807L 9.99941,9.99807L 7.99941,9.99807M 10.9994,10.9981L 12.9994,10.9981L 12.9994,12.9981L 10.9994,12.9981M 10.9994,7.99807L 12.9994,7.99807L 12.9994,9.99807L 10.9994,9.99807M 19.9994,4.99807L 3.99941,4.99807C 2.89441,4.99807 2.0094,5.89406 2.0094,6.99807L 1.99941,16.9981C 1.99941,18.1021 2.89441,18.9981 3.99941,18.9981L 19.9994,18.9981C 21.1034,18.9981 21.9994,18.1021 21.9994,16.9981L 21.9994,6.99807C 21.9994,5.89406 21.1034,4.99807 19.9994,4.99807 Z"/>',
        },
        kblayoutsDir: {
            width: 24,
            height: 24,
            svg: `<path d="m9.9994 3.9981h-6c-1.105 0-1.99 0.896-1.99 2l-0.01 12c0 1.104 0.895 2 2 2h16c1.104 0 2-0.896 2-2v-9.9999c0-1.104-0.896-2-2-2h-8l-1.9996-2z" stroke-width=".2"/><path stroke-linejoin="round" d="m17.48 11.949h-1.14v-1.14h1.14m0 2.8499h-1.14v-1.14h1.14m-1.7099-0.56999h-1.14v-1.14h1.14m0 2.8499h-1.14v-1.14h1.14m0 3.4199h-4.56v-1.14h4.56m-5.13-2.85h-1.1399v-1.14h1.14m0 2.8499h-1.1399v-1.14h1.14m0.56998 0h1.14v1.14h-1.14m0-2.8499h1.14v1.14h-1.14m1.7099 0.56999h1.14v1.14h-1.14m0-2.8499h1.14v1.14h-1.14m5.13-2.8494h-9.1199c-0.62982 0-1.1343 0.51069-1.1343 1.14l-0.0057 5.6998c0 0.62925 0.51013 1.14 1.14 1.14h9.1196c0.62925 0 1.14-0.5107 1.14-1.14v-5.6998c0-0.62926-0.5107-1.14-1.14-1.14z" stroke-width="0.114" fill="${theme.colors.light_black}"/>`,
        },
        settings: {
            width: 24,
            height: 24,
            svg: '<path d="M 11.9994,15.498C 10.0664,15.498 8.49939,13.931 8.49939,11.998C 8.49939,10.0651 10.0664,8.49805 11.9994,8.49805C 13.9324,8.49805 15.4994,10.0651 15.4994,11.998C 15.4994,13.931 13.9324,15.498 11.9994,15.498 Z M 19.4284,12.9741C 19.4704,12.6531 19.4984,12.329 19.4984,11.998C 19.4984,11.6671 19.4704,11.343 19.4284,11.022L 21.5414,9.36804C 21.7294,9.21606 21.7844,8.94604 21.6594,8.73004L 19.6594,5.26605C 19.5354,5.05005 19.2734,4.96204 19.0474,5.04907L 16.5584,6.05206C 16.0424,5.65607 15.4774,5.32104 14.8684,5.06903L 14.4934,2.41907C 14.4554,2.18103 14.2484,1.99805 13.9994,1.99805L 9.99939,1.99805C 9.74939,1.99805 9.5434,2.18103 9.5054,2.41907L 9.1304,5.06805C 8.52039,5.32104 7.95538,5.65607 7.43939,6.05206L 4.95139,5.04907C 4.7254,4.96204 4.46338,5.05005 4.33939,5.26605L 2.33939,8.73004C 2.21439,8.94604 2.26938,9.21606 2.4574,9.36804L 4.5694,11.022C 4.5274,11.342 4.49939,11.6671 4.49939,11.998C 4.49939,12.329 4.5274,12.6541 4.5694,12.9741L 2.4574,14.6271C 2.26938,14.78 2.21439,15.05 2.33939,15.2661L 4.33939,18.73C 4.46338,18.946 4.7254,19.0341 4.95139,18.947L 7.4404,17.944C 7.95639,18.34 8.52139,18.675 9.1304,18.9271L 9.5054,21.577C 9.5434,21.8151 9.74939,21.998 9.99939,21.998L 13.9994,21.998C 14.2484,21.998 14.4554,21.8151 14.4934,21.577L 14.8684,18.9271C 15.4764,18.6741 16.0414,18.34 16.5574,17.9431L 19.0474,18.947C 19.2734,19.0341 19.5354,18.946 19.6594,18.73L 21.6594,15.2661C 21.7844,15.05 21.7294,14.78 21.5414,14.6271L 19.4284,12.9741 Z"/>',
        },
    };
}

export class FilesystemState {
    container!: HTMLElement;
    spaceBarEl!: HTMLElement;
    cwd: FsEntry[] = [];
    cwdPath: string | null = null;
    iconColor!: string;
    private _formatBytes: (bytes: number, decimals?: number) => string = formatDiskSize;
    icons: Record<string, Icon> | null = null;
    edexIcons!: Record<string, Icon>;
    filesContainer!: HTMLElement;
    spaceBar!: { text: HTMLElement; bar: HTMLProgressElement };
    fsBlock: FsBlock | null = null;
    dirpath = "";
    failed = false;
    private _noTracking = false;
    private _runNextTick = false;
    // Churn backoff: consecutive watcher refreshes stretch the
    // refresh interval (see _subscribeAndPoll); reset on a
    // quiet gap or a directory change.
    private _refreshStreak = 0;
    private _lastRefreshAt = 0;
    private _refreshIntervalMs = 1000;
    private _reading = false;
    private _pendingReadDir: string | null = null;
    private _diskUsageToken = 0;
    private _isDiskView = false;
    private _renderedList: FsEntry[] = [];
    private _rowEls = new Map<string, HTMLElement>();
    private _rowSigs = new Map<string, string>();
    private _renderToken = 0;
    private _readToken = 0;
    // Rows placed with animationWait not yet revealed (a superseded
    // render can leave some): JS-side so the identical-listing early
    // return needs no querySelector scan to know reveal is pending.
    private _pendingReveal = false;
    // Roving tabindex: exactly one row is Tab-reachable
    // (tabindex 0), arrows move it; 20000 rows stay one stop.
    private _rovingIndex = 0;
    private _detachedRetryTimer: ReturnType<typeof setTimeout> | null = null;
    private _iconNamesCache: { names: string[] | null; iconNames: Array<string | undefined> | null } = {
        names: null,
        iconNames: null,
    };
    private _timer!: PollHandle;
    private _deferred = false;
    private _started = false;
    private _destroyed = false;
    private _listenersBound = false;
    private _unsubscribeFsChanged: (() => void) | null = null;
    // Per-path openFile claim: held from the click until the
    // editor/viewer modal closes, so a double-click (or re-click
    // while open) cannot stack a second editor for the same file
    // whose save would clobber the first. Value is the opening
    // promise joiners await; presence in the map is the lock.
    private _openFileClaims = new Map<string, Promise<void>>();

    // refs: Filesystem.svelte elements. deferred=true mounts the skeleton early (buildShell) but
    // postpones watcher/1s tick/followTab/initial listing until start().
    attach(
        refs: {
            container: HTMLElement;
            filesContainer: HTMLElement;
            spaceBarEl: HTMLElement;
            spaceBarText: HTMLElement;
            spaceBarProgress: HTMLProgressElement;
        },
        deferred = false
    ): void {
        this._unbindListeners();
        // Re-attach must not stack a second fs-changed
        // subscription / poll timer / detached retry on the old.
        if (this._unsubscribeFsChanged) this._unsubscribeFsChanged();
        this._unsubscribeFsChanged = null;
        this._timer?.clear();
        if (this._detachedRetryTimer) clearTimeout(this._detachedRetryTimer);
        this._detachedRetryTimer = null;
        this._destroyed = false;
        this.container = refs.container;
        this.filesContainer = refs.filesContainer;
        this.spaceBarEl = refs.spaceBarEl;
        this.spaceBar = { text: refs.spaceBarText, bar: refs.spaceBarProgress };
        this._deferred = deferred;
        this._started = !deferred;
        this._unsubscribeFsChanged = null;
        this.cwd = [];
        this.cwdPath = null;
        this.iconColor = `rgb(${window.theme.r}, ${window.theme.g}, ${window.theme.b})`;
        // File icons (file-icons.json) and the icon matcher live in main
        // now (edex.assets); loaded lazily and cached — render() is
        // async, so the first render awaits them deterministically.
        this.icons = null;
        this.edexIcons = buildEdexIcons(window.theme);

        this.fsBlock = {} as FsBlock;
        this.dirpath = "";
        this.failed = false;
        this._noTracking = false;
        this._runNextTick = false;
        this._reading = false;
        this._pendingReadDir = null;
        // Tokens only ever increase, including across re-attach:
        // resetting to 0 let a pre-reattach render/read/disk-usage
        // completion collide with the first post-reattach token
        // and paint over the new listing. Bumping invalidates
        // everything still in flight from before the re-attach.
        this._diskUsageToken++;
        this._renderToken++;
        this._readToken++;
        this._isDiskView = false;
        this._syncSpaceBarA11y();
        // The list render() last displayed (this.cwd, or the
        // devices array in disk view) — the delegated click listener
        // below reads path/name from it by index.
        this._renderedList = [];
        // Row element reuse: key -> element / signature
        // of the last render, diffed via planRowDiff.
        this._rowEls = new Map();
        this._rowSigs = new Map();
        this._pendingReveal = false;
        this._rovingIndex = 0;
        this._detachedRetryTimer = null;
        this._iconNamesCache = { names: null, iconNames: null };

        // One delegated click listener (no onclick strings; no eval after the bridge flip): blocks carry
        // data-fs-index + data-fs-action from render(). Space bar re-renders the list in disk view.
        this._bindListeners();
        // Skip/nointro: the first listing can beat main's 1500ms
        // warm-up (fileIconsLoader) and pay matcher require +
        // icons parse (~35ms) on the listing path. Fire both
        // loads now, unawaited, so they overlap initUI's remaining
        // keyboard/terminal work instead of delaying startup;
        // render() awaits the same cached loads. An empty
        // matchIcons still loads the matcher in main. Failure is
        // swallowed here; render() retries.
        // (Skip after attach needs no path: the intro already
        // outlasted the warm-up by then.)
        if (
            (window.edexState && window.edexState.skipAnimation) ||
            window.settings.nointro ||
            window.settings.nointroOverride
        ) {
            this._ensureIcons().catch(() => {});
            window.edex.assets.matchIcons([]).catch(() => {});
        }
        if (!this._deferred) this._subscribeAndPoll();
        if (!this._deferred) this.followTab();
        // Start indexing beginning CWD (#365), except hot-reloading, which this can mess up (#392).
        if (
            !this._deferred &&
            ((window.performance.getEntriesByType("navigation")[0] || {}) as { type?: string }).type !== "reload"
        ) {
            this.readFS((currentTerm()?.cwd || window.settings.cwd) as string);
        }
    }

    private async _ensureIcons(): Promise<void> {
        if (!this.icons) {
            if (!sharedFixedIconsPromise) {
                sharedFixedIconsPromise = window.edex.assets.getIcons(FIXED_ICON_NAMES).catch((err: unknown) => {
                    sharedFixedIconsPromise = null;
                    throw err;
                });
            }
            // Copy: per-listing icons merge into this.icons,
            // and instances must not share that mutation.
            this.icons = { ...(await sharedFixedIconsPromise) };
        }
    }

    // Undo the failed-state chrome below (space bar, title,
    // container display) on recovery. Title-dir text itself
    // is repainted by render()/readFS right after.
    private _clearFailedState(): void {
        if (this.failed) this.filesContainer.replaceChildren();
        this.failed = false;
        // Recovered: the detached-mode retry scheduled at
        // failure time must not fire a stray readFS later.
        if (this._detachedRetryTimer) clearTimeout(this._detachedRetryTimer);
        this._detachedRetryTimer = null;
        this.spaceBarEl.style.display = "";
        this.filesContainer.style.display = "";
        const title = document.querySelector("section#filesystem > h3.title > p:first-of-type");
        if (title) {
            title.textContent = this._noTracking
                ? "FILESYSTEM - TRACKING FAILED, RUNNING DETACHED FROM TTY"
                : "FILESYSTEM";
        }
    }

    private _onFilesClick = (e: Event): void => {
        const block = (e.target as HTMLElement).closest("[data-fs-index]") as HTMLElement | null;
        if (!block) return;
        // Tab returns to the last clicked row, not the first.
        this._setRovingIndex(Number(block.dataset.fsIndex));
        this._handleFsClick(Number(block.dataset.fsIndex), block.dataset.fsAction);
    };

    private _isRowHidden(entry: FsEntry): boolean {
        return entry.hidden === true && window.settings.hideDotfiles === true;
    }

    // Nearest visible row index to the current roving index
    // (clamped into the list), for render placement/toggles.
    private _clampRovingIndex(list: FsEntry[]): number {
        if (list.length === 0) return 0;
        const index = Math.min(Math.max(this._rovingIndex, 0), list.length - 1);
        if (!this._isRowHidden(list[index] as FsEntry)) return index;
        for (let i = index + 1; i < list.length; i++) {
            if (!this._isRowHidden(list[i] as FsEntry)) return i;
        }
        for (let i = index - 1; i >= 0; i--) {
            if (!this._isRowHidden(list[i] as FsEntry)) return i;
        }
        return index;
    }

    private _setRovingIndex(index: number, focus = false): void {
        const previous = this.filesContainer.children[this._rovingIndex] as HTMLElement | undefined;
        if (previous && previous.dataset.fsIndex === String(this._rovingIndex) && index !== this._rovingIndex) {
            previous.tabIndex = -1;
        }
        this._rovingIndex = index;
        const el = this.filesContainer.children[index] as HTMLElement | undefined;
        if (el && el.dataset.fsIndex === String(index)) {
            el.tabIndex = 0;
            if (focus) el.focus();
        }
    }

    // Enter/Space activate through the same dispatch as click
    // (Ctrl/Shift on-screen-keyboard prefixes included);
    // arrows/Home/End move the roving tabindex, skipping
    // dotfile rows hidden by the hideDotfiles class.
    private _onFilesKeydown = (e: KeyboardEvent): void => {
        const block = (e.target as HTMLElement).closest("[data-fs-index]") as HTMLElement | null;
        if (!block) return;
        const index = Number(block.dataset.fsIndex);
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            this._setRovingIndex(index);
            void this._handleFsClick(index, block.dataset.fsAction);
            return;
        }
        const list = this._renderedList;
        if (list.length === 0) return;
        // Visual rows, not list order: Left/Right step one cell,
        // Up/Down one grid row, PageUp/PageDown one visible page.
        // List view is one column, so Up/Down step one there too.
        const columns = this._gridColumns();
        const pageSize = columns * this._gridVisibleRows(block);
        const step =
            e.key === "ArrowRight"
                ? 1
                : e.key === "ArrowLeft"
                  ? -1
                  : e.key === "ArrowDown"
                    ? columns
                    : e.key === "ArrowUp"
                      ? -columns
                      : e.key === "PageDown"
                        ? pageSize
                        : e.key === "PageUp"
                          ? -pageSize
                          : 0;
        if (step === 0 && e.key !== "Home" && e.key !== "End") return;
        e.preventDefault();
        let next = e.key === "Home" ? 0 : e.key === "End" ? list.length - 1 : index + step;
        // Down/PageDown from a partial last row lands on the
        // last entry instead of falling off the list.
        if (step > 0 && next >= list.length) next = list.length - 1;
        if (step < 0 && next < 0) next = 0;
        const direction = e.key === "End" || step < 0 ? -1 : 1;
        while (next >= 0 && next < list.length && this._isRowHidden(list[next] as FsEntry)) {
            next += direction;
        }
        if (next < 0 || next >= list.length || next === index) return;
        this._setRovingIndex(next, true);
    };

    // Cells in the first visual row (grid and disk-flex alike);
    // 1 in list view or before layout exists.
    private _gridColumns(): number {
        if (this.container.classList.contains("list-view") && !this._isDiskView) return 1;
        const children = this.filesContainer.children;
        let firstTop: number | null = null;
        let columns = 0;
        for (const child of children) {
            const el = child as HTMLElement;
            if (!(el.offsetWidth > 0)) continue;
            if (firstTop === null) firstTop = el.offsetTop;
            else if (el.offsetTop !== firstTop) break;
            columns++;
        }
        return Math.max(1, columns);
    }

    private _gridVisibleRows(block: HTMLElement): number {
        const rowHeight = block.offsetHeight;
        const viewHeight = this.filesContainer.clientHeight;
        if (!(rowHeight > 0) || !(viewHeight > 0)) return 1;
        return Math.max(1, Math.floor(viewHeight / rowHeight));
    }

    private _onSpaceBarClick = (): void => {
        if (this._isDiskView) this.render(this.cwd).catch((err: unknown) => console.warn(err));
    };

    private _onSpaceBarKeydown = (e: KeyboardEvent): void => {
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            this._onSpaceBarClick();
        }
    };

    // The space bar is a button only in disk view (EXIT
    // DISPLAY); in normal view it is a usage readout and
    // must not be a Tab stop or announce as a button.
    private _syncSpaceBarA11y(): void {
        if (this._isDiskView) {
            this.spaceBarEl.setAttribute("role", "button");
            this.spaceBarEl.tabIndex = 0;
            this.spaceBarEl.setAttribute("aria-label", "Exit disk view");
        } else {
            this.spaceBarEl.removeAttribute("role");
            this.spaceBarEl.removeAttribute("tabindex");
            this.spaceBarEl.removeAttribute("aria-label");
        }
    }

    private _bindListeners(): void {
        if (this._listenersBound) return;
        this._listenersBound = true;
        this.filesContainer.addEventListener("click", this._onFilesClick);
        this.filesContainer.addEventListener("keydown", this._onFilesKeydown);
        this.spaceBarEl.addEventListener("click", this._onSpaceBarClick);
        this.spaceBarEl.addEventListener("keydown", this._onSpaceBarKeydown);
    }
    private _unbindListeners(): void {
        if (!this._listenersBound) return;
        this._listenersBound = false;
        this.filesContainer.removeEventListener("click", this._onFilesClick);
        this.filesContainer.removeEventListener("keydown", this._onFilesKeydown);
        this.spaceBarEl.removeEventListener("click", this._onSpaceBarClick);
        this.spaceBarEl.removeEventListener("keydown", this._onSpaceBarKeydown);
    }

    // Watcher lives in main (edex.fs.watchDir); changes set the 1s refresh flag. Deferred until
    // start() when mounted early, so no listing/sound happens during intro.
    private _subscribeAndPoll(): void {
        if (this._unsubscribeFsChanged) this._unsubscribeFsChanged();
        this._timer?.clear();
        this._unsubscribeFsChanged = window.edex.fs.onFsChanged((eventType: string) => {
            if (eventType !== "change") {
                // #758 - Don't refresh file view if only file contents have changed.
                this._runNextTick = true;
            }
        });

        this._timer = pollWhileVisible(() => {
            if (document.hidden) return;
            if (this._runNextTick !== true) return;
            const now = Date.now();
            // Adaptive backoff under churn (a build/log dir
            // rewriting every second): the first refreshes run
            // at the normal 1s cadence, a sustained streak
            // doubles the interval up to an 8s cap, and a quiet
            // gap resets it. The change flag stays set while
            // waiting, so the deferred refresh still lands.
            if (now - this._lastRefreshAt < this._refreshIntervalMs) return;
            this._runNextTick = false;
            const streak =
                this._lastRefreshAt !== 0 && now - this._lastRefreshAt <= this._refreshIntervalMs + 500
                    ? this._refreshStreak + 1
                    : 0;
            this._refreshStreak = streak;
            this._refreshIntervalMs = Math.min(1000 * 2 ** Math.max(0, streak - 2), 8000);
            this._lastRefreshAt = now;
            this.readFS(this.dirpath);
        }, 1000);
    }

    setFailedState(): void {
        this.failed = true;
        // Invalidate in-flight renders/reads: a pre-failure render must not paint over the error, and a
        // stale readDevices/readFS completion must not clear the failure it predates.
        this._renderToken++;
        this._readToken++;
        // Keep the skeleton (title/files/space-bar + refs) intact: replacing container.innerHTML
        // destroyed it, so no later readFS could recover. Only title-dir + file list show the failure.
        const titleDir = document.getElementById("fs_disp_title_dir");
        if (titleDir) titleDir.innerText = "EXECUTION FAILED";
        const title = document.querySelector("section#filesystem > h3.title > p:first-of-type");
        if (title) title.textContent = "FILESYSTEM";
        this._rowEls.clear();
        this._rowSigs.clear();
        this._renderedList = [];
        this._pendingReveal = false;
        this._rovingIndex = 0;
        this.filesContainer.setAttribute("class", "");
        // Full-width error block (h2 padding-top:12vh), no space bar. In the grid container it would
        // clip into one 8.5vh cell, so container goes block and the h2 un-clips inline (CSS
        // untouched), shifted back by the container's top:1.5vh/left:0.35vw to the centred spot
        // (width:auto = 43vw section width); cursor/row blink cancelled inline too. Recovery drops the
        // h2 and _clearFailedState undoes the rest.
        this.filesContainer.style.display = "block";
        this.spaceBarEl.style.display = "none";
        const emptyEl = document.getElementById("fs_disp_empty");
        if (emptyEl) emptyEl.hidden = true;
        this._isDiskView = false;
        this._syncSpaceBarA11y();
        setStaticHtml(
            this.filesContainer,
            `<h2 id="fs_disp_error" role="alert" style="display:block;width:auto;height:auto;overflow:visible;` +
                `position:relative;top:-1.5vh;left:-0.35vw;cursor:default;animation-name:none;">` +
                `CANNOT ACCESS CURRENT WORKING DIRECTORY</h2>`
        );
    }

    // True when the cwd subscription was installed.
    followTab(): boolean {
        if (this._destroyed) return false;
        // Don't follow tabs when running in detached mode, see #432
        if (this._noTracking) return false;

        const num = window.currentTerm;
        const term = window.term?.[num];
        if (!term) return false;

        term.oncwdchange = (cwd: string | null) => {
            if (this._noTracking) return;

            if (!this._destroyed && cwd && cwd !== this.cwdPath && window.currentTerm === num) {
                this.cwdPath = cwd;
                if (cwd.startsWith("FALLBACK |-- ")) {
                    this.readFS(cwd.slice(13));
                    this._noTracking = true;
                    window.edex.fs.unwatch();
                } else {
                    this.readFS(cwd);
                    this.watchFS(cwd);
                }
            }
        };
        return true;
    }

    // Main replaces any previous watcher when watching a new dir.
    watchFS(dir: string): void {
        window.edex.fs.watchDir(dir);
    }

    // Click dispatch: render sets data-fs-action; Ctrl/Shift
    // prefix behaviour lives here, showDisks/up have none.
    private async _handleFsClick(blockIndex: number, action: string | undefined): Promise<void> {
        const entry = this._renderedList[blockIndex];
        if (!entry) return;
        try {
            await this._dispatchFsClick(entry, action, blockIndex);
        } catch (err) {
            // e.g. shellQuote refusing a control-char filename:
            // no-op instead of typing keystrokes.
            console.warn(err);
        }
    }

    private async _dispatchFsClick(entry: FsEntry, action: string | undefined, _blockIndex: number): Promise<void> {
        // Quote for the shell main actually spawned (fallback/
        // symlink/wrapper resolved), not raw settings.shell:
        // the two differ exactly when quoting rules would too.
        const quoteShell = window.edexAppInfo.resolvedShell ?? window.settings.shell;
        if (action === "show-disks") {
            this.readDevices().catch((err: unknown) => console.warn(err));
            return;
        }
        if (action === "up") {
            if (this._noTracking) {
                this.readFS(await window.edex.fs.getParentDir(this.dirpath));
            } else {
                currentTerm()?.writelr("cd ..");
            }
            return;
        }
        if (window.keyboard.container.dataset.isCtrlOn === "true") {
            await window.edex.shell.openPath(entry.path as string);
            await window.edex.window.minimize();
            return;
        }
        if (window.keyboard.container.dataset.isShiftOn === "true") {
            currentTerm()?.write(quoteShellArg(entry.path as string, window.edexAppInfo.platform, quoteShell));
            return;
        }
        switch (action) {
            case "cd-dir":
                if (this._noTracking) {
                    this.readFS(entry.path as string);
                } else {
                    currentTerm()?.writelr(relativeCdCommand(entry.name, window.edexAppInfo.platform, quoteShell));
                }
                break;
            case "cd-disk":
                if (this._noTracking) {
                    // Detached mode has no terminal cwd grant: picking the mount asks main to confirm the grant;
                    // on cancel stay in disk view.
                    try {
                        await window.edex.fs.grantMount(entry.path as string);
                    } catch {
                        // Grant refused/cancelled in main: stay in
                        // disk view instead of reading an
                        // ungranted mount.
                        return;
                    }
                    this.readFS(entry.path as string);
                } else {
                    // quoteShell is the resolved shell main
                    // spawned, so cdShellCommand can branch on
                    // cmd vs PowerShell for drive roots.
                    currentTerm()?.writelr(
                        cdShellCommand(entry.path as string, window.edexAppInfo.platform, quoteShell)
                    );
                }
                break;
            case "write-path":
                currentTerm()?.write(quoteShellArg(entry.path as string, window.edexAppInfo.platform, quoteShell));
                break;
            case "open-file":
                // Entry, not index: a re-list between click and
                // open replaced this.cwd, and re-indexing it
                // opened (and could save) the wrong file.
                this.openFile(entry).catch((err: unknown) => console.warn(err));
                break;
            case "open-media":
                this.openMedia(entry).catch((err: unknown) => console.warn(err));
                break;
            case "theme":
                Promise.resolve(window.themeChanger(entry.name.slice(0, -5))).catch((err: unknown) =>
                    console.warn(err)
                );
                break;
            case "kblayout":
                Promise.resolve(window.remakeKeyboard(entry.name.slice(0, -5))).catch((err: unknown) =>
                    console.warn(err)
                );
                break;
            case "settings":
                Promise.resolve(window.openSettings()).catch((err: unknown) => console.warn(err));
                break;
            case "shortcuts":
                window.openShortcutsHelp();
                break;
            default:
                // "none" (system entries): no action.
                break;
        }
    }

    toggleHideDotfiles(): void {
        if (window.settings.hideDotfiles) {
            this.container.classList.remove("hideDotfiles");
            window.settings.hideDotfiles = false;
        } else {
            this.container.classList.add("hideDotfiles");
            window.settings.hideDotfiles = true;
        }
        // The roving row may just have become display:none;
        // move the Tab stop to a visible row (keeping focus
        // inside the list if it was there).
        const hadFocus = this.filesContainer.contains(document.activeElement);
        this._setRovingIndex(this._clampRovingIndex(this._renderedList), hadFocus);
    }

    toggleFsListView(): void {
        if (window.settings.fsListView) {
            this.container.classList.remove("list-view");
            window.settings.fsListView = false;
        } else {
            this.container.classList.add("list-view");
            window.settings.fsListView = true;
        }
    }

    // True when the listing was applied (render fired); false
    // when destroyed, queued behind an in-flight read,
    // superseded, or the listing failed.
    async readFS(dir: string): Promise<boolean> {
        // A different directory is user navigation, not churn:
        // its watcher refreshes start at the normal cadence.
        if (dir !== this.dirpath) {
            this._refreshStreak = 0;
            this._refreshIntervalMs = 1000;
            this._lastRefreshAt = 0;
        }
        if (this._destroyed) return false;
        // No failed guard: a retry (cwd change, detached timer, disk pick) is how the panel recovers.
        // A call during an in-flight read is not dropped: remember the latest dir and re-run for it
        // when the current read finishes, so fast cd cd cannot leave the panel on the older dir.
        if (this._reading) {
            this._pendingReadDir = dir;
            return false;
        }
        this._reading = true;
        // Latest read wins: a readDevices (or failure) that
        // starts after this read supersedes its completion.
        const readToken = ++this._readToken;
        try {
            // While failed, keep the error chrome until this
            // retry actually succeeds or fails again.
            if (!this.failed) {
                (document.getElementById("fs_disp_title_dir") as HTMLElement).innerText = this.dirpath;
                if (this._noTracking) {
                    (
                        document.querySelector("section#filesystem > h3.title > p:first-of-type") as HTMLElement
                    ).innerText = "FILESYSTEM - TRACKING FAILED, RUNNING DETACHED FROM TTY";
                }
            }
            this.filesContainer.setAttribute("class", "");

            if (window.edexAppInfo.platform === "win32" && dir.endsWith(":")) dir = dir + "\\";
            const tcwd = dir;
            // One round-trip: main lists the dir with lstat facts per
            // entry (replaces readdir + per-file lstat).
            let content;
            try {
                content = await window.edex.fs.listDir(tcwd);
            } catch (err) {
                console.warn(err);
                // Superseded while listing: the newer read (or
                // its failure state) owns the panel now.
                if (readToken !== this._readToken) return false;
                this.setFailedState();
                if (this._noTracking === true && this.dirpath) {
                    // #262: retry once the detached cwd may be
                    // back; readFS runs while failed.
                    // Tracked so recovery cancels it (above).
                    if (this._detachedRetryTimer) clearTimeout(this._detachedRetryTimer);
                    this._detachedRetryTimer = setTimeout(() => {
                        this._detachedRetryTimer = null;
                        this.readFS(this.dirpath);
                    }, 1000);
                }
                return false;
            }
            if (readToken !== this._readToken) return false;
            // Successful listing clears a previous failure (skeleton kept intact, render repaints). Drop the
            // error node first: render only reconciles rows and would leave it behind.
            this._clearFailedState();

            this.reCalculateDiskUsage(tcwd);

            // Local until sorted: the sliced sort yields, and a
            // superseding read/failure must not find a half-built
            // cwd (or be overwritten by this stale listing).
            const entries: FsEntry[] = [];

            if (content) {
                // listDir entries are direct children and carry no
                // path on the wire; rebuild dirpath + name (disk
                // view entries are built locally with mount paths
                // and never pass through here).
                const sep = window.edexAppInfo.platform === "win32" ? "\\" : "/";
                const dirPrefix = tcwd.endsWith(sep) ? tcwd : tcwd + sep;
                for (const entry of content) {
                    const file = entry.name;
                    const e: FsEntry = {
                        name: file,
                        path: entry.path ?? dirPrefix + file,
                        type: "other",
                        category: "other",
                        hidden: false,
                    };

                    const kind = entry.kind ?? 0;
                    if (kind & FS_ENTRY_KIND.lstatFailed) {
                        // lstat failed (EPERM/EBUSY, ...): hidden
                        // system entry.
                        e.type = "system";
                        e.hidden = true;
                    } else {
                        e.mtimeMs = entry.mtimeMs;

                        if (kind & FS_ENTRY_KIND.directory) {
                            e.category = "dir";
                            e.type = "dir";
                        }
                        if (e.category === "dir" && tcwd === window.edexPaths.userData && file === "themes")
                            e.type = "edex-themesDir";
                        if (e.category === "dir" && tcwd === window.edexPaths.userData && file === "keyboards")
                            e.type = "edex-kblayoutsDir";

                        if (kind & FS_ENTRY_KIND.symlink) {
                            e.category = "symlink";
                            e.type = "symlink";
                        }

                        if (kind & FS_ENTRY_KIND.file) {
                            e.category = "file";
                            e.type = "file";
                            e.size = entry.size;
                        }
                    }

                    if (e.category === "file" && tcwd === window.edexPaths.themesDir && file.endsWith(".json"))
                        e.type = "edex-theme";
                    if (e.category === "file" && tcwd === window.edexPaths.keyboardsDir && file.endsWith(".json"))
                        e.type = "edex-kblayout";
                    if (e.category === "file" && tcwd === window.edexPaths.userData && file === "settings.json")
                        e.type = "edex-settings";
                    if (e.category === "file" && tcwd === window.edexPaths.userData && file === "shortcuts.json")
                        e.type = "edex-shortcuts";

                    if (file.startsWith(".")) e.hidden = true;

                    entries.push(e);
                }
            }

            const sorted = await sortEntriesSliced(entries);
            if (readToken !== this._readToken) return false;
            this.cwd = sorted;

            this.cwd.splice(0, 0, {
                name: "Show disks",
                type: "showDisks",
            });

            if (tcwd !== "/" && /^[A-Z]:\\$/i.test(tcwd) === false) {
                this.cwd.splice(1, 0, {
                    name: "Go up",
                    type: "up",
                });
            }

            this.dirpath = tcwd;
            // Fire-and-forget (reveal animation must not hold
            // _reading); a render failure is logged, not an
            // unhandled rejection.
            this.render(this.cwd).catch((err: unknown) => console.warn(err));
            return true;
        } finally {
            this._reading = false;
            const pendingDir = this._pendingReadDir;
            this._pendingReadDir = null;
            if (pendingDir !== null && !this._destroyed) void this.readFS(pendingDir);
        }
    }

    // True when the disk view was rendered; false when
    // destroyed or superseded by a newer read/failure.
    async readDevices(): Promise<boolean> {
        if (this._destroyed) return false;
        // Disk view is a recovery path out of failed state, so no failed guard. Serialized latest-wins
        // with readFS/setFailedState via _readToken: a probe predating a newer read/failure must not
        // clear/overwrite it; overlapping probes resolve in favour of the last started.
        const readToken = ++this._readToken;
        // Disk view is the latest intent: a read queued behind
        // an in-flight readFS must not repaint over it.
        this._pendingReadDir = null;
        const devices: FsEntry[] = [];
        try {
            const blocks = await window.si.blockDevices();
            const candidates: Array<{ block: (typeof blocks)[number]; mount: string }> = [];
            for (const block of blocks) {
                // si reports Windows drive mounts as "C:" (no backslash); normalize to drive root before the
                // absolute check, or every Windows disk is filtered out.
                const mount =
                    window.edexAppInfo.platform === "win32" && /^[A-Za-z]:$/.test(block.mount)
                        ? `${block.mount}\\`
                        : block.mount;
                // Unmounted devices report ""/relative mounts;
                // offering one would send a non-absolute path
                // to the bridge (and cd to nonsense).
                if (!isAbsoluteMountPath(mount, window.edexAppInfo.platform)) continue;
                candidates.push({ block, mount });
            }
            // exists() probes in parallel (serial stacked up on many-disk machines). allSettled + stop at
            // first rejection keeps the serial outcome exactly: earlier devices render, failure logged,
            // later devices skipped.
            const probes = await Promise.allSettled(candidates.map(({ mount }) => window.edex.fs.exists(mount)));
            for (let i = 0; i < candidates.length; i++) {
                const probe = probes[i] as PromiseSettledResult<boolean>;
                if (probe.status === "rejected") throw probe.reason;
                if (!probe.value) continue;
                const { block, mount } = candidates[i] as (typeof candidates)[number];
                let type = block.type === "rom" ? "rom" : "disk";
                if (block.removable && block.type !== "rom") {
                    type = "usb";
                }
                devices.push({
                    name: block.label !== "" ? `${block.label} (${block.name})` : `${mount} (${block.name})`,
                    type,
                    path: mount,
                });
            }
        } catch (err) {
            // Disk view is the recovery path: a failed probe renders what was collected (possibly empty)
            // instead of an unhandled rejection leaving the failed state on screen.
            console.warn(err);
        }

        if (readToken !== this._readToken) return false;
        this._clearFailedState();
        this.render(devices, true).catch((err: unknown) => console.warn(err));
        return true;
    }

    // True when the listing is on screen (identical, placed,
    // or revealed); false when failed/destroyed or superseded
    // by a newer render mid-flight.
    async render(blockList: FsEntry[], isDiskView?: boolean): Promise<boolean> {
        // No clone: display type/category stay in locals below, so
        // fsDisp.cwd entries are not altered (media type aside,
        // which openMedia reads back off cwd).

        if (this.failed === true || this._destroyed) return false;

        // Overlapping renders (watcher + cd) must not interleave
        // their DOM reconciliation/animation.
        const token = ++this._renderToken;
        if (this._adoptIdenticalListing(blockList, isDiskView)) return true;
        const iconNames = await this._ensureListingIcons(blockList, token);
        if (!iconNames) return false;
        // Painting a listing means not failed: undo failed-state chrome (hidden space bar, block
        // container) fully even if recovery only cleared the flag.
        this.spaceBarEl.style.display = "";
        this.filesContainer.style.display = "";
        this._isDiskView = !!isDiskView;
        this._syncSpaceBarA11y();
        this._syncEmptyPlaceholder(blockList);
        // _renderedList updates only once placement completes
        // (below): assigning here let an identical re-render of a
        // superseded, never-painted listing early-return over the
        // older DOM still on screen.

        if (isDiskView) {
            (document.getElementById("fs_disp_title_dir") as HTMLElement).innerText = "Showing available block devices";
            this.filesContainer.setAttribute("class", "disks");
        } else {
            (document.getElementById("fs_disp_title_dir") as HTMLElement).innerText = this.dirpath;
            this.filesContainer.setAttribute("class", "");
        }
        (document.querySelector("section#filesystem > h3.title > p:first-of-type") as HTMLElement).innerText = this
            ._noTracking
            ? "FILESYSTEM - TRACKING FAILED, RUNNING DETACHED FROM TTY"
            : "FILESYSTEM";

        // Frame-sliced work (rows + DOM): creating/placing 20000
        // rows sync froze the renderer for the whole listing.
        // Order, diff and reveal cap unchanged; a superseded
        // render (token moved) aborts mid-slice with _rowSigs
        // untouched, so the next render re-plans against the last
        // completed signatures and prunes the partial rows.
        const budget = this._sliceBudget(token);
        const rows = await this._buildRows(blockList, iconNames, budget);
        if (!rows) return false;
        this._rovingIndex = this._clampRovingIndex(blockList);
        const toReveal = await this._applyRowDiff(blockList, rows, token, budget);
        if (!toReveal) return false;
        return this._revealRows(toReveal, token, budget);
    }

    // Empty directory / no disks: say so instead of a blank grid
    // (Show disks / Go up rows alone read as a failed listing).
    private _syncEmptyPlaceholder(blockList: FsEntry[] | null): void {
        const emptyEl = document.getElementById("fs_disp_empty");
        if (!emptyEl) return;
        const hasVisibleEntry =
            blockList !== null &&
            blockList.some((entry) => entry.type !== "showDisks" && entry.type !== "up" && !this._isRowHidden(entry));
        emptyEl.hidden = hasVisibleEntry;
        if (!hasVisibleEntry) {
            emptyEl.textContent = this._isDiskView ? "No disks found" : "Empty directory";
        }
    }

    private _sliceBudget(token: number): SliceBudget {
        const budget: SliceBudget = {
            start: performance.now(),
            sinceCheck: 0,
            yield: async (): Promise<boolean> => {
                // Token first: awaiting this (even unresolved-frame)
                // yields a microtask, so a newer render can supersede
                // and finish inside the 8ms budget; a time-first check
                // would then let this stale render paint over it.
                if (token !== this._renderToken) return true;
                if (performance.now() - budget.start < 8) return false;
                await nextFrame();
                budget.start = performance.now();
                return token !== this._renderToken;
            },
        };
        return budget;
    }

    private _adoptIdenticalListing(blockList: FsEntry[], isDiskView?: boolean): boolean {
        // Identical listing: field-compare against the last fully
        // placed list and return before icon matching/fetching
        // and rows/diff (the whole 20000-row cost) — unless a
        // superseded render left the DOM incomplete or
        // mid-reveal (_pendingReveal), which must finish below.
        // Title/placeholder chrome still syncs on adopt (empty
        // dirs list identically across different dirpaths). Media entries
        // compare equal across file<->image/video/audio: render
        // stamps the media type onto cwd, a fresh listing carries
        // "file" again for the same row.
        const prevList = this._renderedList;
        if (
            this._isDiskView === !!isDiskView &&
            prevList.length === blockList.length &&
            this._rowSigs.size === blockList.length &&
            this.filesContainer.childNodes.length === blockList.length &&
            !this._pendingReveal &&
            prevList.every((prev, i) => {
                const next = blockList[i] as FsEntry;
                const typeSame =
                    prev.type === next.type ||
                    (prev.type !== "file" &&
                        next.type === "file" &&
                        (prev.type === "image" || prev.type === "video" || prev.type === "audio"));
                return (
                    typeSame &&
                    prev.name === next.name &&
                    prev.path === next.path &&
                    prev.category === next.category &&
                    prev.hidden === next.hidden &&
                    prev.size === next.size &&
                    prev.mtimeMs === next.mtimeMs
                );
            })
        ) {
            // Carry the media stamp onto the fresh listing:
            // openMedia reads type off cwd (this list), and a
            // fresh "file" here made image/video/audio clicks
            // throw "unknown type" after an identical refresh.
            prevList.forEach((prev, i) => {
                const next = blockList[i] as FsEntry;
                if (next.type === "file" && (prev.type === "image" || prev.type === "video" || prev.type === "audio")) {
                    next.type = prev.type;
                }
            });
            this._renderedList = blockList;
            // Identical entries do not imply the same directory:
            // two empty dirs both list [showDisks, up] with no
            // paths, so the title kept the previous dirpath.
            // Sync the chrome the full render would have painted.
            const titleDir = document.getElementById("fs_disp_title_dir");
            if (titleDir) titleDir.innerText = isDiskView ? "Showing available block devices" : this.dirpath;
            const title = document.querySelector("section#filesystem > h3.title > p:first-of-type");
            if (title) {
                (title as HTMLElement).innerText = this._noTracking
                    ? "FILESYSTEM - TRACKING FAILED, RUNNING DETACHED FROM TTY"
                    : "FILESYSTEM";
            }
            this._syncEmptyPlaceholder(blockList);
            return true;
        }
        return false;
    }

    // Icon names for the listing, or null when superseded
    // while matching/fetching.
    private async _ensureListingIcons(blockList: FsEntry[], token: number): Promise<Array<string | undefined> | null> {
        await this._ensureIcons();
        // One round-trip for all icon matches (main owns the matcher), skipped when names unchanged.
        // Cache key is the previous name array (length, then element compare, early exit): a
        // joined-string key would allocate/copy every name per render (~0.2ms at 5000).
        const cachedNames = this._iconNamesCache.names;
        let iconNames: Array<string | undefined>;
        if (
            cachedNames !== null &&
            cachedNames.length === blockList.length &&
            cachedNames.every((name, i) => name === blockList[i]?.name)
        ) {
            iconNames = this._iconNamesCache.iconNames as Array<string | undefined>;
        } else {
            const names = blockList.map((e) => e.name);
            iconNames = await window.edex.assets.matchIcons(names);
            // Superseded while matching: do not overwrite the newer
            // render's icon-name cache with this stale listing's.
            if (token !== this._renderToken || this.failed) return null;
            this._iconNamesCache = { names, iconNames };
        }
        // Fetch only the matched icon objects not already held.
        // Dedupe only the missing (usually none), not all 20000.
        const missingIcons: string[] = [];
        const seenMissing = new Set<string>();
        for (const name of iconNames) {
            if (name && !(this.icons as Record<string, Icon>)[name] && !seenMissing.has(name)) {
                seenMissing.add(name);
                missingIcons.push(name);
            }
        }
        if (missingIcons.length) {
            const fetchedIcons = await window.edex.assets.getIcons(missingIcons);
            // Superseded while fetching: merging/pruning now could
            // evict icons the newer listing just cached (prune keeps
            // only this stale listing's names).
            if (token !== this._renderToken || this.failed) return null;
            Object.assign(this.icons as Record<string, Icon>, fetchedIcons);
        }
        // Bound retained icons (main's 256 cap): fixed UI icons
        // and this listing's are never evicted, so display
        // cannot lose an icon it is about to paint.
        // Keep-set is a 20000-entry Set; build it only over cap.
        if (Object.keys(this.icons as Record<string, Icon>).length > ICON_CACHE_MAX) {
            pruneIconCache(
                this.icons as Record<string, Icon>,
                new Set([...FIXED_ICON_NAMES, ...iconNames.filter((name): name is string => !!name)])
            );
        }
        if (token !== this._renderToken || this.failed) return null;
        return iconNames;
    }

    // Row descriptors for the listing, or null when superseded
    // mid-build.
    private async _buildRows(
        blockList: FsEntry[],
        iconNames: Array<string | undefined>,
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
                    icon = (this.icons as Record<string, Icon>).showDisks as Icon;
                    type = "--";
                    break;
                case "up":
                    icon = (this.icons as Record<string, Icon>).up as Icon;
                    type = "--";
                    break;
                case "symlink":
                    icon = (this.icons as Record<string, Icon>).symlink as Icon;
                    break;
                case "disk":
                    icon = (this.icons as Record<string, Icon>).disk as Icon;
                    break;
                case "rom":
                    icon = (this.icons as Record<string, Icon>).rom as Icon;
                    break;
                case "usb":
                    icon = (this.icons as Record<string, Icon>).usb as Icon;
                    break;
                case "edex-theme":
                    icon = this.edexIcons.theme as Icon;
                    type = "eDEX-UI theme";
                    break;
                case "edex-kblayout":
                    icon = this.edexIcons.kblayout as Icon;
                    type = "eDEX-UI keyboard layout";
                    break;
                case "edex-settings":
                case "edex-shortcuts":
                    icon = this.edexIcons.settings as Icon;
                    type = "eDEX-UI config file";
                    break;
                case "system":
                    icon = this.edexIcons.settings as Icon;
                    break;
                case "edex-themesDir":
                    icon = this.edexIcons.themesDir as Icon;
                    type = "eDEX-UI themes folder";
                    break;
                case "edex-kblayoutsDir":
                    icon = this.edexIcons.kblayoutsDir as Icon;
                    type = "eDEX-UI keyboards folder";
                    break;
                default: {
                    const iconName = iconNames[blockIndex];
                    icon = (this.icons as Record<string, Icon>)[iconName as string] as Icon;
                    if (typeof icon === "undefined") {
                        if (e.type === "file") icon = (this.icons as Record<string, Icon>).file as Icon;
                        if (e.type === "dir") {
                            icon = (this.icons as Record<string, Icon>).dir as Icon;
                            type = "folder";
                        }
                        if (typeof icon === "undefined") icon = (this.icons as Record<string, Icon>).other as Icon;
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
                const cwdEntry = this.cwd[blockIndex];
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
                html: `${className}\0${action}\0${e.name}\0${type}\0${e.size ?? ""}\0${e.mtimeMs ?? ""}\0${iconNames[blockIndex] || ""}\0${this.iconColor}`,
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

    // Diff/placement: rows left to reveal ([] when the DOM was
    // already in order), or null when superseded mid-apply.
    private async _applyRowDiff(
        blockList: FsEntry[],
        rows: FsRow[],
        token: number,
        budget: SliceBudget
    ): Promise<HTMLElement[] | null> {
        // Row reuse/diff (fsRowDiff): identical listing touches no DOM; one-file change updates one row
        // instead of rebuilding/re-animating all. Unchanged rows keep element (scroll/hover survive).
        // Sliced on the same budget as the rows loop; null = superseded mid-plan, DOM/_rowSigs
        // untouched, so the newer render re-plans and prunes partial rows.
        const plan = await planRowDiff(this._rowSigs, rows, budget.yield);
        if (!plan) return null;
        const animateKeys = new Set([...plan.create, ...plan.changed]);
        // Identical listing: no DOM work — unless a superseded
        // render left rows mid-reveal, which this render must
        // finish revealing, or the same rows arrived reordered
        // (plan sees no create/change/remove, placement must run).
        let orderSame =
            !animateKeys.size &&
            !plan.remove.length &&
            !this._pendingReveal &&
            this.filesContainer.childNodes.length === rows.length &&
            rows.length > 0;
        if (orderSame) {
            let el: Element | null = this.filesContainer.firstElementChild;
            for (const row of rows) {
                if (el !== this._rowEls.get(row.key)) {
                    orderSame = false;
                    break;
                }
                el = el.nextElementSibling;
            }
        }
        if (orderSame) {
            this._renderedList = blockList;
            return [];
        }
        // No budget reset: the plan's tail slice and the
        // remove loop share one budget, not 8ms each stacked.
        budget.sinceCheck = 0;
        for (const key of plan.remove) {
            const el = this._rowEls.get(key);
            if (el) el.remove();
            this._rowEls.delete(key);
            if (++budget.sinceCheck >= 128) {
                budget.sinceCheck = 0;
                if (await budget.yield()) return null;
            }
        }
        // Prune partial rows from a superseded sliced render:
        // they are in _rowEls/DOM but never reached _rowSigs, so
        // plan.remove cannot see them and they would linger
        // beside the newer listing.
        const nextKeys = plan.nextKeys;
        for (const [key, el] of this._rowEls) {
            if (!nextKeys.has(key) && el.parentNode === this.filesContainer) {
                el.remove();
                this._rowEls.delete(key);
            }
            if (++budget.sinceCheck >= 128) {
                budget.sinceCheck = 0;
                if (await budget.yield()) return null;
            }
        }
        const nextSigs = new Map();
        const toReveal: HTMLElement[] = [];
        // Sibling cursor over live children, not children[rowIndex]: indexed access on a live
        // HTMLCollection walks from the first child, making placement O(n^2) on large listings.
        // Rows needing placement batch into a DocumentFragment per
        // slice (one insertBefore per slice/anchor instead of per
        // row); in-place rows flush it and stay untouched, so
        // scroll/hover/reveal survive. A superseded render
        // leaves flushed partial rows for the prune above, and any
        // unflushed rows detached in _rowEls for re-placement.
        let cursor: Element | null = this.filesContainer.firstElementChild;
        let fragment: DocumentFragment | null = null;
        let fragmentAnchor: Element | null = null;
        const flushFragment = (): void => {
            if (fragment) this.filesContainer.insertBefore(fragment, fragmentAnchor);
            fragment = null;
        };
        for (const row of rows) {
            nextSigs.set(row.key, row.html);
            let el = this._rowEls.get(row.key);
            if (!el) {
                el = document.createElement("div");
                el.setAttribute("role", "button");
                this._rowEls.set(row.key, el);
            }
            if (animateKeys.has(row.key) || el.classList.contains("animationWait")) {
                el.className = `${row.className} animationWait`;
                this._pendingReveal = true;
                setStaticHtml(el, buildRowInnerHTML(row, this.iconColor, this._formatBytes));
                toReveal.push(el);
            }
            if (el.title !== row.name) el.title = row.name;
            if (el.dataset.fsIndex !== String(row.blockIndex)) el.dataset.fsIndex = String(row.blockIndex);
            if (el.dataset.fsAction !== row.action) el.dataset.fsAction = row.action;
            // Roving tabindex: only the roving row is a Tab stop.
            const tabIndex = row.blockIndex === this._rovingIndex ? 0 : -1;
            if (el.tabIndex !== tabIndex) el.tabIndex = tabIndex;
            // Only move rows that are not already in place:
            // appendChild on every row forces layout work on
            // large listings even when nothing moved.
            if (cursor === el) {
                flushFragment();
                cursor = el.nextElementSibling;
            } else {
                if (fragment && fragmentAnchor !== cursor) flushFragment();
                if (!fragment) {
                    fragment = document.createDocumentFragment();
                    fragmentAnchor = cursor;
                }
                fragment.appendChild(el);
            }
            if (++budget.sinceCheck >= 128) {
                budget.sinceCheck = 0;
                // Flush before the frame yield so the slice paints
                // whole; budget.yield() yields on the same 8ms budget.
                if (performance.now() - budget.start >= 8) flushFragment();
                if (await budget.yield()) return null;
            }
        }
        flushFragment();
        if (token !== this._renderToken) return null;
        this._rowSigs = nextSigs;
        this._renderedList = blockList;
        return toReveal;
    }

    private async _revealRows(toReveal: HTMLElement[], token: number, budget: SliceBudget): Promise<boolean> {
        // Reveal for new/changed rows only, capped: first 40 trickle at 30ms with sounds;
        // beyond that rows appear at once instead of 30ms x N (500 files = ~15s), still frame-sliced.
        let revealed = 0;
        budget.start = performance.now();
        budget.sinceCheck = 0;
        for (const el of toReveal) {
            if (token !== this._renderToken) return false;
            el.classList.remove("animationWait");
            if (revealed < 40 && (window.settings.hideDotfiles !== true || el.className.indexOf("hidden") === -1)) {
                window.audioManager.folder.play();
                revealed++;
                await window._delay(30);
                budget.start = performance.now();
            } else if (++budget.sinceCheck >= 128) {
                budget.sinceCheck = 0;
                if (await budget.yield()) return false;
            }
        }
        this._pendingReveal = false;
        return true;
    }

    async reCalculateDiskUsage(path: string): Promise<void> {
        if (this._destroyed) return;
        // Generation token: fsSize resolutions can arrive out
        // of order after a fast cd; only the latest path's
        // result (or failure) may paint the space bar.
        const token = ++this._diskUsageToken;
        this.fsBlock = null;
        setStaticHtml(this.spaceBar.text, "Calculating available space...");
        this.spaceBar.bar.removeAttribute("value");

        window.si
            .fsSize()
            .then((d) => {
                if (token !== this._diskUsageToken) return;
                // Longest mount wins: nested mounts must not
                // depend on fsSize order ("/" listed last used
                // to claim every path).
                this.fsBlock = longestMountMatch(path, d as FsBlock[], window.edexAppInfo.platform);
                this.renderDiskUsage(this.fsBlock);
            })
            .catch(() => {
                if (token !== this._diskUsageToken) return;
                setStaticHtml(this.spaceBar.text, "Could not calculate mountpoint usage.");
                this.spaceBar.bar.value = 100;
            });
    }

    async renderDiskUsage(fsBlock: FsBlock | null): Promise<void> {
        if (this._isDiskView || this.failed || this._destroyed) return;
        // No matching mount — including siProxy's shape-safe
        // fsSize fallback [] on a sysinfo failure — is the
        // failure display, not a stuck "Calculating...".
        if (fsBlock === null) {
            setStaticHtml(this.spaceBar.text, "Could not calculate mountpoint usage.");
            this.spaceBar.bar.value = 100;
            return;
        }

        const splitter = window.edexAppInfo.platform === "win32" ? "\\" : "/";
        // Trailing separator made split().pop() "" (".../").
        const mountName = fsBlock.mount.replace(/[\\/]+$/, "");
        const displayMount =
            fsBlock.mount.length < 18
                ? fsBlock.mount
                : "..." + splitter + (mountName.split(splitter).pop() || fsBlock.mount);

        if (!isNaN(fsBlock.use)) {
            setStaticHtml(
                this.spaceBar.text,
                `Mount <strong>${window._escapeHtml(displayMount)}</strong> used <strong>${Math.round(fsBlock.use)}%</strong>`
            );
            this.spaceBar.bar.value = Math.round(fsBlock.use);
        } else if (fsBlock.size > 0 && !isNaN((fsBlock.used / fsBlock.size) * 100)) {
            const usage = Math.round((fsBlock.used / fsBlock.size) * 100);

            setStaticHtml(
                this.spaceBar.text,
                `Mount <strong>${window._escapeHtml(displayMount)}</strong> used <strong>${usage}%</strong>`
            );
            this.spaceBar.bar.value = usage;
        } else {
            setStaticHtml(this.spaceBar.text, "Could not calculate mountpoint usage.");
            this.spaceBar.bar.value = 100;
        }
    }

    async openFile(target: FsEntry | number): Promise<void> {
        // Snapshot the clicked entry: this.cwd may be replaced
        // by a re-list while icons/mime resolve, and the save
        // path must stay the file that was opened. A bare index
        // (legacy callers/tests) resolves against the rendered
        // list first, then cwd.
        const source = typeof target === "number" ? (this._renderedList[target] ?? this.cwd[target]) : target;
        if (!source?.path) return;
        const block: FsEntry = { ...source };
        // Backslash is a valid POSIX filename character;
        // only Windows paths need separator normalization. The
        // normalized path is also the claim key, so the same
        // file spelled with either separator claims once.
        if (window.edexAppInfo.platform === "win32") {
            block.path = (block.path as string).replace(/\\/g, "/");
        }
        const claimKey = block.path as string;
        const existing = this._openFileClaims.get(claimKey);
        if (existing) return existing;
        const releaseClaim = (): void => {
            if (this._openFileClaims.get(claimKey) === pending) this._openFileClaims.delete(claimKey);
        };
        const pending = (async (): Promise<void> => {
            try {
                // True: a modal took the claim and releases it on
                // close. False: nothing opened, release here.
                if (!(await this._openFileOnce(block, releaseClaim))) releaseClaim();
            } catch (err) {
                releaseClaim();
                throw err;
            }
        })();
        this._openFileClaims.set(claimKey, pending);
        return pending;
    }

    // Returns true when a modal now holds the path claim
    // (released by its onclose), false when nothing opened.
    private async _openFileOnce(block: FsEntry, releaseClaim: () => void): Promise<boolean> {
        const name = block.name;

        await this._ensureIcons();

        const filetype = await window.edex.fs.lookupMime(
            (name as string).split(".")[(name as string).split(".").length - 1] as string
        );
        switch (filetype) {
            case "application/pdf": {
                // Await the chunk before opening so modal +
                // content appear together, as with the static
                // import; local views:// chunk, cache after 1st.
                const { default: DocReader } = await import("./DocReader.svelte");
                const newModal = new Modal({
                    type: "custom",
                    title: name,
                    html: "",
                });
                // DocReader renders the pdf markup before the
                // buttons container.
                const modalEl = document.getElementById(`modal_${newModal.id}`) as HTMLElement;
                const reader = flushSync(() =>
                    mount(DocReader, {
                        target: modalEl,
                        anchor: modalEl.lastElementChild as HTMLElement,
                        props: {
                            path: block.path as string,
                            icons: this.icons as Record<string, Icon>,
                            iconcolor: this.iconColor,
                        },
                    })
                );
                // Unmount on close: DocReader.onDestroy destroys the pdf.js task/worker + listeners; without
                // this the component/worker leaked per PDF. close() reads onclose off the handle, so this
                // post-construction assignment takes effect.
                newModal.onclose = () => {
                    releaseClaim();
                    void unmount(reader);
                };
                return true;
            }
            default:
                if (filetype && (await window.edex.fs.getMimeCharset(filetype)) === "UTF-8") {
                    let data: string;
                    try {
                        data = await window.edex.fs.readFile(block.path as string, "utf-8");
                        if (typeof data !== "string") throw new Error("File contents unavailable");
                    } catch (err) {
                        // No editor on load failure: opening one
                        // with value=undefined let Save overwrite
                        // the file with that literal text.
                        new Modal(
                            {
                                type: "info",
                                title: "Failed to load file: " + (block.path as string),
                                message: String(err && (err as Error).message ? (err as Error).message : err),
                            },
                            releaseClaim
                        );
                        console.log(err);
                        return true;
                    }
                    window.keyboard.detach();
                    // Per-modal refs handed to writeFile: fixed ids made a second editor save the first editor's
                    // text into the second file (getElementById first hit).
                    let editor: HTMLTextAreaElement | null = null;
                    let status: HTMLElement | null = null;
                    // Unsaved-indicator baseline: loaded text,
                    // then each successfully saved snapshot.
                    let savedValue = data;
                    const editorModal = new Modal(
                        {
                            type: "custom",
                            title: name,
                            // File data assigned via textarea value property, never interpolated into HTML: a file with
                            // </textarea><img onerror> must stay text (critical XSS).
                            html: `<textarea rows="40" cols="150" spellcheck="false"></textarea><p></p>`,
                            buttons: [
                                {
                                    label: "Save to Disk",
                                    action: async () => {
                                        if (!editor || !status) return;
                                        const snapshot = editor.value;
                                        await window.writeFile(block.path as string, editor, status);
                                        // writeFile leaves "Unsaved
                                        // changes." when typed mid-save;
                                        // only a clean save moves the
                                        // baseline.
                                        if (status.textContent === "File saved.") savedValue = snapshot;
                                    },
                                },
                            ],
                        },
                        () => {
                            releaseClaim();
                            window.keyboard.attach();
                            currentTerm()?.term.focus();
                        }
                    );
                    const editorModalEl = document.getElementById(`modal_${editorModal.id}`) as HTMLElement;
                    editor = editorModalEl.querySelector("textarea");
                    status = editor ? (editor.nextElementSibling as HTMLElement | null) : null;
                    if (editor) {
                        editor.value = data;
                        editor.setAttribute("aria-label", `Edit ${name}`);
                        editor.addEventListener("input", () => {
                            if (status) {
                                status.textContent = editor.value === savedValue ? "" : "Unsaved changes.";
                            }
                        });
                    }
                    status?.setAttribute("aria-live", "polite");
                    return true;
                }
                new Modal(
                    {
                        type: "info",
                        title: name,
                        message: `Cannot open ${name}: unsupported file type${filetype ? ` (${filetype})` : ""}.`,
                    },
                    releaseClaim
                );
                return true;
        }
    }

    async openMedia(target: FsEntry | number, path?: string, type?: string): Promise<void> {
        const source = typeof target === "number" ? (this._renderedList[target] ?? this.cwd[target]) : target;
        if (!source && !path) return;
        const block: FsEntry = { ...(source as FsEntry) };
        const name = block.name || (path as string);

        await this._ensureIcons();

        if (block.path && window.edexAppInfo.platform === "win32") {
            block.path = (block.path as string).replace(/\\/g, "/");
        }
        const targetPath = path || (block.path as string);

        const mediaType = type || block.type;
        if (mediaType !== "image" && mediaType !== "audio" && mediaType !== "video") {
            throw new Error("fsDisp media displayer: unknown type " + mediaType);
        }

        // views:// cannot load an absolute fs path; main
        // registers the file on the loopback side channel
        // and hands back a token URL (capability-checked).
        const mediaSrc = mediaType === "image" ? await window.edex.fs.mediaUrl(targetPath) : "";
        const MediaPlayer =
            mediaType === "audio" || mediaType === "video" ? (await import("./MediaPlayer.svelte")).default : undefined;

        const newModal = new Modal({
            type: "custom",
            title: name,
            html:
                mediaType === "image"
                    ? `<p role="status">Loading…</p><img class="fsDisp_mediaDisp" src="${mediaSrc}" draggable="false">`
                    : "",
        });
        if (mediaType === "image") {
            const img = document
                .getElementById(`modal_${newModal.id}`)
                ?.querySelector("img") as HTMLImageElement | null;
            if (img) {
                img.alt = name;
                const status = img.previousElementSibling;
                const clearStatus = (): void => status?.remove();
                // Cached image may already be complete before the
                // listeners attach; only a decoded one clears.
                if (img.complete && img.naturalWidth > 0) clearStatus();
                img.addEventListener("load", clearStatus);
                img.addEventListener("error", () => {
                    clearStatus();
                    const fallback = document.createElement("p");
                    fallback.setAttribute("role", "alert");
                    fallback.textContent = `Failed to load image: ${name}`;
                    img.replaceWith(fallback);
                });
            }
        }
        if ((mediaType === "audio" || mediaType === "video") && MediaPlayer) {
            // MediaPlayer renders the media markup before the
            // buttons container.
            const modalEl = document.getElementById(`modal_${newModal.id}`) as HTMLElement;
            const player = flushSync(() =>
                mount(MediaPlayer, {
                    target: modalEl,
                    anchor: modalEl.lastElementChild as HTMLElement,
                    props: {
                        type: mediaType,
                        path: targetPath,
                        icons: this.icons as Record<string, Icon>,
                    },
                })
            );
            // Unmount on close: MediaPlayer.onDestroy removes
            // its document listeners and stops playback;
            // discarding the mount handle leaked both per open.
            newModal.onclose = () => {
                void unmount(player);
            };
        }
    }

    start(): void {
        if (this._started && !this._destroyed) return;
        // Restart after destroy() rebinds what destroy removed.
        this._destroyed = false;
        this._started = true;
        this._deferred = false;
        this._bindListeners();
        this._subscribeAndPoll();
        this.followTab();
        // Automatically start indexing supposed beginning CWD
        // See #365, #392 (hot-reload guard) — as in the class ctor.
        if (((window.performance.getEntriesByType("navigation")[0] || {}) as { type?: string }).type !== "reload") {
            this.readFS((currentTerm()?.cwd || window.settings.cwd) as string);
        }
    }

    destroy(): void {
        // Stop in-flight work painting after teardown, and reset
        // started so a later start()/attach() revives the panel.
        this._destroyed = true;
        this._started = false;
        this._renderToken++;
        this._readToken++;
        this._diskUsageToken++;
        this._pendingReadDir = null;
        this._pendingReveal = false;
        if (this._detachedRetryTimer) clearTimeout(this._detachedRetryTimer);
        this._detachedRetryTimer = null;
        this._timer?.clear();
        if (this._unsubscribeFsChanged) this._unsubscribeFsChanged();
        this._unsubscribeFsChanged = null;
        window.edex.fs.unwatch();
        this._unbindListeners();
        const term = window.term?.[window.currentTerm];
        if (term) term.oncwdchange = () => {};
    }
}

// Singleton; initUI assigns it to window.fsDisp.
export const filesystem = new FilesystemState();
