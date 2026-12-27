// Update namespace of the window.edex bridge. Checks the fork's
// own GitHub releases (never upstream: that would offer upstream
// binaries as "updates" to this fork).
import * as https from "node:https";
import { compareUpdateStatus } from "../lib/updateStatus.js";
import { invoke } from "./context.js";
import type { BridgeContext } from "./context.js";

// checkForUpdate in a loop would burn the GitHub API rate limit for the user's IP: concurrent
// calls share one fetch, success cached 1h, failure cools down 5min before retrying.
const UPDATE_CACHE_TTL_MS = 60 * 60 * 1000;
const UPDATE_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

export function createCachedUpdateCheck<T extends { status: string }>(
    fetchUpdate: () => Promise<T>,
    now: () => number = Date.now
): () => Promise<T> {
    let cached: { at: number; ttlMs: number; value: T } | null = null;
    let inFlight: Promise<T> | null = null;
    return () => {
        if (cached && now() - cached.at < cached.ttlMs) return Promise.resolve(cached.value);
        if (inFlight) return inFlight;
        inFlight = fetchUpdate()
            .then((value) => {
                cached = {
                    at: now(),
                    ttlMs: value.status === "failed" ? UPDATE_FAILURE_COOLDOWN_MS : UPDATE_CACHE_TTL_MS,
                    value,
                };
                return value;
            })
            .finally(() => {
                inFlight = null;
            });
        return inFlight;
    };
}

export function registerUpdateBridge(ctx: BridgeContext): void {
    const { version, log: signale } = ctx;
    // The fetch is pinned to api.github.com/repos/<repo>, with
    // status, timeout and size validation, and the release URL
    // must stay on github.com/<repo>.
    const UPDATE_REPOSITORY = "kaede-rs/edex-ui-community";
    interface UpdateResult {
        status: string;
        error?: string;
        tag?: string;
        url?: string;
    }
    const fetchUpdate = (): Promise<UpdateResult> => {
        const current = version;
        const options = {
            protocol: "https:",
            host: "api.github.com",
            path: `/repos/${UPDATE_REPOSITORY}/releases/latest`,
            headers: { "User-Agent": "eDEX-UI-Community UpdateChecker", Accept: "application/vnd.github+json" },
            timeout: 5000,
        };
        return new Promise<UpdateResult>((resolve) => {
            let settled = false;
            // eslint-disable-next-line prefer-const -- assigned after req exists; settle closure clears it
            let deadline: ReturnType<typeof setTimeout> | undefined;
            const settle = (value: UpdateResult): void => {
                if (settled) return;
                settled = true;
                if (deadline) clearTimeout(deadline);
                resolve(value);
            };
            const fail = (err: unknown): void => {
                if (settled) return;
                signale.note("UpdateChecker: Could not fetch latest release from GitHub's API.");
                signale.debug(`Error: ${err}`);
                const message = err && typeof err === "object" && "message" in err ? err.message : undefined;
                settle({ status: "failed", error: String(message ? message : err) });
            };
            const req = https.get(options, (res) => {
                if (res.statusCode !== 200) {
                    res.resume();
                    fail(new Error(`GitHub API returned HTTP ${res.statusCode}`));
                    return;
                }
                const chunks: Buffer[] = [];
                let size = 0;
                res.on("data", (chunk) => {
                    size += chunk.length;
                    if (size > 1024 * 1024) {
                        req.destroy(new Error("GitHub API response too large"));
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on("error", fail);
                res.on("end", () => {
                    try {
                        const release = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
                        if (typeof release.tag_name !== "string" || !/^v?\d+\.\d+\.\d+$/.test(release.tag_name)) {
                            throw new Error("GitHub release has no valid version tag");
                        }
                        const releaseUrl = new URL(release.html_url);
                        if (
                            releaseUrl.protocol !== "https:" ||
                            releaseUrl.host !== "github.com" ||
                            !releaseUrl.pathname.startsWith(`/${UPDATE_REPOSITORY}/releases/`)
                        ) {
                            throw new Error("GitHub release URL is outside the configured repository");
                        }
                        const status = compareUpdateStatus(current, release.tag_name);
                        if (status === "latest") signale.info("UpdateChecker: Running latest version.");
                        else if (status === "dev") {
                            signale.info("UpdateChecker: Running an unreleased, development version.");
                        } else {
                            signale.info(`UpdateChecker: New version ${release.tag_name} available.`);
                        }
                        settle({ status, tag: release.tag_name, url: releaseUrl.href });
                    } catch (err) {
                        fail(err);
                    }
                });
            });
            req.on("timeout", () => req.destroy(new Error("GitHub API request timed out")));
            deadline = setTimeout(() => req.destroy(new Error("GitHub API request timed out")), 5000);
            deadline.unref();
            req.on("error", fail);
        });
    };
    invoke("update", "checkForUpdate", createCachedUpdateCheck(fetchUpdate));
}
