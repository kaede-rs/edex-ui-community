// Shortcuts namespace of the window.edex bridge: main registers
// global shortcuts and forwards triggers; shell-command shortcuts
// not in shortcuts.json need main confirmation first.
import { appShortcutsConfirmationDetail, shellShortcutsConfirmationDetail } from "../lib/confirmPolicy.js";
import { confirmRefusalMessage } from "../lib/confirmQueue.js";
import { MAX_SHORTCUTS, createShortcutsCapper, darwinCmdTrigger } from "../lib/shortcutsPolicy.js";
import { invoke } from "./context.js";
import type { BridgeContext } from "./context.js";

// Renderer-supplied shortcut descriptor; fields stay unknown
// until the per-entry guards in registerAll narrow them.
interface ShortcutDescriptor {
    trigger?: unknown;
    action?: unknown;
    type?: unknown;
    enabled?: unknown;
    [key: string]: unknown;
}

export function registerShortcutsBridge(ctx: BridgeContext): void {
    const { readJsonFile, confirmInMain, reject, log: signale } = ctx;
    const { shortcutsFile } = ctx.paths;
    const capShortcuts = createShortcutsCapper((message) => signale.warn(message));
    // Global shortcuts: main registers, forwards the descriptor; renderer owns the action. Trigger
    // is a string, type app|shell, app actions allowlisted (TAB_X -> TAB_1..TAB_5, first X in the
    // trigger, as the renderer did), shell commands main never executes. Failed registrations are
    // per-trigger, not fatal. Full descriptor forwarded: renderer needs type + linebreak.
    const APP_SHORTCUT_ACTIONS = [
        "COPY",
        "PASTE",
        "NEXT_TAB",
        "PREVIOUS_TAB",
        "TAB_1",
        "TAB_2",
        "TAB_3",
        "TAB_4",
        "TAB_5",
        "SETTINGS",
        "SHORTCUTS",
        "FUZZY_SEARCH",
        "FS_LIST_VIEW",
        "FS_DOTFILES",
        "KB_PASSMODE",
        "DEV_DEBUG",
        "DEV_RELOAD",
    ];
    invoke("shortcuts", "registerAll", async (shortcuts) => {
        if (!Array.isArray(shortcuts)) {
            reject(`shortcuts must be an array of at most ${MAX_SHORTCUTS} entries`);
        }
        // Over-cap truncates (warn once) instead of rejecting, so
        // an oversized shortcuts.json cannot block registration.
        const capped = capShortcuts(shortcuts as ShortcutDescriptor[]);
        const readOnDisk = (): unknown[] => {
            try {
                const parsed = readJsonFile(shortcutsFile);
                return Array.isArray(parsed) ? parsed : [];
            } catch {
                return [];
            }
        };
        // Baseline TOCTOU (same shape as saveSettings): the dialog
        // is an await window where shortcuts.json can change under
        // the diff the user approved. Re-read and re-judge after
        // every dialog; a changed diff re-confirms, and the final
        // check runs with no await before registration. Bounded:
        // a baseline that keeps moving fails closed.
        const confirmationFor = (baseline: unknown[]): { shellDetail: string | null; appDetail: string | null } => {
            try {
                return {
                    shellDetail: shellShortcutsConfirmationDetail(baseline, capped),
                    appDetail: appShortcutsConfirmationDetail(baseline, capped, ctx.platform ?? process.platform),
                };
            } catch (err) {
                // Detail too large to show in full: refuse rather
                // than let Allow cover hidden content.
                return reject((err as Error).message);
            }
        };
        let settled = false;
        for (let attempt = 0; attempt < 3 && !settled; attempt++) {
            const { shellDetail, appDetail } = confirmationFor(readOnDisk());
            if (!shellDetail && !appDetail) {
                settled = true;
                break;
            }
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
            const confirmation = await confirmInMain(
                shellDetail ? "Allow new shell shortcut?" : "Allow new global shortcut?",
                sections.join("\n\n")
            );
            if (!confirmation.allowed) {
                reject(
                    confirmRefusalMessage(
                        shellDetail ? "shell shortcut registration" : "global shortcut registration",
                        confirmation
                    )
                );
            }
            const fresh = confirmationFor(readOnDisk());
            settled =
                (!fresh.shellDetail && !fresh.appDetail) ||
                (fresh.shellDetail === shellDetail && fresh.appDetail === appDetail);
        }
        if (!settled) reject("shortcut registration denied: shortcuts changed while confirming, try again");
        ctx.unregisterAllGlobalShortcuts();
        const registered: string[] = [];
        const failed: string[] = [];
        // One batch, one claim per trigger: a duplicate later in the list is reported failed instead of
        // silently overwriting the earlier registration (Electron parity). Across batches, replace.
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
            if (s.type === "app" && s.action !== "TAB_X" && !APP_SHORTCUT_ACTIONS.includes(s.action as string)) {
                failed.push(s.trigger as string);
                continue;
            }
            if (s.type === "shell" && typeof s.action !== "string") {
                failed.push(s.trigger as string);
                continue;
            }
            // Expand TAB_X into five registrations (TAB_1..TAB_5), same as the
            // renderer used to do in registerKeyboardShortcuts().
            const expansions =
                s.type === "app" && s.action === "TAB_X"
                    ? [1, 2, 3, 4, 5].map((i) => ({
                          trigger: (s.trigger as string).replace("X", String(i)),
                          descriptor: { ...s, action: `TAB_${i}` },
                      }))
                    : [{ trigger: s.trigger as string, descriptor: s }];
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
                // macOS: Cmd twin alongside the Ctrl original,
                // through the same registered/failed reporting.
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
        return { registered, failed };
    });
    invoke("shortcuts", "unregisterAll", () => {
        ctx.unregisterAllGlobalShortcuts();
        return true;
    });
}
