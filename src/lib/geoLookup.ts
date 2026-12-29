// Main-side MaxMind reader, lazy, one load attempt per run. DB downloaded with the user's own
// credentials (geoDbDownload) only after opt-in; bridge/geo enforces that first. Degradation:
// unavailable DB -> lookup() resolves null (never rejects/retries) and isReady() settles true,
// so netstat/globe proceed without pins; external-IP display is not held hostage by GeoIP.
import * as path from "node:path";
import { ensureGeoDb } from "./geoDbDownload.js";
import { safeLog } from "./safeLog.js";

export interface GeoLookupSettings {
    maxmindAccountId?: string;
    maxmindLicenseKey?: string;
    // Caller-supplied (bridge/geo passes ctx.paths.userDataDir);
    // this module must not reach into the app shell for paths.
    userDataDir?: string;
}

// The MaxMind reader surface used here; records stay unknown
// (renderer-boundary data, validated by its consumers).
export interface GeoReader {
    get(ip: string): unknown;
}

export interface GeoLookup {
    lookup(ip: string, settings?: GeoLookupSettings): Promise<unknown>;
    isReady(settings?: GeoLookupSettings): boolean;
}

async function loadReaderFromDisk(settings?: GeoLookupSettings): Promise<GeoReader> {
    // Lazy dynamic import: the MaxMind reader is only loaded on
    // the first lookup, never at module load.
    if (!settings?.userDataDir) throw new Error("GeoIP lookup requires userDataDir");
    const maxmind = await import("maxmind");
    const cacheDir = path.join(settings.userDataDir, "geoIPcache");
    const dbPath = await ensureGeoDb(cacheDir, {
        accountId: settings?.maxmindAccountId,
        licenseKey: settings?.maxmindLicenseKey,
    });
    return maxmind.open(dbPath);
}

// One-attempt reader state machine, injectable for tests. The
// settings snapshot from the first lookup/isReady call is what
// the load uses; credential changes take effect next launch.
export function createGeoLookup(loadReader: (settings?: GeoLookupSettings) => Promise<GeoReader>): GeoLookup {
    let readerPromise: Promise<GeoReader> | null = null;
    let settled = false;

    function getReader(settings?: GeoLookupSettings): Promise<GeoReader> {
        if (!readerPromise) {
            readerPromise = loadReader(settings);
            // One attempt per run by design; log why it failed
            // instead of leaving geo silently dead. Error messages
            // from geoDbDownload never contain the license key.
            readerPromise.then(
                () => {
                    settled = true;
                },
                (err) => {
                    settled = true;
                    safeLog.warn("GeoIP database load failed:", (err as { message?: unknown } | null)?.message);
                }
            );
        }
        return readerPromise;
    }

    async function lookup(ip: string, settings?: GeoLookupSettings): Promise<unknown> {
        let reader: GeoReader;
        try {
            reader = await getReader(settings);
        } catch {
            return null;
        }
        try {
            return reader.get(ip);
        } catch {
            // A corrupt record/DB must not break the never-rejects
            // contract callers rely on (header note).
            return null;
        }
    }

    // Ready means settled: loaded, or failed for this run. Polling readiness starts the one load
    // attempt, so netstat cannot wait on a load nobody triggered.
    function isReady(settings?: GeoLookupSettings): boolean {
        getReader(settings);
        return settled;
    }

    return { lookup, isReady };
}

const defaultLookup = createGeoLookup(loadReaderFromDisk);

export const lookup = defaultLookup.lookup;
export const isReady = defaultLookup.isReady;
