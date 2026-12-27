import { registerInvoke } from "../main/rpcRegistry.js";
import type { BootContext } from "../main/bootContext.js";

// Electrobun has no getDisplayMatching.
function displayMatching(ctx: BootContext, bounds: { x: number; y: number; width: number; height: number }) {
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

export function registerWindowBridge(ctx: BootContext): void {
    const { getWin, reject, writeFileAtomicSync, log, isPackaged } = ctx;
    const { lastWindowStateFile } = ctx.paths;
    const persistFullscreen = (useFullscreen: boolean): void => {
        try {
            writeFileAtomicSync(lastWindowStateFile, JSON.stringify({ useFullscreen }, null, 4));
        } catch (err) {
            log.warn(`Could not persist window state: ${(err as Error).message}`);
        }
    };
    registerInvoke("window", "toggleFullscreen", () => {
        const w = getWin();
        const next = !w.isFullScreen();
        w.setFullScreen(next);
        persistFullscreen(next);
        return next;
    });
    // persist=false is for programmatic geometry enforcement
    // (keep-geometry unmaximize path): it must not overwrite
    // the user's last explicit fullscreen choice on disk.
    registerInvoke("window", "setFullscreen", (on, persist) => {
        if (typeof on !== "boolean") reject("setFullscreen argument must be a boolean");
        // null: JSON transport turns an omitted optional arg into null.
        if (persist !== undefined && persist !== null && typeof persist !== "boolean")
            reject("setFullscreen persist argument must be a boolean");
        getWin().setFullScreen(on as boolean);
        if (persist !== false) persistFullscreen(on as boolean);
        return on;
    });
    registerInvoke("window", "isFullscreen", () => getWin().isFullScreen());
    registerInvoke("window", "minimize", () => {
        getWin().minimize();
        return true;
    });
    registerInvoke("window", "setSize", (w, h) => {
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
    registerInvoke("window", "getSize", () => getWin().getSize());
    registerInvoke("window", "isMaximized", () => getWin().isMaximized());
    registerInvoke("window", "unmaximize", () => {
        getWin().unmaximize();
        return true;
    });
    registerInvoke("window", "toggleDevTools", () => {
        if (isPackaged) reject("DevTools are disabled in packaged builds");
        getWin().toggleDevTools();
        return true;
    });
}
