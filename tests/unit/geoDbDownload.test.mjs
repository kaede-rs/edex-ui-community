import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { tmpDir as makeTmpDir } from "./fsHelpers.mjs";

const require = createRequire(import.meta.url);
const {
    ensureGeoDb,
    deleteGeoDb,
    pruneExpiredGeoDb,
    extractFileFromTarGz,
    readBodyCapped,
    sha256Hex,
    MAX_DB_AGE_MS,
    REFRESH_INTERVAL_MS,
} = require("../../src/lib/geoDbDownload.ts");

// GeoIP db downloads from MaxMind with the user's own credentials (never redistributed): sha256 verified
// before atomic rename, size-capped while streaming, EULA lifecycle (daily refresh, >30d unrefreshable and
// unknown-age copies deleted/expired).

function tarEntry(name, data, type = "0") {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "utf8");
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    header.write(type, 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
    data.copy(padded);
    return Buffer.concat([header, padded]);
}

function tarGz(entries) {
    return zlib.gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

const DB_BYTES = Buffer.from("fake-mmdb-contents".repeat(100));
const CREDS = { accountId: "123456", licenseKey: "test-license-key" };
const NOW = 1_800_000_000_000;

const tmpDir = () => makeTmpDir("edex-geo-");

function seedDb(dir, downloadedAt) {
    fs.writeFileSync(path.join(dir, "GeoLite2-City.mmdb"), DB_BYTES);
    if (downloadedAt !== null) {
        fs.writeFileSync(
            path.join(dir, "GeoLite2-City.meta.json"),
            JSON.stringify({ downloadedAt, lastCheckedAt: downloadedAt })
        );
    }
}

// Mocked MaxMind: checksum endpoint + tarball endpoint, both
// requiring the exact basic-auth header. No live service is hit.
function fakeFetch({ tarball, checksum, fail = false }) {
    const calls = [];
    const fetchImpl = async (url, opts = {}) => {
        calls.push({ url, auth: opts.headers && opts.headers.Authorization });
        if (fail) throw new Error("network down");
        if (url.includes("suffix=tar.gz.sha256")) {
            return {
                ok: true,
                status: 200,
                arrayBuffer: async () => Buffer.from(`${checksum}  GeoLite2-City.tar.gz\n`),
            };
        }
        return { ok: true, status: 200, arrayBuffer: async () => tarball };
    };
    return { fetchImpl, calls };
}

test("extractFileFromTarGz: finds entry by basename, skips others, rejects missing", async () => {
    const archive = tarGz([
        tarEntry("GeoLite2-City_20260101/LICENSE.txt", Buffer.from("license")),
        tarEntry("GeoLite2-City_20260101/GeoLite2-City.mmdb", DB_BYTES),
    ]);
    assert.deepEqual(await extractFileFromTarGz(archive, "GeoLite2-City.mmdb"), DB_BYTES);
    await assert.rejects(() => extractFileFromTarGz(archive, "GeoLite2-Country.mmdb"), /no GeoLite2-Country/);
});

test("extractFileFromTarGz: pax path override and GNU long name", async () => {
    const paxData = Buffer.from(`30 path=deep/dir/GeoLite2-City.mmdb\n`);
    const pax = tarGz([tarEntry("pax-header", paxData, "x"), tarEntry("ignored.mmdb", DB_BYTES)]);
    assert.deepEqual(await extractFileFromTarGz(pax, "GeoLite2-City.mmdb"), DB_BYTES);

    const longName = Buffer.from("a/very/long/path/GeoLite2-City.mmdb\0");
    const gnu = tarGz([tarEntry("././@LongLink", longName, "L"), tarEntry("truncated.mmdb", DB_BYTES)]);
    assert.deepEqual(await extractFileFromTarGz(gnu, "GeoLite2-City.mmdb"), DB_BYTES);
});

test("ensureGeoDb: downloads from MaxMind with basic auth, verifies sha256, writes meta", async () => {
    const dir = tmpDir();
    const tarball = tarGz([tarEntry("GeoLite2-City/GeoLite2-City.mmdb", DB_BYTES)]);
    const { fetchImpl, calls } = fakeFetch({ tarball, checksum: sha256Hex(tarball) });
    const dbPath = await ensureGeoDb(dir, { ...CREDS, fetchImpl, now: NOW });
    assert.equal(dbPath, path.join(dir, "GeoLite2-City.mmdb"));
    assert.deepEqual(fs.readFileSync(dbPath), DB_BYTES);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "GeoLite2-City.meta.json"), "utf8"));
    assert.deepEqual(meta, { downloadedAt: NOW, lastCheckedAt: NOW });
    assert.equal(calls.length, 2);
    assert.ok(
        calls.every((call) =>
            call.url.startsWith("https://download.maxmind.com/geoip/databases/GeoLite2-City/download")
        )
    );
    const expectedAuth = `Basic ${Buffer.from("123456:test-license-key").toString("base64")}`;
    assert.ok(calls.every((call) => call.auth === expectedAuth));
});

test("ensureGeoDb: no credentials never downloads and explains itself", async () => {
    const dir = tmpDir();
    let called = false;
    const fetchImpl = async () => {
        called = true;
        throw new Error("must not be called");
    };
    await assert.rejects(() => ensureGeoDb(dir, { fetchImpl, now: NOW }), /no MaxMind account ID/);
    assert.equal(called, false);
});

test("ensureGeoDb: fresh copy skips the network entirely (daily refresh cap)", async () => {
    const dir = tmpDir();
    seedDb(dir, NOW - REFRESH_INTERVAL_MS + 1000);
    let called = false;
    const fetchImpl = async () => {
        called = true;
        throw new Error("must not be called");
    };
    const dbPath = await ensureGeoDb(dir, { ...CREDS, fetchImpl, now: NOW });
    assert.deepEqual(fs.readFileSync(dbPath), DB_BYTES);
    assert.equal(called, false);
});

test("ensureGeoDb: checksum mismatch never replaces the cached copy", async () => {
    const dir = tmpDir();
    seedDb(dir, NOW - 2 * REFRESH_INTERVAL_MS);
    const other = tarGz([tarEntry("GeoLite2-City.mmdb", Buffer.from("different-db"))]);
    const { fetchImpl } = fakeFetch({ tarball: other, checksum: sha256Hex(Buffer.from("not-the-tarball")) });
    // Refresh fails but the copy is within 30 days: kept, no throw.
    const dbPath = await ensureGeoDb(dir, { ...CREDS, fetchImpl, now: NOW });
    assert.deepEqual(fs.readFileSync(dbPath), DB_BYTES);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "GeoLite2-City.meta.json"), "utf8"));
    assert.equal(meta.lastCheckedAt, NOW); // no retry until tomorrow
});

test("ensureGeoDb: offline keeps a within-30-days copy, deletes an expired one", async () => {
    const dir = tmpDir();
    seedDb(dir, NOW - 10 * REFRESH_INTERVAL_MS);
    const { fetchImpl } = fakeFetch({ tarball: Buffer.alloc(0), checksum: "", fail: true });
    const dbPath = await ensureGeoDb(dir, { ...CREDS, fetchImpl, now: NOW });
    assert.deepEqual(fs.readFileSync(dbPath), DB_BYTES);

    seedDb(dir, NOW - MAX_DB_AGE_MS - 1);
    await assert.rejects(() => ensureGeoDb(dir, { ...CREDS, fetchImpl, now: NOW }), /network down/);
    assert.equal(fs.existsSync(path.join(dir, "GeoLite2-City.mmdb")), false);
    assert.equal(fs.existsSync(path.join(dir, "GeoLite2-City.meta.json")), false);
});

test("ensureGeoDb: unknown-age legacy copy is expired without credentials", async () => {
    const dir = tmpDir();
    seedDb(dir, null); // old mirror-path copy: no meta
    await assert.rejects(() => ensureGeoDb(dir, { now: NOW }), /no MaxMind account ID/);
    assert.equal(fs.existsSync(path.join(dir, "GeoLite2-City.mmdb")), false);
});

test("pruneExpiredGeoDb / deleteGeoDb: lifecycle cleanup", async () => {
    const dir = tmpDir();
    assert.equal(await pruneExpiredGeoDb(dir, NOW), false); // nothing cached
    seedDb(dir, NOW - 1000);
    assert.equal(await pruneExpiredGeoDb(dir, NOW), false); // fresh: kept
    assert.equal(await pruneExpiredGeoDb(dir, NOW + MAX_DB_AGE_MS + 1), true); // expired: deleted
    assert.equal(fs.existsSync(path.join(dir, "GeoLite2-City.mmdb")), false);

    seedDb(dir, NOW);
    await deleteGeoDb(dir);
    assert.equal(fs.existsSync(path.join(dir, "GeoLite2-City.mmdb")), false);
    assert.equal(fs.existsSync(path.join(dir, "GeoLite2-City.meta.json")), false);
});

test("readBodyCapped: cap aborts while streaming, not after buffering", async () => {
    let cancelled = false;
    const chunk = new Uint8Array(600);
    const response = {
        headers: { get: () => null },
        body: {
            getReader: () => {
                let reads = 0;
                return {
                    read: async () => (++reads <= 5 ? { done: false, value: chunk } : { done: true }),
                    cancel: async () => {
                        cancelled = true;
                    },
                };
            },
        },
    };
    await assert.rejects(() => readBodyCapped(response, 1000), /larger than sanity cap/);
    assert.equal(cancelled, true);

    let declaredCancelled = false;
    const declared = {
        headers: { get: () => "999999" },
        body: {
            cancel: async () => {
                declaredCancelled = true;
            },
        },
        arrayBuffer: async () => Buffer.alloc(0),
    };
    await assert.rejects(() => readBodyCapped(declared, 1000), /larger than sanity cap/);
    assert.equal(declaredCancelled, true, "declared over-cap body is cancelled, not left streaming");
});

test("ensureGeoDb: one deadline signal spans the whole redirect chain", async () => {
    const dir = tmpDir();
    const tarball = tarGz([tarEntry("GeoLite2-City.mmdb", DB_BYTES)]);
    const checksum = sha256Hex(tarball);
    const signals = [];
    let cdnCalls = 0;
    const fetchImpl = async (url, opts = {}) => {
        signals.push(opts.signal);
        if (url.includes("download.maxmind.com")) {
            return {
                ok: false,
                status: 302,
                headers: { get: (name) => (name === "location" ? "https://cdn.example.invalid/file" : null) },
                body: { cancel: async () => {} },
            };
        }
        const body = ++cdnCalls === 1 ? Buffer.from(`${checksum}  GeoLite2-City.tar.gz\n`) : tarball;
        return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => body };
    };
    await ensureGeoDb(dir, { ...CREDS, fetchImpl, now: NOW });
    assert.equal(signals.length, 4);
    assert.ok(signals[0] && signals[0] === signals[1], "checksum redirect hops share one deadline");
    assert.ok(signals[2] && signals[2] === signals[3], "tarball redirect hops share one deadline");
});
