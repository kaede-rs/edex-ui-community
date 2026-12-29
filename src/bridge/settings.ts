import * as path from "node:path";
import { safeParseSettings } from "../lib/settingsSchema.js";
import { settingsChangeConfirmation } from "../lib/confirmPolicy.js";
import { confirmBaselineChange } from "../lib/confirmQueue.js";
import { isDeniedSettingsEnvKey } from "../lib/settingsNormalize.js";
import { deleteGeoDb } from "../lib/geoDbDownload.js";
import { createShortcutsCapper } from "../lib/shortcutsPolicy.js";
import { MAXMIND_UNCHANGED } from "../shared/settingsSecrets.js";
import { sanitizeConfirmText } from "../lib/confirmText.js";
import { registerInvoke } from "../main/rpcRegistry.js";
import type { BootContext } from "../main/bootContext.js";

export function registerSettingsBridge(ctx: BootContext): void {
    const {
        readSettingsSync,
        validateSettingsSemantics,
        confirmInMain,
        reject,
        readJsonFile,
        writeFileAtomicSync,
        log,
    } = ctx;
    const { settingsFile, shortcutsFile, lastWindowStateFile, userDataDir } = ctx.paths;
    // Strict validation is the valibot schema in lib/settingsSchema.ts; here only wired to
    // warn + reject. Raw settings saved as sent,
    // not schema output. Credentials redacted to a sentinel (editor shows ********); saveSettings
    // maps the sentinel back to the stored value.
    registerInvoke("settings", "getSettings", () => {
        const settings = { ...readSettingsSync() } as Record<string, unknown>;
        for (const key of ["maxmindAccountId", "maxmindLicenseKey"]) {
            if (settings[key]) settings[key] = MAXMIND_UNCHANGED;
        }
        return settings;
    });
    // Saves serialize on a mutex: the confirm dialog is a long
    // await, and a second save landing inside it would be
    // overwritten by the first save's stale payload (lost
    // update) once its dialog allows. Queued saves re-read the
    // baseline when their turn comes.
    let saveQueue: Promise<unknown> = Promise.resolve();
    let savesPending = 0;
    const saveSettings = async (settings: unknown): Promise<boolean> => {
        let baselineUnreadable = false;
        const readOnDisk = (): unknown => {
            try {
                const value = readJsonFile(settingsFile);
                baselineUnreadable = false;
                return value;
            } catch (err) {
                // Missing file is a fresh config; any other failure
                // means the stored values (MaxMind credentials) are
                // unknown, not empty.
                baselineUnreadable = (err as NodeJS.ErrnoException).code !== "ENOENT";
                return null;
            }
        };
        let onDisk: unknown = readOnDisk();
        // Sentinel = "unchanged": restore the stored credential
        // before validation/confirmation, so it neither prompts
        // nor gets written back as the sentinel itself. Re-run
        // against each fresh baseline below, so a credential
        // rotated while the dialog was open stays "unchanged".
        const sentinelKeys: string[] = [];
        // connectivityPing has no settings-editor row yet, so an
        // editor draft omits it; omission preserves the stored
        // opt-out instead of resetting to the true default.
        let pingOmitted = false;
        if (settings && typeof settings === "object") {
            const record = settings as Record<string, unknown>;
            for (const key of ["maxmindAccountId", "maxmindLicenseKey"]) {
                if (record[key] === MAXMIND_UNCHANGED) sentinelKeys.push(key);
            }
            pingOmitted = record.connectivityPing === undefined;
        }
        const restoreSentinels = (baseline: unknown): void => {
            if ((!sentinelKeys.length && !pingOmitted) || !settings || typeof settings !== "object") return;
            // Sentinel means "keep the stored credential": if the
            // stored file cannot be read, restoring "" would silently
            // wipe it. Refuse the save instead.
            if (baselineUnreadable && sentinelKeys.length) {
                reject("settings save denied: current settings could not be read, credentials left unchanged");
            }
            const record = settings as Record<string, unknown>;
            const stored = (baseline ?? {}) as Record<string, unknown>;
            for (const key of sentinelKeys) record[key] = stored[key] ?? "";
            if (pingOmitted && typeof stored.connectivityPing === "boolean") {
                record.connectivityPing = stored.connectivityPing;
            }
        };
        restoreSentinels(onDisk);
        // Denylisted env keys are dropped at save, not persisted:
        // writing them raw left them in settings.json to be silently
        // dropped at next boot, looking saved but never applied.
        if (settings && typeof settings === "object") {
            const record = settings as Record<string, unknown>;
            const dropped: string[] = [];
            const stripEnv = (env: Record<string, unknown>): void => {
                for (const key of Object.keys(env)) {
                    if (isDeniedSettingsEnvKey(key)) {
                        delete env[key];
                        dropped.push(key);
                    }
                }
            };
            if (record.env && typeof record.env === "object" && !Array.isArray(record.env)) {
                stripEnv(record.env as Record<string, unknown>);
            } else if (typeof record.env === "string" && record.env.trim() !== "") {
                try {
                    const parsedEnv: unknown = JSON.parse(record.env);
                    if (parsedEnv && typeof parsedEnv === "object" && !Array.isArray(parsedEnv)) {
                        stripEnv(parsedEnv as Record<string, unknown>);
                        if (dropped.length) record.env = JSON.stringify(parsedEnv);
                    }
                } catch {
                    // Invalid JSON env: validation below rejects it.
                }
            }
            if (dropped.length) {
                // Keys are renderer-controlled and not yet validated:
                // they must not forge extra log lines.
                const shown = dropped.map((key) =>
                    // eslint-disable-next-line no-control-regex -- matching controls is the point
                    key.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?").slice(0, 64)
                );
                log.warn(`settings.env keys not allowed, dropped on save: ${shown.join(", ")}`);
            }
        }
        try {
            const parsed = safeParseSettings(settings);
            if (!parsed.success) throw new Error(parsed.issues[0].message);
            await validateSettingsSemantics(settings);
        } catch (err) {
            reject((err as Error).message);
        }
        // Baseline TOCTOU loop in confirmBaselineChange (shared
        // with registerAll): judge re-reads settings.json and
        // re-restores sentinels against the freshest baseline
        // every time, including the post-dialog check, and
        // onDisk ends as that freshest baseline for the
        // credential-removal check below.
        await confirmBaselineChange({
            judge: () => {
                onDisk = readOnDisk();
                restoreSentinels(onDisk);
                if (JSON.stringify(settings).length > 256 * 1024) reject("settings payload too large");
                let confirmation: ReturnType<typeof settingsChangeConfirmation>;
                try {
                    confirmation = settingsChangeConfirmation(onDisk, settings);
                    // Unreadable baseline (not ENOENT) is not "no change":
                    // the write overwrites whatever is stored, credentials
                    // included, even when the payload itself looks like a
                    // no-op against an empty baseline. Confirm the overwrite
                    // itself; sentinel saves already refuse above.
                    if (baselineUnreadable) {
                        const overwrite = {
                            reason: "unreadable current settings file",
                            detail:
                                "settings.json exists but could not be read; saving overwrites it, " +
                                "including any stored credentials.",
                        };
                        confirmation = !confirmation
                            ? overwrite
                            : {
                                  reason: `${overwrite.reason}; ${confirmation.reason}`,
                                  detail: `${overwrite.detail}\n\n${confirmation.detail}`,
                              };
                    }
                } catch (err) {
                    // Detail too large to show in full: refuse rather
                    // than let Allow cover hidden content.
                    return reject((err as Error).message);
                }
                if (!confirmation) return null;
                return {
                    title: "Allow settings change?",
                    detail:
                        `The UI requested a change to: ${confirmation.reason}. ` +
                        `This takes effect at the next launch.\n\n${confirmation.detail}`,
                    refusalAction: "settings save",
                    key: JSON.stringify([confirmation.reason, confirmation.detail]),
                };
            },
            confirm: confirmInMain,
            reject,
            changedMessage: "settings save denied: settings changed while confirming, try again",
        });
        // Re-validate immediately before the write: the confirm
        // dialog is an await window where the shell/cwd the
        // semantic check approved can be deleted or swapped, and
        // sentinel restoration above mutated the payload after
        // the first schema pass. Nothing awaits between this
        // check and the write except the check's own bounded
        // stats.
        try {
            const parsed = safeParseSettings(settings);
            if (!parsed.success) throw new Error(parsed.issues[0].message);
            await validateSettingsSemantics(settings);
        } catch (err) {
            reject((err as Error).message);
        }
        // settings.json can hold the MaxMind license key: owner-only.
        writeFileAtomicSync(settingsFile, JSON.stringify(settings, null, 4), { mode: 0o600 });
        // Removing MaxMind credentials deletes the downloaded DB with them (GeoLite EULA lifecycle):
        // without the user's license there is nothing to refresh it under. Best-effort; save landed.
        const previous = onDisk as Record<string, unknown> | null;
        const next = settings as Record<string, unknown>;
        const hadCredentials = previous && (previous.maxmindAccountId || previous.maxmindLicenseKey);
        const hasCredentials = next.maxmindAccountId && next.maxmindLicenseKey;
        if (hadCredentials && !hasCredentials) {
            deleteGeoDb(path.join(userDataDir, "geoIPcache")).catch((err) =>
                log.warn(`Could not delete GeoIP database after credential removal: ${(err as Error).message}`)
            );
        }
        return true;
    };
    registerInvoke("settings", "saveSettings", (settings) => {
        // The queue sits before the confirm queue's own pending
        // bound, so cap it here too: the editor awaits one save
        // at a time, and an invoke-rate flood must not pile up
        // payloads (and dialogs) behind a single open confirm.
        if (savesPending >= 8) reject("saveSettings denied: too many saves already queued");
        savesPending++;
        const run = saveQueue.then(() => saveSettings(settings));
        // A refused save must not poison the queue for the next.
        saveQueue = run.catch(() => undefined).finally(() => savesPending--);
        return run;
    });
    // Truncate here too (warn once): the renderer keeps this
    // list and re-sends it to registerAll on every focus, so it
    // should never hold more than the cap in the first place.
    const capShortcuts = createShortcutsCapper((message) => log.warn(message));
    registerInvoke("settings", "getShortcuts", () => {
        try {
            const shortcuts = readJsonFile(shortcutsFile);
            return Array.isArray(shortcuts) ? capShortcuts(shortcuts) : [];
        } catch (err) {
            log.warn(`Could not read shortcuts file, using none: ${(err as Error).message}`);
            return [];
        }
    });
    registerInvoke("settings", "getWindowState", () => {
        try {
            const state = readJsonFile(lastWindowStateFile) as { useFullscreen?: unknown } | null;
            return state && typeof state.useFullscreen === "boolean" ? state : { useFullscreen: true };
        } catch (err) {
            log.warn(`Could not read window state file, using defaults: ${(err as Error).message}`);
            return { useFullscreen: true };
        }
    });
}

// Theme/keyboard hotswitch overrides. Registered with the
// other handlers at boot because the renderer reads them
// during its own boot; the values live here, not in _boot.
// Switching away from the stored setting confirms in main,
// like the same change through saveSettings (confirmPolicy):
// the override loads a userData keyboard/theme file for the
// rest of the session, so it must not be the unconfirmed
// spelling of a confirmed persistence change. Matching the
// stored setting (the save-then-hotswitch flow) and clearing
// back to it never prompt.
export function registerSettingsOverrides(ctx: BootContext): void {
    const { requireName, confirmInMain, reject, readJsonFile } = ctx;
    const { settingsFile } = ctx.paths;
    let themeOverride: string | null = null;
    let kbOverride: string | null = null;
    registerInvoke("settings", "getThemeOverride", () => themeOverride);
    registerInvoke("settings", "getKbOverride", () => kbOverride);

    async function setOverride(
        kind: "keyboard" | "theme",
        name: unknown,
        current: () => string | null,
        apply: (value: string | null) => void
    ): Promise<boolean> {
        if (name === null) {
            apply(null);
            return true;
        }
        const next = requireName(name, `${kind} override name`);
        await confirmBaselineChange({
            judge: () => {
                // Effective value: a live override wins over the
                // stored setting; an unreadable settings file
                // leaves the stored value unknown, not default.
                let stored: unknown;
                let storedKnown = true;
                try {
                    const parsed = readJsonFile(settingsFile) as Record<string, unknown> | null;
                    stored = parsed && typeof parsed === "object" ? parsed[kind] : undefined;
                } catch (err) {
                    // Missing file is a fresh config (boot
                    // defaults); any other failure is unknown.
                    storedKnown = (err as NodeJS.ErrnoException).code === "ENOENT";
                }
                const effective = current() ?? (typeof stored === "string" ? stored : undefined);
                if (effective === next) return null;
                if (effective === undefined && storedKnown && next === (kind === "keyboard" ? "en-US" : "tron")) {
                    return null;
                }
                return {
                    title: `Allow ${kind} switch?`,
                    detail:
                        `The UI requested switching the ${kind} for this session:\n\n` +
                        // effective can be a stored-file value: sanitize
                        // like every dialog value, or its newlines forge
                        // structural dialog lines.
                        `${kind}: ${effective === undefined ? "(unknown)" : sanitizeConfirmText(effective)} -> ${next}`,
                    refusalAction: `${kind} override`,
                    key: JSON.stringify([kind, effective ?? null, storedKnown, next]),
                };
            },
            confirm: confirmInMain,
            reject,
            changedMessage: `${kind} override denied: ${kind} changed while confirming, try again`,
            contentKey: JSON.stringify([kind, next]),
        });
        apply(next);
        return true;
    }

    registerInvoke("settings", "setThemeOverride", (name) =>
        setOverride(
            "theme",
            name,
            () => themeOverride,
            (value) => {
                themeOverride = value;
            }
        )
    );
    registerInvoke("settings", "setKbOverride", (name) =>
        setOverride(
            "keyboard",
            name,
            () => kbOverride,
            (value) => {
                kbOverride = value;
            }
        )
    );
}
