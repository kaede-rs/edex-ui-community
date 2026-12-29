// Loopback side channel for readFileBytes: RPC is JSON-only (32MiB cap) but the PDF reader
// needs up to 256MiB raw. Bridge validates capability + cap, registers the path, returns an
// opaque marker; adapter fetches once into a Uint8Array for pdf.js. Security: loopback bind,
// random port, per-launch token, 256-bit single-use id, 60s expiry; dev+ino+nlink re-checked
// on the opened handle at serve time so a swapped path (or a hardlink name gained after the
// read confirmation) cannot redirect; CORS reflects only views://, never "*".
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

interface FileBytesMarker {
    __edexBytesUrl: string;
    byteLength: number;
}

interface FileIdentity {
    dev: number;
    ino: number;
    // Name count the read confirmation approved: a hardlink name
    // gained after registration refuses serving, like the read
    // path's post-dialog re-check.
    nlink: number;
}

interface PendingFile {
    path: string;
    maxBytes: number;
    expiresAt: number;
    identity: FileIdentity;
}

const pending = new Map<string, PendingFile>();
// Same cap rationale as media below: the 60s TTL at invoke rate
// would otherwise hold thousands of entries; a PDF open uses one
// at a time, so 256 is far above legitimate use.
const MAX_PENDING_FILES = 256;

// Evict soonest-expiring (least recently registered/fetched)
// entries until the map is below cap; expired entries are the
// caller's sweep before this runs.
function evictSoonestExpiring<T extends { expiresAt: number }>(map: Map<string, T>, cap: number): void {
    while (map.size >= cap) {
        let oldestId: string | null = null;
        let oldestExpiry = Infinity;
        for (const [id, entry] of map) {
            if (entry.expiresAt < oldestExpiry) {
                oldestExpiry = entry.expiresAt;
                oldestId = id;
            }
        }
        if (oldestId === null) break;
        map.delete(oldestId);
    }
}

// Media preview: views:// cannot use the absolute fs path as src (resolves inside the bundle).
// Multi-fetch (probe/seek/re-request), so entries live longer and support Range. Same
// capability check as readFileBytes; content types restricted to image/audio/video.
interface MediaFile {
    path: string;
    contentType: string;
    expiresAt: number;
    identity: FileIdentity;
}

const media = new Map<string, MediaFile>();
const MEDIA_TTL_MS = 30 * 60_000;
// Entry cap: the 30min sliding TTL at the 60/s method rate would
// otherwise hold ~100k entries. A preview modal uses one entry at
// a time, so 256 is far above legitimate use; at the cap the
// soonest-expiring (least recently fetched) entry is evicted.
const MAX_MEDIA_FILES = 256;
let server: ReturnType<typeof Bun.serve> | null = null;
let token = "";
// User fonts under /fonts/<token>/<name>: views:// resolves the absolute fontsDir inside the
// bundle and 404s. getPaths hands the renderer this base URL as fontsDir (only use: font URLs).
let fontsDir = "";

function tokenMatches(candidate: string | null): boolean {
    if (!candidate) return false;
    // Byte length, not char length: a multibyte candidate with the
    // token's char count made timingSafeEqual throw instead of 404.
    const candidateBytes = Buffer.from(candidate);
    const tokenBytes = Buffer.from(token);
    if (candidateBytes.length !== tokenBytes.length) return false;
    return crypto.timingSafeEqual(candidateBytes, tokenBytes);
}

// Every response, errors included: nosniff stops a browser
// sniffing served bytes into HTML, and the CSP/sandbox pair
// makes a direct navigation to a leaked URL inert. Neither
// affects fetch/img/video/font subresource loads, which ignore
// response CSP and read the declared type.
const SECURITY_HEADERS: Record<string, string> = {
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
};

function textResponse(body: string, status: number, extra: Record<string, string> = {}): Response {
    return new Response(body, { status, headers: { ...SECURITY_HEADERS, ...extra } });
}

// CORS for the app page only: reflect a views:// Origin, omit otherwise (media no-cors and the
// token check unaffected; app-page fetch/font loads keep working, other origins cannot read).
function corsHeaders(req: Request): Record<string, string> {
    const origin = req.headers.get("origin");
    if (origin && origin.startsWith("views://")) {
        return { "access-control-allow-origin": origin, vary: "Origin" };
    }
    return {};
}

function identityMatches(stat: fs.Stats, identity: FileIdentity): boolean {
    return stat.dev === identity.dev && stat.ino === identity.ino && stat.nlink === identity.nlink;
}

interface OpenedFile {
    handle: fs.promises.FileHandle;
    stat: fs.Stats;
}

// Open first, then stat the handle: stat(path) followed by
// Bun.file(path) re-resolves the name, so a swap between the two
// served a different inode than the identity check approved.
// The handle pins the checked inode for the whole response.
async function openChecked(filePath: string, identity?: FileIdentity): Promise<OpenedFile | null> {
    // O_NONBLOCK like bridge/fs: a FIFO swapped in after registration
    // must not block the open (libuv thread) waiting for a writer;
    // fstat below refuses non-regular files. Constant absent on win32.
    const handle = await fs.promises
        .open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0))
        .catch(() => null);
    if (!handle) return null;
    const stat = await handle.stat().catch(() => null);
    if (!stat || !stat.isFile() || (identity && !identityMatches(stat, identity))) {
        await handle.close().catch(() => {});
        return null;
    }
    return { handle, stat };
}

// Stream [start, end) from the checked handle in bounded chunks
// (a 256MiB PDF must not buffer in main). Positioned reads keep
// Range slices exact; the handle closes on completion, error or
// client cancel, so a dropped fetch cannot leak the fd.
function streamHandle(handle: fs.promises.FileHandle, start: number, end: number): ReadableStream<Uint8Array> {
    let position = start;
    let closed = false;
    const close = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        await handle.close().catch(() => {});
    };
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            if (position >= end) {
                await close();
                controller.close();
                return;
            }
            const chunk = new Uint8Array(Math.min(512 * 1024, end - position));
            try {
                const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
                if (bytesRead === 0) {
                    // Truncated after stat: end short rather than
                    // hang; content-length mismatch fails the fetch.
                    await close();
                    controller.close();
                    return;
                }
                position += bytesRead;
                controller.enqueue(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
            } catch (err) {
                await close();
                controller.error(err);
            }
        },
        async cancel() {
            await close();
        },
    });
}

// HEAD gets the GET headers (content-length included) with no
// body and no stream: Bun strips a HEAD body but drops the
// length to chunked, and streaming would burn the fd for bytes
// nobody reads.
async function streamResponse(
    req: Request,
    opened: OpenedFile,
    start: number,
    end: number,
    headers: Record<string, string>,
    status = 200
): Promise<Response> {
    if (req.method === "HEAD") {
        await opened.handle.close().catch(() => {});
        return new Response(null, { status, headers });
    }
    return new Response(streamHandle(opened.handle, start, end), { status, headers });
}

function ensureServer(): number {
    if (server) {
        // TCP server (port: 0 below), never a unix socket, so
        // port is always bound; narrow for the type.
        if (server.port === undefined) throw new Error("file bytes server has no port");
        return server.port;
    }
    token = crypto.randomBytes(32).toString("hex");
    server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
            // Read-only side channel: a POST/PUT must not be
            // served as a GET (it would consume single-use bytes).
            if (req.method !== "GET" && req.method !== "HEAD") {
                return textResponse("method not allowed", 405, { allow: "GET, HEAD" });
            }
            const url = new URL(req.url);
            const fontMatch = /^\/fonts\/([0-9a-f]{64})\/([A-Za-z0-9._-]+\.woff2)$/.exec(url.pathname);
            if (fontMatch) {
                if (!tokenMatches(fontMatch[1] as string) || !fontsDir) {
                    return textResponse("not found", 404);
                }
                const fontPath = path.join(fontsDir, fontMatch[2] as string);
                // A symlink swapped into the fonts dir must not
                // serve files outside it. realpath-then-open alone
                // races: a swap between the two redirects the open.
                // Pin like the bytes/media routes — stat the
                // resolved path, open, and require the handle's
                // dev/ino to match — then re-resolve: a swap
                // between realpath and stat makes the stat follow
                // the new target, so only the second resolution
                // proving the pinned inode still resolves inside
                // the fonts dir closes the window.
                const real = await fs.promises.realpath(fontPath).catch(() => null);
                const realDir = await fs.promises.realpath(fontsDir).catch(() => null);
                if (!real || !realDir || path.dirname(real) !== realDir) {
                    return textResponse("not found", 404);
                }
                const resolvedStat = await fs.promises.stat(real).catch(() => null);
                if (!resolvedStat) return textResponse("not found", 404);
                const opened = await openChecked(real, {
                    dev: resolvedStat.dev,
                    ino: resolvedStat.ino,
                    nlink: resolvedStat.nlink,
                });
                if (!opened) return textResponse("not found", 404);
                const reverified = await fs.promises.realpath(fontPath).catch(() => null);
                const reverifiedStat = reverified ? await fs.promises.stat(reverified).catch(() => null) : null;
                if (
                    !reverified ||
                    path.dirname(reverified) !== realDir ||
                    !reverifiedStat ||
                    reverifiedStat.dev !== opened.stat.dev ||
                    reverifiedStat.ino !== opened.stat.ino
                ) {
                    await opened.handle.close().catch(() => {});
                    return textResponse("not found", 404);
                }
                return streamResponse(req, opened, 0, opened.stat.size, {
                    ...SECURITY_HEADERS,
                    "content-type": "font/woff2",
                    "content-length": String(opened.stat.size),
                    ...corsHeaders(req),
                });
            }
            const mediaMatch = /^\/media\/([0-9a-f]{64})$/.exec(url.pathname);
            if (mediaMatch) {
                if (!tokenMatches(url.searchParams.get("t"))) {
                    return textResponse("not found", 404);
                }
                const entry = media.get(mediaMatch[1] as string);
                if (!entry || entry.expiresAt < Date.now()) {
                    media.delete(mediaMatch[1] as string);
                    return textResponse("gone", 410);
                }
                const opened = await openChecked(entry.path, entry.identity);
                if (!opened) {
                    return textResponse("gone", 410);
                }
                const stat = opened.stat;
                // Sliding expiry: a long video paused past the TTL
                // must still seek/resume; each successful fetch
                // renews the entry.
                entry.expiresAt = Date.now() + MEDIA_TTL_MS;
                const headers: Record<string, string> = {
                    ...SECURITY_HEADERS,
                    "content-type": entry.contentType,
                    "accept-ranges": "bytes",
                    ...corsHeaders(req),
                };
                const range = req.headers.get("range");
                const rangeMatch = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
                if (rangeMatch && (rangeMatch[1] !== "" || rangeMatch[2] !== "")) {
                    let start: number;
                    let end: number;
                    if (rangeMatch[1] === "") {
                        // Suffix range: last N bytes.
                        const suffix = Number(rangeMatch[2]);
                        start = Math.max(0, stat.size - suffix);
                        end = stat.size - 1;
                    } else {
                        start = Number(rangeMatch[1]);
                        end = rangeMatch[2] === "" ? stat.size - 1 : Math.min(Number(rangeMatch[2]), stat.size - 1);
                    }
                    if (start > end || start >= stat.size) {
                        await opened.handle.close().catch(() => {});
                        return textResponse("range not satisfiable", 416, {
                            "content-range": `bytes */${stat.size}`,
                        });
                    }
                    headers["content-range"] = `bytes ${start}-${end}/${stat.size}`;
                    headers["content-length"] = String(end - start + 1);
                    return streamResponse(req, opened, start, end + 1, headers, 206);
                }
                headers["content-length"] = String(stat.size);
                return streamResponse(req, opened, 0, stat.size, headers);
            }
            const match = /^\/bytes\/([0-9a-f]{64})$/.exec(url.pathname);
            if (!match || !tokenMatches(url.searchParams.get("t"))) {
                return textResponse("not found", 404);
            }
            const entry = pending.get(match[1] as string);
            // Single-use: a GET consumes even on failure. HEAD
            // only probes (headers, no body) and leaves the entry
            // for the real fetch; the URL holder could GET anyway,
            // so the probe reveals nothing new.
            if (req.method !== "HEAD") pending.delete(match[1] as string);
            if (!entry || entry.expiresAt < Date.now()) {
                return textResponse("gone", 410);
            }
            const opened = await openChecked(entry.path, entry.identity);
            if (!opened || opened.stat.size > entry.maxBytes) {
                await opened?.handle.close().catch(() => {});
                return textResponse("gone", 410);
            }
            // attachment: fetch() reads the body regardless; a
            // browser navigating here downloads instead of
            // rendering the bytes as a document.
            return streamResponse(req, opened, 0, opened.stat.size, {
                ...SECURITY_HEADERS,
                "content-type": "application/octet-stream",
                "content-disposition": "attachment",
                "content-length": String(opened.stat.size),
                ...corsHeaders(req),
            });
        },
    });
    if (server.port === undefined) throw new Error("file bytes server has no port");
    return server.port;
}

// Register a validated file for one fetch. byteLength is the
// size the handler already stat-checked.
export function registerFileBytes(
    path: string,
    byteLength: number,
    maxBytes: number,
    identity: FileIdentity
): FileBytesMarker {
    const port = ensureServer();
    const now = Date.now();
    for (const [id, entry] of pending) {
        if (entry.expiresAt < now) pending.delete(id);
    }
    evictSoonestExpiring(pending, MAX_PENDING_FILES);
    const id = crypto.randomBytes(32).toString("hex");
    pending.set(id, { path, maxBytes, expiresAt: now + 60_000, identity });
    return {
        __edexBytesUrl: `http://127.0.0.1:${port}/bytes/${id}?t=${token}`,
        byteLength,
    };
}

// Register a validated media file for repeated fetches (preview
// modal lifetime). Returns the URL to use as img/audio/video src.
export function registerMediaFile(path: string, contentType: string, identity: FileIdentity): string {
    const port = ensureServer();
    const now = Date.now();
    for (const [id, entry] of media) {
        if (entry.expiresAt < now) media.delete(id);
    }
    evictSoonestExpiring(media, MAX_MEDIA_FILES);
    const id = crypto.randomBytes(32).toString("hex");
    media.set(id, { path, contentType, expiresAt: now + MEDIA_TTL_MS, identity });
    return `http://127.0.0.1:${port}/media/${id}?t=${token}`;
}

// Base URL the renderer appends "/<font_name>.woff2" to.
export function fontsBaseUrl(dir: string): string {
    fontsDir = dir;
    const port = ensureServer();
    return `http://127.0.0.1:${port}/fonts/${token}`;
}
