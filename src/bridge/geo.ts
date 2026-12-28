// Geo bridge: MaxMind lookup, explicit opt-in only (geoIpLookup true AND user's own MaxMind
// account ID + key; DB downloaded from MaxMind directly, never redistributed). Otherwise
// lookup returns null and ready true, so netstat/globe degrade to no pins, nothing downloads.
import * as path from "node:path";
import * as geoLookup from "../lib/geoLookup.js";
import { pruneExpiredGeoDb } from "../lib/geoDbDownload.js";
import { isPublicIp } from "../lib/ipAddress.js";
import { registerInvoke } from "../main/rpcRegistry.js";
import type { BootContext } from "../main/bootContext.js";

export function registerGeoBridge(ctx: BootContext): void {
    const { readSettingsSync, log } = ctx;
    const { userDataDir } = ctx.paths;
    let warnedNoCredentials = false;
    let pruned = false;

    // Once per cannot-run episode: a cached copy past the EULA
    // 30-day window (or of unknown age) is deleted when GeoIP
    // cannot refresh it. Re-armed whenever GeoIP can run again,
    // so an enable -> disable transition prunes too instead of
    // only the first disable of the session.
    function pruneOnce() {
        if (pruned) return;
        pruned = true;
        pruneExpiredGeoDb(path.join(userDataDir, "geoIPcache")).catch(() => {});
    }

    function geoSettings() {
        const settings = readSettingsSync();
        if (settings.geoIpLookup !== true) {
            pruneOnce();
            return null;
        }
        if (!settings.maxmindAccountId || !settings.maxmindLicenseKey) {
            // Enabled (possibly carried over from an older
            // settings file) but no credentials: hint once, never
            // download, never keep an expired copy.
            if (!warnedNoCredentials) {
                warnedNoCredentials = true;
                log.warn(
                    "GeoIP is enabled but no MaxMind account ID / license key is configured. " +
                        "Add them in Settings (geoIpLookup) or disable GeoIP; no database will be downloaded."
                );
            }
            pruneOnce();
            return null;
        }
        pruned = false;
        return settings;
    }

    registerInvoke("geo", "lookup", async (ip) => {
        const settings = geoSettings();
        if (!settings) return null;
        // IPv4 and IPv6 both occur. Private/invalid input has no MaxMind record: return null quietly
        // instead of rejecting — netstat polls this and rejections spammed the log every cycle.
        if (typeof ip !== "string" || !isPublicIp(ip)) return null;
        const record = (await geoLookup.lookup(ip, { ...settings, userDataDir })) as { location?: unknown } | null;
        return record && record.location ? record.location : null;
    });
    // When GeoIP cannot run, report "ready" so netstat does not wait
    // forever for a database that will never load. isReady() likewise
    // settles true after a failed load.
    registerInvoke("geo", "ready", () => {
        const settings = geoSettings();
        return !settings || geoLookup.isReady({ ...settings, userDataDir });
    });
}
