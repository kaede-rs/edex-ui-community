// GeoLite2-City fetch from MaxMind directly (Node builtins): the fork must not redistribute it
// (needs a Commercial Redistribution License), so each user downloads with their own account ID
// + key after opting in (geoIpLookup, default off). Lifecycle:
// attribution in README/NOTICES/settings; refresh at most daily; a >30-day copy that cannot
// refresh is deleted and lookup disables (undated cached copies count as expired); deleting the
// key deletes the DB. Integrity: sha256 from MaxMind's endpoint (same origin: detects corruption,
// not a compromised MaxMind) verified before atomic rename; downloads size-capped while streaming.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { writeFileAtomic } from "./atomicWrite.js";
import { readFileCapped } from "./jsonFile.js";

const DB_NAME = "GeoLite2-City";
// MaxMind documented permalink; basic auth accountId:licenseKey.
// suffix=tar.gz.sha256 returns "<sha256>  GeoLite2-City.tar.gz".
const MAXMIND_DOWNLOAD_URL = `https://download.maxmind.com/geoip/databases/${DB_NAME}/download`;
// The City tarball is ~30MB gzipped / ~70MB raw today; caps are far
// above that so a broken or hostile endpoint cannot exhaust memory.
const MAX_TARBALL_BYTES = 256 * 1024 * 1024;
const MAX_DB_BYTES = 512 * 1024 * 1024;
const MAX_CHECKSUM_BYTES = 4096;
const FETCH_TIMEOUT_MS = 120000;
export const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const MAX_DB_AGE_MS = 30 * REFRESH_INTERVAL_MS;

// Extract one regular file (by basename) from a .tar.gz buffer; other entries skipped by size so
// archive paths never reach disk. Handles ustar prefix, pax path= and GNU long names. Async
// gunzip: the sync form blocked the main process ~225ms on the ~70MB tar.
export async function extractFileFromTarGz(tarGz: Buffer, wantedBasename: string): Promise<Buffer> {
    const tar = await new Promise<Buffer>((resolve, reject) => {
        zlib.gunzip(tarGz, { maxOutputLength: MAX_DB_BYTES + 1024 * 1024 }, (err, out) =>
            err ? reject(err) : resolve(out)
        );
    });
    let offset = 0;
    let longName: string | null = null;
    while (offset + 512 <= tar.length) {
        const header = tar.subarray(offset, offset + 512);
        if (header.every((byte) => byte === 0)) break; // end-of-archive blocks
        const size = parseTarSize(header);
        const type = String.fromCharCode(header[156] ?? 0);
        const dataStart = offset + 512;
        const data = tar.subarray(dataStart, dataStart + size);
        if (data.length < size) throw new Error("geo DB tarball truncated");
        offset = dataStart + Math.ceil(size / 512) * 512;
        if (type === "L") {
            longName = data.toString("utf8").replace(/\0.*$/s, "");
            continue;
        }
        if (type === "x") {
            const pax = data.toString("utf8");
            const match = pax.match(/ path=([^\n]+)\n/);
            if (match) longName = match[1] ?? null;
            continue;
        }
        const name = longName || tarEntryName(header);
        longName = null;
        if ((type === "0" || type === "\0") && path.posix.basename(name) === wantedBasename) {
            if (size > MAX_DB_BYTES) throw new Error("geo DB larger than sanity cap");
            // View into the tar buffer, not a copy: the caller
            // hashes/writes it and drops both buffers together.
            return Buffer.from(data.buffer, data.byteOffset, data.length);
        }
    }
    throw new Error(`geo DB tarball has no ${wantedBasename} entry`);
}

function parseTarSize(header: Buffer): number {
    // GNU base-256 size encoding sets the high bit of the first byte.
    if ((header[124] ?? 0) & 0x80) {
        let size = (header[124] ?? 0) & 0x7f;
        for (let i = 125; i < 136; i++) size = size * 256 + (header[i] ?? 0);
        return size;
    }
    const octal = header.subarray(124, 136).toString("ascii").replace(/[\0 ]/g, "");
    const size = octal === "" ? 0 : parseInt(octal, 8);
    if (!Number.isFinite(size) || size < 0) throw new Error("geo DB tarball has a corrupt size field");
    return size;
}

function tarEntryName(header: Buffer): string {
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
    return prefix ? `${prefix}/${name}` : name;
}

// Test seam: production hashes chunked (below); tests build
// checksum fixtures with the one-shot form.
export function sha256Hex(buffer: Buffer): string {
    return crypto.createHash("sha256").update(buffer).digest("hex");
}

// Chunked hash for the ~30MB tarball / ~70MB DB: one update()
// over either blocks main for tens of ms; yielding between
// 4MiB slices keeps each block in single-digit ms.
async function sha256HexChunked(buffer: Buffer): Promise<string> {
    const hash = crypto.createHash("sha256");
    const CHUNK = 4 * 1024 * 1024;
    for (let offset = 0; offset < buffer.length; offset += CHUNK) {
        hash.update(buffer.subarray(offset, offset + CHUNK));
        if (offset + CHUNK < buffer.length) await new Promise((resolve) => setImmediate(resolve));
    }
    return hash.digest("hex");
}

function dbPathFor(cacheDir: string): string {
    return path.join(cacheDir, `${DB_NAME}.mmdb`);
}

function metaPathFor(cacheDir: string): string {
    return path.join(cacheDir, `${DB_NAME}.meta.json`);
}

// Tarball sha256 of the downloaded copy, kept beside the meta: the
// daily check compares it against MaxMind's checksum endpoint and
// skips the ~30MB tarball when the release is unchanged.
function checksumPathFor(cacheDir: string): string {
    return path.join(cacheDir, `${DB_NAME}.sha256`);
}

// Sha256 of the extracted DB itself, beside the tarball checksum:
// the checksum-match skip re-verifies the copy on disk against it
// before extending downloadedAt, so a locally corrupted DB cannot
// renew its own age clock. Absent on pre-existing copies; those
// re-download once to establish it.
function dbChecksumPathFor(cacheDir: string): string {
    return path.join(cacheDir, `${DB_NAME}.mmdb.sha256`);
}

async function readStoredChecksum(cacheDir: string): Promise<string | null> {
    try {
        const text = (await readFileCapped(checksumPathFor(cacheDir), MAX_CHECKSUM_BYTES)).toString("utf8");
        const checksum = text.trim().toLowerCase();
        return /^[0-9a-f]{64}$/.test(checksum) ? checksum : null;
    } catch {
        return null;
    }
}

// Download bookkeeping: when the DB was fetched and when a refresh
// was last checked. Missing/corrupt meta means "age unknown",
// which the EULA lifecycle treats as expired.
interface GeoDbMeta {
    downloadedAt: number;
    lastCheckedAt: number;
}

async function readMeta(cacheDir: string, now: number = Date.now()): Promise<GeoDbMeta | null> {
    try {
        const parsed = JSON.parse(
            (await readFileCapped(metaPathFor(cacheDir), MAX_CHECKSUM_BYTES)).toString("utf8")
        ) as {
            downloadedAt?: unknown;
            lastCheckedAt?: unknown;
        };
        if (typeof parsed.downloadedAt !== "number" || !Number.isFinite(parsed.downloadedAt)) return null;
        const lastCheckedAt =
            typeof parsed.lastCheckedAt === "number" && Number.isFinite(parsed.lastCheckedAt)
                ? parsed.lastCheckedAt
                : parsed.downloadedAt;
        // Future-dated meta (clock skew, hand-edited file) would
        // read as fresh until that date + 30 days, defeating the
        // EULA expiry. Treat it as unknown age, like corrupt meta.
        if (parsed.downloadedAt > now || lastCheckedAt > now) return null;
        return { downloadedAt: parsed.downloadedAt, lastCheckedAt };
    } catch {
        return null;
    }
}

async function writeMeta(cacheDir: string, meta: GeoDbMeta): Promise<void> {
    await fs.promises.mkdir(cacheDir, { recursive: true });
    await writeFileAtomic(metaPathFor(cacheDir), Buffer.from(JSON.stringify(meta)));
}

// Meta is bookkeeping beside a usable DB: a failed meta write
// (full disk, planted directory) must not reject an ensure that
// already has the database. The next ensure re-checks instead.
async function writeMetaBestEffort(cacheDir: string, meta: GeoDbMeta): Promise<void> {
    try {
        await writeMeta(cacheDir, meta);
    } catch {
        // See above: DB path still returns.
    }
}

// Hash the DB on disk (streamed: ~70MB must not buffer whole).
// False on any read failure, size drift, or hash mismatch.
async function dbIntact(cacheDir: string): Promise<boolean> {
    let expected: string;
    try {
        expected = (await readFileCapped(dbChecksumPathFor(cacheDir), MAX_CHECKSUM_BYTES))
            .toString("utf8")
            .trim()
            .toLowerCase();
    } catch {
        return false;
    }
    if (!/^[0-9a-f]{64}$/.test(expected)) return false;
    try {
        const handle = await fs.promises.open(
            dbPathFor(cacheDir),
            fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0)
        );
        try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.size === 0 || stat.size > MAX_DB_BYTES) return false;
            const hash = crypto.createHash("sha256");
            for await (const chunk of handle.createReadStream()) hash.update(chunk as Buffer);
            return hash.digest("hex") === expected;
        } finally {
            await handle.close().catch(() => {});
        }
    } catch {
        return false;
    }
}

// Geo operations on one cacheDir serialize on a per-directory
// chain: credential removal fires deleteGeoDb without awaiting it
// (settings save already landed), and an ensureGeoDb racing it
// could re-download after the delete (DB kept without a license)
// or have its fresh copy deleted under it. Queue order is call
// order, so the later operation's outcome is the final state.
const geoOpChains = new Map<string, Promise<unknown>>();

function enqueueGeoOp<T>(cacheDir: string, op: () => Promise<T>): Promise<T> {
    const previous = geoOpChains.get(cacheDir) ?? Promise.resolve();
    const run = previous.then(op, op);
    // The chain itself never rejects, and drops its entry once
    // drained so the map stays bounded by in-flight directories.
    const settled = run.then(
        () => undefined,
        () => undefined
    );
    geoOpChains.set(cacheDir, settled);
    void settled.then(() => {
        if (geoOpChains.get(cacheDir) === settled) geoOpChains.delete(cacheDir);
    });
    return run;
}

// Delete the cached database and its metadata. Used when the
// license key is removed and when a stale copy cannot refresh.
export function deleteGeoDb(cacheDir: string): Promise<void> {
    return enqueueGeoOp(cacheDir, () => deleteGeoDbFiles(cacheDir));
}

async function deleteGeoDbFiles(cacheDir: string): Promise<void> {
    await fs.promises.rm(dbPathFor(cacheDir), { force: true });
    await fs.promises.rm(metaPathFor(cacheDir), { force: true });
    await fs.promises.rm(checksumPathFor(cacheDir), { force: true });
    await fs.promises.rm(dbChecksumPathFor(cacheDir), { force: true });
}

// Read a body with a hard cap enforced while streaming: exceeding it cancels the transfer
// instead of buffering first. Falls back to arrayBuffer() without a web-stream body (tests).
export async function readBodyCapped(response: Response, maxBytes: number): Promise<Buffer> {
    const declared = Number(response.headers?.get?.("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
        // Cancel before throwing: an unconsumed body pins the
        // connection (and the transfer) until timeout/GC.
        await response.body?.cancel().catch(() => {});
        throw new Error("geo DB download larger than sanity cap");
    }
    if (!response.body || typeof response.body.getReader !== "function") {
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length > maxBytes) throw new Error("geo DB download larger than sanity cap");
        return buffer;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error("geo DB download larger than sanity cap");
        }
        // Reader chunks are fresh per read; Buffer.concat below
        // is the one copy, no per-chunk Buffer.from on top.
        chunks.push(value);
    }
    return Buffer.concat(chunks, total);
}

function basicAuth(accountId: string, licenseKey: string): string {
    return `Basic ${Buffer.from(`${accountId}:${licenseKey}`, "utf8").toString("base64")}`;
}

// Fetch with manual redirects: Authorization must not follow a
// cross-origin redirect (MaxMind redirects to a signed CDN URL; the
// credential belongs to download.maxmind.com only). Same-origin
// redirects keep it. Redirect targets must stay https.
async function fetchWithAuthRedirect(
    fetchImpl: typeof fetch,
    url: string,
    headers: Record<string, string>
): Promise<Response> {
    let current = url;
    let currentHeaders = headers;
    // One deadline for the whole redirect chain (and the body
    // read that follows): a per-hop timeout let a slow chain
    // stretch to 6x FETCH_TIMEOUT_MS.
    const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    for (let hop = 0; hop <= 5; hop++) {
        const response = await fetchImpl(current, {
            headers: currentHeaders,
            redirect: "manual",
            signal,
        });
        if (response.status < 300 || response.status >= 400) return response;
        const location = response.headers?.get?.("location");
        if (!location) return response;
        const next = new URL(location, current);
        // Release the redirect response body before the next hop:
        // an unconsumed body pins the connection (and its buffers)
        // until GC/timeout.
        await response.body?.cancel().catch(() => {});
        if (next.protocol !== "https:") throw new Error("geo DB download redirected off https");
        if (next.origin !== new URL(current).origin) {
            const { Authorization: _dropped, ...rest } = currentHeaders;
            currentHeaders = rest;
        }
        current = next.href;
    }
    throw new Error("geo DB download redirected too many times");
}

// Ensure a fresh-enough GeoLite2-City DB in cacheDir, downloading with the user's credentials
// when missing/due (at most daily). Throws when none usable: no credentials, download failure
// with no copy, or >30-day copy whose refresh failed (deleted first, EULA lifecycle).
interface EnsureGeoDbOptions {
    accountId?: string | undefined;
    licenseKey?: string | undefined;
    fetchImpl?: typeof fetch;
    downloadUrl?: string;
    now?: number;
}

export function ensureGeoDb(cacheDir: string, opts: EnsureGeoDbOptions = {}): Promise<string> {
    return enqueueGeoOp(cacheDir, () => ensureGeoDbNow(cacheDir, opts));
}

async function ensureGeoDbNow(cacheDir: string, opts: EnsureGeoDbOptions = {}): Promise<string> {
    const fetchImpl = opts.fetchImpl || fetch;
    const downloadUrl = opts.downloadUrl || MAXMIND_DOWNLOAD_URL;
    const now = opts.now ?? Date.now();
    const dbPath = dbPathFor(cacheDir);
    const hasDb = await fs.promises
        .stat(dbPath)
        .then((stat) => stat.isFile())
        .catch(() => false);
    const meta = hasDb ? await readMeta(cacheDir, now) : null;
    const ageMs = meta ? now - meta.downloadedAt : Infinity;

    if (!opts.accountId || !opts.licenseKey) {
        // No credentials: never download, and never silently keep
        // using a copy we cannot refresh (undated copies count as
        // expired).
        if (hasDb && ageMs > MAX_DB_AGE_MS) await deleteGeoDbFiles(cacheDir);
        throw new Error(
            "GeoIP is enabled but no MaxMind account ID / license key is configured; " +
                "add them in Settings (geoIpLookup) or disable GeoIP"
        );
    }

    if (hasDb && meta && now - meta.lastCheckedAt < REFRESH_INTERVAL_MS && ageMs <= MAX_DB_AGE_MS) {
        return dbPath; // checked within a day and not expired
    }

    const headers = { Authorization: basicAuth(opts.accountId, opts.licenseKey) };
    // Set once the new DB has replaced the old one: a later
    // sidecar/meta failure must not delete the fresh copy as
    // "expired and unrefreshable" in the catch below.
    let replaced = false;
    try {
        const checksumResponse = await fetchWithAuthRedirect(fetchImpl, `${downloadUrl}?suffix=tar.gz.sha256`, headers);
        if (!checksumResponse.ok) {
            await checksumResponse.body?.cancel().catch(() => {});
            throw new Error(`geo DB checksum fetch failed: HTTP ${checksumResponse.status}`);
        }
        const checksumText = (await readBodyCapped(checksumResponse, MAX_CHECKSUM_BYTES)).toString("utf8");
        const remoteChecksum = (checksumText.trim().split(/\s+/)[0] || "").toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(remoteChecksum)) throw new Error("geo DB checksum from MaxMind is malformed");
        if (hasDb && meta && (await readStoredChecksum(cacheDir)) === remoteChecksum && (await dbIntact(cacheDir))) {
            // Same release as the copy on disk and the copy itself
            // verifies: confirmed current, so the age clock restarts
            // without re-downloading the tarball. A corrupt/legacy
            // copy falls through and re-downloads instead.
            await writeMetaBestEffort(cacheDir, { downloadedAt: now, lastCheckedAt: now });
            return dbPath;
        }

        const response = await fetchWithAuthRedirect(fetchImpl, `${downloadUrl}?suffix=tar.gz`, headers);
        if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`geo DB download failed: HTTP ${response.status}`);
        }
        const tarGz = await readBodyCapped(response, MAX_TARBALL_BYTES);
        if ((await sha256HexChunked(tarGz)) !== remoteChecksum) {
            throw new Error("geo DB checksum mismatch after download; keeping previous copy");
        }
        const db = await extractFileFromTarGz(tarGz, `${DB_NAME}.mmdb`);
        await fs.promises.mkdir(cacheDir, { recursive: true });
        // Temp + fdatasync + rename: a crash mid-write never leaves a
        // truncated database where the reader expects a valid one.
        await writeFileAtomic(dbPath, db);
        replaced = true;
        await writeFileAtomic(checksumPathFor(cacheDir), Buffer.from(remoteChecksum));
        await writeFileAtomic(dbChecksumPathFor(cacheDir), Buffer.from(await sha256HexChunked(db)));
        await writeMetaBestEffort(cacheDir, { downloadedAt: now, lastCheckedAt: now });
        return dbPath;
    } catch (err) {
        if (replaced) {
            // The fresh DB is on disk; only its bookkeeping
            // failed. Keep it and stamp meta best-effort so the
            // next ensure does not treat it as undated/expired.
            await writeMetaBestEffort(cacheDir, { downloadedAt: now, lastCheckedAt: now });
            return dbPath;
        }
        if (hasDb && ageMs <= MAX_DB_AGE_MS) {
            // Refresh failed but the copy is within its 30 days:
            // keep using it, and do not retry until tomorrow.
            if (meta) await writeMetaBestEffort(cacheDir, { downloadedAt: meta.downloadedAt, lastCheckedAt: now });
            return dbPath;
        }
        if (hasDb) await deleteGeoDbFiles(cacheDir); // expired and unrefreshable
        throw err;
    }
}

// Delete a cached copy that is past the 30-day EULA window (or of
// unknown age). Called when
// GeoIP cannot refresh: disabled, or enabled without credentials.
export function pruneExpiredGeoDb(cacheDir: string, now: number = Date.now()): Promise<boolean> {
    return enqueueGeoOp(cacheDir, () => pruneExpiredGeoDbNow(cacheDir, now));
}

async function pruneExpiredGeoDbNow(cacheDir: string, now: number): Promise<boolean> {
    const hasDb = await fs.promises
        .stat(dbPathFor(cacheDir))
        .then((stat) => stat.isFile())
        .catch(() => false);
    if (!hasDb) return false;
    const meta = await readMeta(cacheDir, now);
    if (meta && now - meta.downloadedAt <= MAX_DB_AGE_MS) return false;
    await deleteGeoDbFiles(cacheDir);
    return true;
}
