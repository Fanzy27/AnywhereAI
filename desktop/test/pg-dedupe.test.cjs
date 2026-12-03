"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { dedupeEmbeddedPgLibs } = require("../scripts/pg-dedupe.cjs");

test("dedupeEmbeddedPgLibs symlinks identical dylibs/so to longest versioned name and is idempotent", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aa-pg-dedupe-"));
  try {
    const libDir = path.join(root, "@embedded-postgres", "darwin-arm64", "native", "lib");
    fs.mkdirSync(libDir, { recursive: true });

    const icuBytes = Buffer.from("fake-icu-data-payload-0123456789".repeat(32));
    const sslBytes = Buffer.from("fake-ssl-data-payload-abcdefghij".repeat(16));
    const uniqueBytes = Buffer.from("unique-lib-payload");
    const nonLibBytes = Buffer.from("fake-icu-data-payload-0123456789".repeat(32));

    fs.writeFileSync(path.join(libDir, "libicudata.68.2.dylib"), icuBytes);
    fs.writeFileSync(path.join(libDir, "libicudata.68.dylib"), icuBytes);
    fs.writeFileSync(path.join(libDir, "libicudata.dylib"), icuBytes);

    fs.writeFileSync(path.join(libDir, "libssl.so.3"), sslBytes);
    fs.writeFileSync(path.join(libDir, "libssl.so"), sslBytes);

    fs.writeFileSync(path.join(libDir, "libunique.1.dylib"), uniqueBytes);
    // Same bytes as icuBytes, but not a shared library extension — must not be touched
    fs.writeFileSync(path.join(libDir, "README.txt"), nonLibBytes);

    const first = dedupeEmbeddedPgLibs(root, { platform: "darwin" });
    assert.equal(first.dirsScanned, 1);
    assert.equal(first.linked, 3);
    assert.equal(first.savedBytes, icuBytes.length * 2 + sslBytes.length);

    assert.equal(fs.lstatSync(path.join(libDir, "libicudata.68.2.dylib")).isFile(), true);
    assert.equal(fs.lstatSync(path.join(libDir, "libicudata.68.dylib")).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(path.join(libDir, "libicudata.68.dylib")), "libicudata.68.2.dylib");
    assert.equal(fs.lstatSync(path.join(libDir, "libicudata.dylib")).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(path.join(libDir, "libicudata.dylib")), "libicudata.68.2.dylib");

    assert.equal(fs.lstatSync(path.join(libDir, "libssl.so.3")).isFile(), true);
    assert.equal(fs.lstatSync(path.join(libDir, "libssl.so")).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(path.join(libDir, "libssl.so")), "libssl.so.3");

    assert.equal(fs.lstatSync(path.join(libDir, "libunique.1.dylib")).isFile(), true);
    assert.equal(fs.lstatSync(path.join(libDir, "README.txt")).isFile(), true);

    // Relative symlink resolves back to identical bytes
    assert.deepEqual(fs.readFileSync(path.join(libDir, "libicudata.dylib")), icuBytes);

    // Second run is a clean no-op
    const second = dedupeEmbeddedPgLibs(root, { platform: "darwin" });
    assert.equal(second.linked, 0);
    assert.equal(second.savedBytes, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dedupeEmbeddedPgLibs skips win32", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aa-pg-dedupe-win-"));
  try {
    const libDir = path.join(root, "@embedded-postgres", "windows-x64", "native", "lib");
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(path.join(libDir, "liba.dylib"), Buffer.from("same"));
    fs.writeFileSync(path.join(libDir, "liba.1.dylib"), Buffer.from("same"));
    const res = dedupeEmbeddedPgLibs(root, { platform: "win32" });
    assert.equal(res.linked, 0);
    assert.equal(fs.lstatSync(path.join(libDir, "liba.dylib")).isFile(), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
