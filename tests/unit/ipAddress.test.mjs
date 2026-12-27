import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { isPublicIp } = require("../../src/lib/ipAddress.ts");

test("public IPv4 accepted", () => {
    assert.equal(isPublicIp("8.8.8.8"), true);
    assert.equal(isPublicIp("1.1.1.1"), true);
});

test("private / loopback / CGNAT IPv4 rejected quietly", () => {
    for (const ip of [
        "10.0.0.1",
        "172.16.0.1",
        "172.31.255.1",
        "192.168.1.1",
        "127.0.0.1",
        "169.254.1.1",
        "100.64.0.1",
        "0.0.0.0",
        "224.0.0.1",
    ]) {
        assert.equal(isPublicIp(ip), false, ip);
    }
    assert.equal(isPublicIp("172.32.0.1"), true);
    assert.equal(isPublicIp("100.128.0.1"), true);
});

test("public IPv6 accepted (external-IP service can return v6)", () => {
    assert.equal(isPublicIp("2606:4700:4700::1111"), true);
    assert.equal(isPublicIp("2001:db8::1"), true);
});

test("private / link-local / loopback IPv6 rejected", () => {
    for (const ip of ["::1", "::", "fe80::1", "febf::1", "fc00::1", "fd12:3456::1", "ff02::1"]) {
        assert.equal(isPublicIp(ip), false, ip);
    }
});

test("IPv4-mapped IPv6 classified by embedded address", () => {
    assert.equal(isPublicIp("::ffff:8.8.8.8"), true);
    assert.equal(isPublicIp("::ffff:192.168.0.1"), false);
});

test("garbage rejected", () => {
    for (const ip of ["", "not-an-ip", "999.1.1.1", "1.2.3", null, undefined, 42, {}]) {
        assert.equal(isPublicIp(ip), false, String(ip));
    }
});

test("isPublicIp: hex IPv4-mapped forms classify by the embedded address", () => {
    for (const ip of [
        "::ffff:7f00:1",
        "::ffff:7f00:0001",
        "0:0:0:0:0:ffff:7f00:1",
        "::ffff:a00:1",
        "::ffff:c0a8:101",
    ]) {
        assert.equal(isPublicIp(ip), false, ip);
    }
    assert.equal(isPublicIp("::ffff:808:808"), true, "8.8.8.8 in hex mapped form is public");
    assert.equal(isPublicIp("::ffff:8.8.8.8"), true);
});
