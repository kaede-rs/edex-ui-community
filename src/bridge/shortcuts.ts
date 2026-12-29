// Shell-command shortcuts not in shortcuts.json need main
// confirmation first.
import { createHash } from "node:crypto";
import { appShortcutsConfirmationDetail, shellShortcutsConfirmationDetail } from "../lib/confirmPolicy.js";
import { confirmBaselineChange } from "../lib/confirmQueue.js";
import {
    APP_SHORTCUT_ACTIONS,
    MAX_SHORTCUTS,
    createShortcutsCapper,
    darwinCmdTrigger,
} from "../lib/shortcutsPolicy.js";
import { registerInvoke } from "../main/rpcRegistry.js";
import type { BootContext } from "../main/bootContext.js";

// Renderer-supplied shortcut descriptor; fields stay unknown
// until the per-entry guards in registerAll narrow them.
interface ShortcutDescriptor {
    trigger?: unknown;
    action?: unknown;
    type?: unknown;
    enabled?: unknown;
    [key: string]: unknown;
}

export function registerShortcutsBridge(ctx: BootContext): void {
    const { readJsonFile, confirmInMain, reject, log } = ctx;
    const { shortcutsFile } = ctx.paths;
    const capShortcuts = createShortcutsCapper((message) => log.warn(message));
    // Registration generation: focus registers, blur unregisters,
    // and a confirm dialog can outlive both. Every registerAll /
    // unregisterAll bumps the generation; a registerAll whose
    // generation was superseded while its dialog was open
    // discards the answer instead of resurrecting global
    // shortcuts for an unfocused window (or double-registering
    // after focus spam).
    let generation = 0;
    // Global shortcuts: main registers, forwards the descriptor; renderer owns the action. Trigger
    // is a string, type app|shell, app actions allowlisted (TAB_X -> TAB_1..TAB_5, first X in the
    // trigger, as the renderer did), shell commands main never executes. Failed registrations are
    // per-trigger, not fatal. Full descriptor forwarded: renderer needs type + linebreak.
    registerInvoke("shortcuts", "registerAll", async (shortcuts) => {
        if (!Array.isArray(shortcuts)) {
            reject(`shortcuts must be an array of at most ${MAX_SHORTCUTS} entries`);
        }
        // Over-cap truncates (warn once) instead of rejecting, so
        // an oversized shortcuts.json cannot block registration.
        const capped = capShortcuts(shortcuts as ShortcutDescriptor[]);
        const myGeneration = ++generation;
        const readOnDisk = (): unknown[] => {
            try {
                const parsed = readJsonFile(shortcutsFile);
                return Array.isArray(parsed) ? parsed : [];
            } catch {
                return [];
            }
        };
        // Baseline TOCTOU loop in confirmBaselineChange (shared
        // with saveSettings). contentKey hashes the exact capped
        // list, so focus spam coalesces into one dialog instead
        // of stacking duplicates.
        const proceed = await confirmBaselineChange({
            judge: () => {
                let shellDetail: string | null;
                let appDetail: string | null;
                try {
                    const baseline = readOnDisk();
                    shellDetail = shellShortcutsConfirmationDetail(baseline, capped);
                    appDetail = appShortcutsConfirmationDetail(baseline, capped, ctx.platform ?? process.platform);
                } catch (err) {
                    // Detail too large to show in full: refuse rather
                    // than let Allow cover hidden content.
                    return reject((err as Error).message);
                }
                if (!shellDetail && !appDetail) return null;
                const sections: string[] = [];
                if (shellDetail) {
                    sections.push(
                        `The UI requested registering shell-command shortcut(s) not in shortcuts.json:\n\n${shellDetail}`
                    );
                }
                if (appDetail) {
                    sections.push(
                        `The UI requested registering global shortcut(s) not in shortcuts.json. ` +
                            `These keys will be captured system-wide:\n\n${appDetail}`
                    );
                }
                return {
                    title: shellDetail ? "Allow new shell shortcut?" : "Allow new global shortcut?",
                    detail: sections.join("\n\n"),
                    refusalAction: shellDetail ? "shell shortcut registration" : "global shortcut registration",
                    key: JSON.stringify([shellDetail, appDetail]),
                };
            },
            confirm: confirmInMain,
            reject,
            changedMessage: "shortcut registration denied: shortcuts changed while confirming, try again",
            contentKey: createHash("sha256").update(JSON.stringify(capped)).digest("hex"),
            isStale: () => myGeneration !== generation,
        });
        // Superseded by blur/newer focus while confirming: the
        // newer call (or the unregister) owns the state now.
        if (!proceed || myGeneration !== generation) return { registered: [], failed: [] };
        ctx.unregisterAllGlobalShortcuts();
        const registered: string[] = [];
        const failed: string[] = [];
        // One batch, one claim per trigger: a duplicate later in the list is reported failed instead of
        // silently overwriting the earlier registration. Across batches, replace.
        const claimed = new Set<string>();
        // On darwin a Cmd twin is added only for Ctrl app shortcuts whose Cmd form the user has not
        // claimed themselves (their entry, enabled or not, wins over the added twin).
        const userTriggers = new Set(
            capped
                .map((s) => (s && typeof s.trigger === "string" ? s.trigger.toLowerCase() : null))
                .filter((trigger) => trigger !== null)
        );
        for (const s of capped) {
            if (
                !s ||
                typeof s !== "object" ||
                typeof s.trigger !== "string" ||
                s.trigger.length > 64 ||
                s.enabled === false
            )
                continue;
            // Accelerator charset: modifier/key names + common punctuation only — no spaces, controls or
            // quotes reach GlobalShortcut.register, and no empty segments ("Ctrl++K", trailing "+").
            if (
                !/^[A-Za-z0-9+._\-,/;'[\]=`~]+$/.test(s.trigger) ||
                s.trigger.startsWith("+") ||
                s.trigger.endsWith("+") ||
                s.trigger.includes("++")
            ) {
                failed.push(s.trigger);
                continue;
            }
            if (typeof s.action === "string" && s.action.length > 4096) {
                failed.push(s.trigger as string);
                continue;
            }
            if (s.type !== "app" && s.type !== "shell") {
                failed.push(s.trigger as string);
                continue;
            }
            // App actions are an enum: accept any case ("TAB_x",
            // "copy") and forward the canonical spelling, since
            // the renderer compares uppercase. Shell actions are
            // commands and keep their exact case.
            const appAction = s.type === "app" && typeof s.action === "string" ? s.action.toUpperCase() : s.action;
            if (
                s.type === "app" &&
                appAction !== "TAB_X" &&
                !(APP_SHORTCUT_ACTIONS as readonly string[]).includes(appAction as string)
            ) {
                failed.push(s.trigger as string);
                continue;
            }
            if (s.type === "shell" && typeof s.action !== "string") {
                failed.push(s.trigger as string);
                continue;
            }
            const expansions =
                s.type === "app" && appAction === "TAB_X"
                    ? [1, 2, 3, 4, 5].map((i) => ({
                          // First x/X in the trigger is the tab
                          // placeholder, either case ("Ctrl+x").
                          trigger: (s.trigger as string).replace(/x/i, String(i)),
                          descriptor: { ...s, action: `TAB_${i}` },
                      }))
                    : [
                          {
                              trigger: s.trigger as string,
                              descriptor: s.type === "app" ? { ...s, action: appAction } : s,
                          },
                      ];
            for (const { trigger, descriptor } of expansions) {
                // Accelerators are case-insensitive to the OS: "Ctrl+K" and "ctrl+k" are the same claim, so
                // normalize before duplicate detection or the later entry silently overwrites the earlier.
                const claimKey = trigger.toLowerCase();
                if (claimed.has(claimKey)) {
                    failed.push(trigger);
                    continue;
                }
                claimed.add(claimKey);
                const registerOne = (accel: string, desc: ShortcutDescriptor): void => {
                    let ok: boolean;
                    try {
                        ok = ctx.registerGlobalShortcut(accel, () => {
                            ctx.pushToRenderer("edex:shortcuts:trigger", desc);
                        });
                    } catch {
                        ok = false;
                    }
                    if (ok) registered.push(accel);
                    else failed.push(accel);
                };
                registerOne(trigger, descriptor);
                const cmdTrigger =
                    s.type === "app" ? darwinCmdTrigger(trigger, ctx.platform ?? process.platform) : null;
                if (
                    cmdTrigger &&
                    !userTriggers.has(cmdTrigger.toLowerCase()) &&
                    !claimed.has(cmdTrigger.toLowerCase())
                ) {
                    claimed.add(cmdTrigger.toLowerCase());
                    registerOne(cmdTrigger, { ...descriptor, trigger: cmdTrigger });
                }
            }
        }
        log.info(`Global shortcuts registered: ${registered.length} (failed: ${failed.length})`);
        // Name the failures: the renderer console line naming
        // them never reaches the main log, so a platform-only
        // refusal (macOS CI: 29 registered, 1 failed) was
        // undiagnosable from the log. Triggers only, never
        // actions; the logger sanitizes renderer-supplied text.
        if (failed.length > 0) {
            log.warn(`Global shortcut registration failed: ${failed.join(", ")}`);
        }
        return { registered, failed };
    });
    registerInvoke("shortcuts", "unregisterAll", () => {
        generation++;
        ctx.unregisterAllGlobalShortcuts();
        return true;
    });
}
