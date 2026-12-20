// Window namespace of the window.edex bridge: fullscreen, size,
// minimize/maximize, DevTools (dev builds only).
import { invoke } from "./context.js";
import type { BridgeContext } from "./context.js";

// No getDisplayMatching in Electrobun: pick the display
// containing the window centre, else the primary, else the first.
function displayMatching(ctx: BridgeContext, bounds: { x: number; y: number; width: number; height: number }) {
    const displays = ctx.getAllDisplays();
    const cx = bounds.x + bounds.width / 2;
    const cy = bounds.y + bounds.height / 2;
    return (
        displays.find(
            (d) =>
                cx >= d.bounds.x &&
                cx < d.bounds.x + d.bounds.width &&
                cy >= d.bounds.y &&
                cy < d.bounds.y + d.bounds.height
        ) ??
        displays.find((d) => d.isPrimary) ??
        displays[0] ??
        ctx.getPrimaryDisplay()
    );
}

export function registerWindowBridge(ctx: BridgeContext): void {
    const { getWin, reject, writeFileAtomicSync, log: signale, isPackaged } = ctx;
    const { lastWindowStateFile } = ctx.paths;
    // window
    const persistFullscreen = (useFullscreen: boolean): void => {
        // Persist via the same window-state file the renderer used to write
        // itself — main owns the file now.
        try {
            writeFileAtomicSync(lastWindowStateFile, JSON.stringify({ useFullscreen }, null, 4));
        } catch (err) {
            signale.warn(`Could not persist window state: ${(err as Error).message}`);
        }
    };
    invoke("window", "toggleFullscreen", () => {
        const w = getWin();
        const next = !w.isFullScreen();
        w.setFullScreen(next);
        persistFullscreen(next);
        return next;
    });
    // persist=false is for programmatic geometry enforcement
    // (keep-geometry unmaximize path): it must not overwrite
    // the user's last explicit fullscreen choice on disk.
    invoke("window", "setFullscreen", (on, persist) => {
        if (typeof on !== "boolean") reject("setFullscreen argument must be a boolean");
        // null: JSON transport turns an omitted optional arg into null.
        if (persist !== undefined && persist !== null && typeof persist !== "boolean")
            reject("setFullscreen persist argument must be a boolean");
        getWin().setFullScreen(on as boolean);
        if (persist !== false) persistFullscreen(on as boolean);
        return on;
    });
    invoke("window", "isFullscreen", () => getWin().isFullScreen());
    invoke("window", "minimize", () => {
        getWin().minimize();
        return true;
    });
    invoke("window", "setSize", (w, h) => {
        if (!Number.isInteger(w) || !Number.isInteger(h)) reject("setSize arguments must be integers");
        // Clamp to sane bounds and to the current display's work
        // area, so the renderer's 16:9 resize loop can never grow the
        // window past the output.
        const workArea = displayMatching(ctx, getWin().getBounds()).workArea;
        getWin().setSize(
            Math.min(workArea.width, Math.max(320, w as number)),
            Math.min(workArea.height, Math.max(320, h as number))
        );
        return true;
    });
    invoke("window", "getSize", () => getWin().getSize());
    invoke("window", "isMaximized", () => getWin().isMaximized());
    invoke("window", "unmaximize", () => {
        getWin().unmaximize();
        return true;
    });
    invoke("window", "toggleDevTools", () => {
        if (isPackaged) reject("DevTools are disabled in packaged builds");
        getWin().toggleDevTools();
        return true;
    });
}
