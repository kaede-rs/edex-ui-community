import * as path from "node:path";
import { safeParseSettings } from "../lib/settingsSchema.js";
import { settingsChangeConfirmation } from "../lib/confirmPolicy.js";
import { confirmRefusalMessage } from "../lib/confirmQueue.js";
import { isDeniedSettingsEnvKey } from "../lib/settingsNormalize.js";
import { deleteGeoDb } from "../lib/geoDbDownload.js";
import { createShortcutsCapper } from "../lib/shortcutsPolicy.js";
import { MAXMIND_UNCHANGED } from "../shared/settingsSecrets.js";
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
    registerInvoke("settings", "saveSettings", async (settings) => {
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
        if (settings && typeof settings === "object") {
            const record = settings as Record<string, unknown>;
            for (const key of ["maxmindAccountId", "maxmindLicenseKey"]) {
                if (record[key] === MAXMIND_UNCHANGED) sentinelKeys.push(key);
            }
        }
        const restoreSentinels = (baseline: unknown): void => {
            if (!sentinelKeys.length || !settings || typeof settings !== "object") return;
            // Sentinel means "keep the stored credential": if the
            // stored file cannot be read, restoring "" would silently
            // wipe it. Refuse the save instead.
            if (baselineUnreadable) {
                reject("settings save denied: current settings could not be read, credentials left unchanged");
            }
            const record = settings as Record<string, unknown>;
            const stored = (baseline ?? {}) as Record<string, unknown>;
            for (const key of sentinelKeys) record[key] = stored[key] ?? "";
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
        // Baseline TOCTOU: validation and the dialog are await
        // windows where settings.json can change under the diff
        // the user approved. Re-read and re-judge after every
        // dialog; a changed diff re-confirms, and the final
        // check runs with no await before the write. Bounded:
        // a baseline that keeps moving fails closed.
        const confirmationFor = (baseline: unknown): ReturnType<typeof settingsChangeConfirmation> => {
            try {
                const confirmation = settingsChangeConfirmation(baseline, settings);
                // Unreadable baseline (not ENOENT) is not "no change":
                // the write overwrites whatever is stored, credentials
                // included, even when the payload itself looks like a
                // no-op against an empty baseline. Confirm the overwrite
                // itself; sentinel saves already refuse above.
                if (!baselineUnreadable) return confirmation;
                const overwrite = {
                    reason: "unreadable current settings file",
                    detail:
                        "settings.json exists but could not be read; saving overwrites it, " +
                        "including any stored credentials.",
                };
                if (!confirmation) return overwrite;
                return {
                    reason: `${overwrite.reason}; ${confirmation.reason}`,
                    detail: `${overwrite.detail}\n\n${confirmation.detail}`,
                };
            } catch (err) {
                // Detail too large to show in full: refuse rather
                // than let Allow cover hidden content.
                return reject((err as Error).message);
            }
        };
        let settled = false;
        for (let attempt = 0; attempt < 3 && !settled; attempt++) {
            onDisk = readOnDisk();
            restoreSentinels(onDisk);
            if (JSON.stringify(settings).length > 256 * 1024) reject("settings payload too large");
            const confirmation = confirmationFor(onDisk);
            if (!confirmation) {
                settled = true;
                break;
            }
            const verdict = await confirmInMain(
                "Allow shell settings change?",
                `The UI requested a change to: ${confirmation.reason}. This takes effect at the next launch.\n\n${confirmation.detail}`
            );
            if (!verdict.allowed) reject(confirmRefusalMessage("settings save", verdict));
            const fresh = readOnDisk();
            restoreSentinels(fresh);
            if (JSON.stringify(settings).length > 256 * 1024) reject("settings payload too large");
            const freshConfirmation = confirmationFor(fresh);
            onDisk = fresh;
            settled =
                !freshConfirmation ||
                (freshConfirmation.reason === confirmation.reason && freshConfirmation.detail === confirmation.detail);
        }
        if (!settled) reject("settings save denied: settings changed while confirming, try again");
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
export function registerSettingsOverrides(ctx: BootContext): void {
    const { requireName } = ctx;
    let themeOverride: string | null = null;
    let kbOverride: string | null = null;
    registerInvoke("settings", "getThemeOverride", () => themeOverride);
    registerInvoke("settings", "getKbOverride", () => kbOverride);
    registerInvoke("settings", "setThemeOverride", (name) => {
        themeOverride = name === null ? null : requireName(name, "theme override name");
        return true;
    });
    registerInvoke("settings", "setKbOverride", (name) => {
        kbOverride = name === null ? null : requireName(name, "keyboard override name");
        return true;
    });
}
