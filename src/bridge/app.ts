import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerInvoke, registerSend } from "../main/rpcRegistry.js";
import type { BootContext } from "../main/bootContext.js";
import { fontsBaseUrl } from "../main/fileBytesServer.js";
import { readFileCappedSync } from "../lib/jsonFile.js";

export function registerAppBridge(ctx: BootContext): void {
    const { version, bootTiming } = ctx;
    const { userDataDir, themesDir, kblayoutsDir, fontsDir } = ctx.paths;
    let cachedIsArch: boolean | null = null;
    registerInvoke("app", "getAppInfo", () => {
        if (cachedIsArch === null) {
            try {
                cachedIsArch =
                    process.platform === "linux" &&
                    fs.existsSync("/etc/os-release") &&
                    readFileCappedSync("/etc/os-release", 64 * 1024)
                        .toString("utf-8")
                        .includes("arch");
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
    registerInvoke("app", "getPaths", () => ({
        userData: userDataDir,
        themesDir,
        // keyboardsDir is the name the renderer reads.
        keyboardsDir: kblayoutsDir,
        // Renderer only builds FontFace URLs from fontsDir; on
        // views:// an fs path would 404, so hand it the loopback
        // font-server base instead.
        fontsDir: fontsBaseUrl(fontsDir),
        geoIPCacheDir: path.join(userDataDir, "geoIPcache"),
    }));
    registerInvoke("app", "getUptime", () => os.uptime());
    registerInvoke("app", "getAllDisplays", () => ctx.getAllDisplays());
    registerSend("app", "focus", () => {
        if (ctx.win && !ctx.win.isDestroyed) ctx.win.focus();
    });
    // Renderer boot milestones: fixed label set, stamped on the process.uptime origin so renderer
    // and main share one clock; rendererMs logged alongside when supplied.
    const RENDERER_BOOT_LABELS = new Set(["terminal visible + focused", "first-contentful-paint"]);
    registerSend("app", "bootTiming", (label, rendererMs, timeOrigin) => {
        if (typeof label !== "string" || !RENDERER_BOOT_LABELS.has(label)) return;
        // Convert performance.now() (navigation origin) via timeOrigin onto the process-start clock,
        // so the stamp is event time, not RPC arrival, on the main-side clock.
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
    // Lifecycle cooldown, mirroring openPath's 1s gate: quit is
    // terminal and relaunch spawns a replacement process, so a
    // renderer loop must not be able to fire either repeatedly
    // (double relaunch spawns two replacements racing the lock).
    // Shared across both: relaunch already quits internally, a
    // trailing quit() right after it is the same action. A single
    // legitimate quit/restart always passes (first call).
    let lastLifecycleAt = 0;
    const lifecycleGate = (): boolean => {
        const now = Date.now();
        if (now - lastLifecycleAt < 1000) return false;
        lastLifecycleAt = now;
        return true;
    };
    registerSend("app", "quit", () => {
        if (lifecycleGate()) ctx.quit();
    });
    registerSend("app", "relaunch", () => {
        if (lifecycleGate()) ctx.relaunch();
    });
}
