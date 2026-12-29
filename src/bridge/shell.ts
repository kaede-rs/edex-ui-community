// openPath allowlist policy lives in lib/openPathPolicy.js.
import * as fs from "node:fs";
import * as path from "node:path";
import { confirmRefusalMessage } from "../lib/confirmQueue.js";
import { sanitizeConfirmText } from "../lib/confirmText.js";
import { openPathVerdict } from "../lib/openPathPolicy.js";
import { registerInvoke } from "../main/rpcRegistry.js";
import type { BootContext } from "../main/bootContext.js";

// Only http(s) reaches the OS opener — arbitrary schemes (file:, ms-*, app handlers) are
// an execution vector from renderer content.
function requireHttpUrl(urlString: unknown, reject: BootContext["reject"]): string {
    if (typeof urlString !== "string" || urlString.length > 4096) {
        reject("openExternal only allows http(s) URLs");
    }
    let parsed: URL;
    try {
        parsed = new URL(urlString);
    } catch {
        reject("openExternal only allows http(s) URLs");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        reject("openExternal only allows http(s) URLs");
    }
    if (parsed.username || parsed.password) {
        reject("openExternal does not allow URLs with embedded credentials");
    }
    return parsed.href;
}

// The only legitimate openExternal caller is the update checker
// linking to this project's GitHub release page. That page shape
// (list, latest, or one tag; no query/fragment) opens directly;
// any other http(s) URL a renderer asks for confirms in main
// showing the destination, so script cannot silently send the
// user to a phishing page or start a download — the update
// checker's direct installer asset URL confirms like the rest.
function isTrustedExternalUrl(urlString: string): boolean {
    try {
        const parsed = new URL(urlString);
        return (
            parsed.protocol === "https:" &&
            parsed.host === "github.com" &&
            !parsed.search &&
            !parsed.hash &&
            /^\/kaede-rs\/edex-ui-community\/releases\/(latest|tag\/[^/]+)?\/?$/.test(parsed.pathname)
        );
    } catch {
        return false;
    }
}

// Renderer contract: "" on success, error string on failure; the
// injected opener returns boolean.

export function registerShellBridge(ctx: BootContext): void {
    const { reject, requireAbsolutePath, fsCaps, confirmInMain } = ctx;
    // Cooldown for OS association opens, mirroring openExternal's
    // in boot: an allowlisted type opens without a dialog, so
    // renderer script could otherwise flood the OS opener at
    // invoke rate. Only a successful open starts the cooldown.
    let lastOpenPathAt = 0;
    const openPathOrError = (resolved: string): string => {
        const now = Date.now();
        if (now - lastOpenPathAt < 1000) {
            reject("openPath rate-limited: wait a moment and try again");
        }
        if (!ctx.openPath(resolved)) return `Failed to open ${resolved}`;
        lastOpenPathAt = now;
        return "";
    };
    registerInvoke("shell", "openExternal", async (urlString) => {
        const url = requireHttpUrl(urlString, reject);
        if (!isTrustedExternalUrl(url)) {
            const confirmation = await confirmInMain(
                "Open this link in your browser?",
                `${sanitizeConfirmText(url)}\n\nThis link is not the project's GitHub release page.`
            );
            if (!confirmation.allowed) reject(confirmRefusalMessage("openExternal", confirmation));
        }
        const opened = ctx.openExternal(url);
        if (opened === "cooldown") {
            reject("openExternal rate-limited: wait a moment and try again");
        }
        if (!opened) {
            reject("openExternal failed");
        }
        return true;
    });
    registerInvoke("shell", "openPath", async (targetPath) => {
        const resolved = requireAbsolutePath(targetPath, "openPath path");
        // Inspect -> confirm -> re-inspect -> open: the dialog can sit open while the file is
        // swapped for a symlink to an executable or chmod +x'd, and even an allow verdict is
        // stale by the time it returns. Pin dev+ino, re-run capability + verdict after any
        // await and once more immediately before opening; only the identical still-allowed
        // object opens (writeFile does the same).
        const inspect = async () => {
            if (!fsCaps.canOpen(resolved)) {
                reject("openPath denied: path was not listed in the file browser");
            }
            const stat = await fs.promises.stat(resolved).catch(() => null);
            if (!stat) reject("openPath denied: path does not exist");
            // Only directories and regular files have an OS
            // association worth opening; a FIFO/socket/device
            // handed to the opener can block or drive a handler
            // that reads it. Re-inspected before opening, so a
            // swap to one during the dialog is caught too.
            if (!stat!.isDirectory() && !stat!.isFile()) {
                reject("openPath denied: path is not a regular file or directory");
            }
            const realResolved = await fs.promises.realpath(resolved).catch(() => resolved);
            const isDirectory = stat!.isDirectory();
            // A bundle can hide behind a plain folder name; the
            // Contents/Info.plist marker is what makes it launchable.
            const hasInfoPlist =
                isDirectory &&
                (await fs.promises
                    .stat(path.join(resolved, "Contents", "Info.plist"))
                    .then((plist) => plist.isFile())
                    .catch(() => false));
            // Judge the realpath basename too: an innocent-named symlink to a bundle/installer
            // gets the target's verdict. Resolved fresh each pass (retarget during dialog
            // re-judged; identity pin catches a different inode, hardlink rename keeps inode
            // but changes name -- hence the reason-keyed confirmation below).
            const verdict = openPathVerdict({
                name: path.basename(resolved),
                realName: path.basename(realResolved),
                isDirectory,
                hasInfoPlist,
                executableBit: (stat!.mode & 0o111) !== 0,
                platform: process.platform,
            });
            // Exact main-owned config files (settings.json/shortcuts.json) open in the user's
            // external editor unconditionally: the path is main-chosen, not renderer-chosen.
            // Only while the real target is still a non-executable .json file -- a
            // settings.json swapped for a symlink to an executable (even one named
            // payload.json with +x) gets the normal verdict instead of the exemption.
            const protectedJson =
                fsCaps.isProtected(resolved) &&
                stat!.isFile() &&
                (stat!.mode & 0o111) === 0 &&
                path.extname(realResolved).toLowerCase() === ".json";
            return {
                identity: `${stat!.dev}:${stat!.ino}`,
                realResolved,
                isDirectory,
                hasInfoPlist,
                executableBit: (stat!.mode & 0o111) !== 0,
                protectedJson,
                verdict,
            };
        };
        type Inspection = Awaited<ReturnType<typeof inspect>>;
        // Final re-judgment immediately before opening: any field
        // the verdict rested on moving since the pass above refuses.
        const assertStillSame = async (before: Inspection): Promise<void> => {
            const now = await inspect();
            if (
                now.identity !== before.identity ||
                now.realResolved !== before.realResolved ||
                now.isDirectory !== before.isDirectory ||
                now.hasInfoPlist !== before.hasInfoPlist ||
                now.executableBit !== before.executableBit ||
                now.protectedJson !== before.protectedJson ||
                now.verdict.action !== before.verdict.action ||
                now.verdict.reason !== before.verdict.reason
            ) {
                reject("openPath denied: path changed while confirming");
            }
        };
        let pinnedIdentity: string | null = null;
        let confirmedFor: string | null = null;
        for (;;) {
            const current = await inspect();
            if (pinnedIdentity === null) pinnedIdentity = current.identity;
            else if (current.identity !== pinnedIdentity) {
                reject("openPath denied: path changed while confirming");
            }
            if (current.protectedJson) {
                await assertStillSame(current);
                return openPathOrError(resolved);
            }
            const { verdict, realResolved, identity } = current;
            if (verdict.action === "deny") {
                reject(`openPath denied: ${sanitizeConfirmText(verdict.reason)}`);
            }
            if (verdict.action === "confirm" && confirmedFor !== `${identity}:${verdict.reason}`) {
                const confirmation = await confirmInMain(
                    "Open this file with the system association?",
                    `${sanitizeConfirmText(resolved)}${
                        realResolved !== resolved ? `\n-> ${sanitizeConfirmText(realResolved)}` : ""
                    }\n\n${sanitizeConfirmText(verdict.reason)}. Opening it may run a program.`
                );
                if (!confirmation.allowed) reject(confirmRefusalMessage("openPath", confirmation));
                confirmedFor = `${identity}:${verdict.reason}`;
                continue; // re-inspect before opening
            }
            await assertStillSame(current);
            return openPathOrError(resolved);
        }
    });
}
