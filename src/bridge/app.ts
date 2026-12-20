// App namespace of the window.edex bridge: version/paths/uptime/
// displays, focus/quit/relaunch, renderer boot-timing reports.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { invoke, send } from "./context.js";
import type { BridgeContext } from "./context.js";
import { fontsBaseUrl } from "../main/fileBytesServer.js";

export function registerAppBridge(ctx: BridgeContext): void {
    const { version, bootTiming } = ctx;
    const { userDataDir, themesDir, kblayoutsDir, fontsDir } = ctx.paths;
    // app
    let cachedIsArch: boolean | null = null;
    invoke("app", "getAppInfo", () => {
        if (cachedIsArch === null) {
            try {
                cachedIsArch =
                    process.platform === "linux" &&
                    fs.existsSync("/etc/os-release") &&
                    fs.readFileSync("/etc/os-release", "utf-8").includes("arch");
            } catch {
                cachedIsArch = false;
            }
        }
        const isArch = cachedIsArch;
        return {
            version,
            runtimeVersion: `Electrobun (Bun ${process.versions.bun ?? "unknown"})`,
            chromeVersion: process.versions.chrome ?? null,
            nodeVersion: process.versions.node ?? null,
            platform: process.platform,
            argv: { nointro: ctx.flags.nointro, nocursor: ctx.flags.nocursor },
            isArch,
            terminalPort: ctx.actualTerminalPort,
            // Shell the terminal actually spawned (fallback/symlink/
            // wrapper resolved in boot); renderer quoting branches
            // on this, not the raw settings.shell.
            resolvedShell: ctx.resolvedShell,
        };
    });
    invoke("app", "getPaths", () => ({
        userData: userDataDir,
        themesDir,
        // The const is named kblayoutsDir in _boot.js; the bridge property
        // stays keyboardsDir (what the renderer reads).
        keyboardsDir: kblayoutsDir,
        // Renderer only builds FontFace URLs from fontsDir; on
        // views:// an fs path would 404, so hand it the loopback
        // font-server base instead.
        fontsDir: fontsBaseUrl(fontsDir),
        geoIPCacheDir: path.join(userDataDir, "geoIPcache"),
    }));
    invoke("app", "getUptime", () => os.uptime());
    invoke("app", "getAllDisplays", () => ctx.getAllDisplays());
    send("app", "focus", () => {
        if (ctx.win && !ctx.win.isDestroyed) ctx.win.focus();
    });
    // Renderer boot milestones: fixed label set, stamped on the process.uptime origin so renderer
    // and main share one clock; rendererMs logged alongside when supplied.
    const RENDERER_BOOT_LABELS = new Set(["terminal visible + focused", "first-contentful-paint"]);
    send("app", "bootTiming", (label, rendererMs, timeOrigin) => {
        if (typeof label !== "string" || !RENDERER_BOOT_LABELS.has(label)) return;
        // Convert performance.now() (navigation origin) via timeOrigin onto the process-start clock,
        // so the stamp is event time, not IPC arrival, on the main-side clock.
        if (
            typeof rendererMs === "number" &&
            Number.isFinite(rendererMs) &&
            rendererMs >= 0 &&
            typeof timeOrigin === "number" &&
            Number.isFinite(timeOrigin) &&
            timeOrigin > 0
        ) {
            const processStartEpoch = Date.now() - process.uptime() * 1000;
            const eventMs = timeOrigin + rendererMs - processStartEpoch;
            if (eventMs >= 0) {
                bootTiming(label, eventMs);
                return;
            }
        }
        bootTiming(label);
    });
    send("app", "quit", () => ctx.quit());
    send("app", "relaunch", () => ctx.relaunch());
}
