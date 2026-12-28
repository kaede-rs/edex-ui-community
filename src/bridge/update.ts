// Checks the fork's own GitHub releases, never upstream's: those
// binaries are not updates to this fork.
import { createCachedCall } from "../lib/cachedCall.js";
import { httpsJson } from "../lib/httpsJson.js";
import { compareUpdateStatus, pickUpdateAssetUrl } from "../lib/updateStatus.js";
import { registerInvoke } from "../main/rpcRegistry.js";
import type { BootContext } from "../main/bootContext.js";

// checkForUpdate in a loop would burn the GitHub API rate limit for the user's IP: concurrent
// calls share one fetch, success cached 1h, failure cools down 5min before retrying.
const UPDATE_CACHE_TTL_MS = 60 * 60 * 1000;
const UPDATE_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

export function createCachedUpdateCheck<T extends { status: string }>(
    fetchUpdate: () => Promise<T>,
    now: () => number = Date.now
): () => Promise<T> {
    return createCachedCall(fetchUpdate, {
        successTtlMs: UPDATE_CACHE_TTL_MS,
        failureCooldownMs: UPDATE_FAILURE_COOLDOWN_MS,
        isFailure: (value) => value.status === "failed",
        now,
    });
}

export function registerUpdateBridge(ctx: BootContext): void {
    const { version, log, readSettingsSync, reject } = ctx;
    // The fetch is pinned to api.github.com/repos/<repo>, with
    // status, timeout and size validation (httpsJson), and the
    // release URL must stay on github.com/<repo>.
    const UPDATE_REPOSITORY = "kaede-rs/edex-ui-community";
    interface UpdateResult {
        status: string;
        error?: string;
        tag?: string;
        url?: string;
    }
    const fetchUpdate = async (): Promise<UpdateResult> => {
        try {
            const release = (await httpsJson({
                host: "api.github.com",
                path: `/repos/${UPDATE_REPOSITORY}/releases/latest`,
                headers: { "User-Agent": "eDEX-UI-Community UpdateChecker", Accept: "application/vnd.github+json" },
                timeoutMs: 5000,
                maxBytes: 1024 * 1024,
                label: "GitHub API",
            })) as { tag_name?: unknown; html_url?: unknown; assets?: unknown };
            if (typeof release.tag_name !== "string" || !/^v?\d+\.\d+\.\d+$/.test(release.tag_name)) {
                throw new Error("GitHub release has no valid version tag");
            }
            const releaseUrl = new URL(release.html_url as string);
            if (
                releaseUrl.protocol !== "https:" ||
                releaseUrl.host !== "github.com" ||
                !releaseUrl.pathname.startsWith(`/${UPDATE_REPOSITORY}/releases/`)
            ) {
                throw new Error("GitHub release URL is outside the configured repository");
            }
            const status = compareUpdateStatus(version, release.tag_name);
            if (status === "latest") log.info("UpdateChecker: Running latest version.");
            else if (status === "dev") {
                log.info("UpdateChecker: Running an unreleased, development version.");
            } else {
                log.info(`UpdateChecker: New version ${release.tag_name} available.`);
            }
            // Update available: link this platform/arch
            // installer's direct download when the release
            // carries it (CI asset naming), else the release
            // page. Latest/dev keep the release page.
            const assetUrl =
                status === "available"
                    ? pickUpdateAssetUrl(release.assets, process.platform, process.arch, UPDATE_REPOSITORY)
                    : null;
            return { status, tag: release.tag_name, url: assetUrl ?? releaseUrl.href };
        } catch (err) {
            log.note("UpdateChecker: Could not fetch latest release from GitHub's API.");
            log.debug(`Error: ${err}`);
            const message = err && typeof err === "object" && "message" in err ? err.message : undefined;
            return { status: "failed", error: String(message ? message : err) };
        }
    };
    const cachedCheck = createCachedUpdateCheck(fetchUpdate);
    registerInvoke("update", "checkForUpdate", async () => {
        // Opt-out re-checked in main (net/geo precedent): the
        // renderer gate alone lets a scripted invoke fetch (or
        // serve the cached result) after the user opted out.
        // Before the cache, so disabling takes effect at once.
        if (readSettingsSync().updateCheck === false) {
            reject("update check disabled in settings (updateCheck)");
        }
        return cachedCheck();
    });
}
