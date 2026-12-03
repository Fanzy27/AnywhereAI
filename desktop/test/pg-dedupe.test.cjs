"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { dedupeEmbeddedPgLibs, thinEmbeddedPgBinaries, isFatMachO } = require("../scripts/pg-dedupe.cjs");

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

test("thinEmbeddedPgBinaries detects fat Mach-O, thins via lipo preserving permissions, skips symlinks and non-darwin", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aa-pg-thin-"));
  try {
    const binDir = path.join(root, "@embedded-postgres", "darwin-arm64", "native", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const fatBin = path.join(binDir, "postgres");
    const fatLink = path.join(binDir, "postgres-link");
    const nonFat = path.join(binDir, "readme.bin");
    const fakeLipo = path.join(root, "fake-lipo.sh");

    // 8192-byte fake Mach-O universal binary header (FAT_MAGIC 0xcafebabe, nfat_arch=2)
    const fatBuf = Buffer.alloc(8192, 0xaa);
    fatBuf.writeUInt32BE(0xcafebabe, 0);
    fatBuf.writeUInt32BE(2, 4);
    fs.writeFileSync(fatBin, fatBuf, { mode: 0o755 });
    fs.symlinkSync("postgres", fatLink);

    // 8192-byte non-fat file (single arch Mach-O 64 magic 0xfeedfacf)
    const thinBuf = Buffer.alloc(8192, 0xbb);
    thinBuf.writeUInt32BE(0xfeedfacf, 0);
    fs.writeFileSync(nonFat, thinBuf, { mode: 0o644 });

    assert.equal(isFatMachO(fatBin), true);
    assert.equal(isFatMachO(nonFat), false);

    // Fake lipo writes a smaller single-arch 4096-byte file with thin Mach-O header
    fs.writeFileSync(
      fakeLipo,
      [
        "#!/bin/sh",
        'if [ "$1" != "-thin" ] || [ "$2" != "arm64" ]; then exit 2; fi',
        'out="$5"',
        'node -e "const fs=require(\'node:fs\');const b=Buffer.alloc(4096,1);b.writeUInt32BE(0xfeedfacf,0);fs.writeFileSync(process.argv[1],b)" "$out"',
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    // Non-darwin skipped
    assert.equal(thinEmbeddedPgBinaries(root, { platform: "linux", arch: "arm64", lipoBin: fakeLipo }).thinned, 0);

    // Darwin arm64 thins fatBin, preserves +x mode, skips symlink and nonFat
    const first = thinEmbeddedPgBinaries(root, { platform: "darwin", arch: "arm64", lipoBin: fakeLipo });
    assert.equal(first.thinned, 1);
    assert.equal(first.savedBytes, 4096);
    assert.equal(fs.statSync(fatBin).size, 4096);
    assert.equal(fs.statSync(fatBin).mode & 0o111, 0o111);
    assert.equal(fs.lstatSync(fatLink).isSymbolicLink(), true);
    assert.equal(isFatMachO(fatBin), false);

    // Second run is a clean no-op
    const second = thinEmbeddedPgBinaries(root, { platform: "darwin", arch: "arm64", lipoBin: fakeLipo });
    assert.equal(second.thinned, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dedupeEmbeddedPgLibs handles same-size different-SHA files, pre-existing symlinks, broken symlinks, and atomic failure safety", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aa-pg-dedupe-edge-"));
  try {
    const libDir = path.join(root, "@embedded-postgres", "darwin-arm64", "native", "lib");
    fs.mkdirSync(libDir, { recursive: true });

    // Same size (64 bytes), DIFFERENT content — MUST NOT be symlinked!
    const bytesA = Buffer.alloc(64, 0x41);
    const bytesB = Buffer.alloc(64, 0x42);
    fs.writeFileSync(path.join(libDir, "libalpha.1.0.dylib"), bytesA);
    fs.writeFileSync(path.join(libDir, "libbeta.1.0.dylib"), bytesB);

    // Pre-existing valid symlink + real duplicate + broken symlink
    const bytesC = Buffer.alloc(128, 0x43);
    fs.writeFileSync(path.join(libDir, "libgamma.2.1.dylib"), bytesC);
    fs.symlinkSync("libgamma.2.1.dylib", path.join(libDir, "libgamma.2.dylib"));
    fs.writeFileSync(path.join(libDir, "libgamma.dylib"), bytesC);
    fs.symlinkSync("libmissing.9.dylib", path.join(libDir, "libbroken.dylib"));

    // Zero-byte .dylib should be ignored safely
    fs.writeFileSync(path.join(libDir, "libempty.1.dylib"), Buffer.alloc(0));
    fs.writeFileSync(path.join(libDir, "libempty.dylib"), Buffer.alloc(0));

    const first = dedupeEmbeddedPgLibs(root, { platform: "darwin" });
    assert.equal(first.linked, 1);
    assert.equal(first.savedBytes, 128);

    // Same-size different-SHA files remain independent regular files
    assert.equal(fs.lstatSync(path.join(libDir, "libalpha.1.0.dylib")).isFile(), true);
    assert.equal(fs.lstatSync(path.join(libDir, "libbeta.1.0.dylib")).isFile(), true);
    assert.deepEqual(fs.readFileSync(path.join(libDir, "libalpha.1.0.dylib")), bytesA);
    assert.deepEqual(fs.readFileSync(path.join(libDir, "libbeta.1.0.dylib")), bytesB);

    // libgamma.dylib symlinked to longest versioned canonical; pre-existing valid symlink preserved
    assert.equal(fs.lstatSync(path.join(libDir, "libgamma.2.1.dylib")).isFile(), true);
    assert.equal(fs.lstatSync(path.join(libDir, "libgamma.2.dylib")).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(path.join(libDir, "libgamma.dylib")).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(path.join(libDir, "libgamma.dylib")), "libgamma.2.1.dylib");
    assert.deepEqual(fs.readFileSync(path.join(libDir, "libgamma.dylib")), bytesC);

    // Zero-byte files untouched
    assert.equal(fs.lstatSync(path.join(libDir, "libempty.1.dylib")).isFile(), true);
    assert.equal(fs.lstatSync(path.join(libDir, "libempty.dylib")).isFile(), true);

    // Atomic replacement safety: if symlink creation fails, original duplicate file MUST NOT be deleted
    const bytesD = Buffer.alloc(96, 0x44);
    fs.writeFileSync(path.join(libDir, "libatomic.1.0.dylib"), bytesD);
    fs.writeFileSync(path.join(libDir, "libatomic.dylib"), bytesD);
    const origSymlink = fs.symlinkSync;
    fs.symlinkSync = () => {
      throw new Error("EPERM simulated symlink failure");
    };
    try {
      assert.throws(() => dedupeEmbeddedPgLibs(root, { platform: "darwin" }), /EPERM simulated/);
      // Original file MUST still exist and be intact!
      assert.equal(fs.lstatSync(path.join(libDir, "libatomic.dylib")).isFile(), true);
      assert.deepEqual(fs.readFileSync(path.join(libDir, "libatomic.dylib")), bytesD);
    } finally {
      fs.symlinkSync = origSymlink;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("thinEmbeddedPgBinaries scopes to target darwin-<arch>, handles FAT_MAGIC_64, preserves dedupe symlinks, and reports lipo failures", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aa-pg-thin-edge-"));
  try {
    const armLibDir = path.join(root, "@embedded-postgres", "darwin-arm64", "native", "lib");
    const x64BinDir = path.join(root, "@embedded-postgres", "darwin-x64", "native", "bin");
    fs.mkdirSync(armLibDir, { recursive: true });
    fs.mkdirSync(x64BinDir, { recursive: true });

    // 1. Fat Mach-O duplicate libs in darwin-arm64: dedupe FIRST, then thin -> canonical thinned once, symlink intact
    const fatLib = Buffer.alloc(8192, 0x55);
    fatLib.writeUInt32BE(0xcafebabe, 0);
    fatLib.writeUInt32BE(2, 4);
    fs.writeFileSync(path.join(armLibDir, "libicudata.68.2.dylib"), fatLib, { mode: 0o755 });
    fs.writeFileSync(path.join(armLibDir, "libicudata.68.dylib"), fatLib, { mode: 0o755 });

    // 2. FAT_MAGIC_64 (0xcafebabf) detection
    const fat64 = Buffer.alloc(8192, 0x66);
    fat64.writeUInt32BE(0xcafebabf, 0);
    fat64.writeUInt32BE(2, 4);
    const fat64Path = path.join(armLibDir, "libfat64.1.dylib");
    fs.writeFileSync(fat64Path, fat64, { mode: 0o755 });
    assert.equal(isFatMachO(fat64Path), true);

    // 3. Java .class magic (0xcafebabe, minor=0, major=52 -> nfat=52 >= 20) MUST NOT be treated as fat Mach-O
    const javaClass = Buffer.alloc(8192, 0);
    javaClass.writeUInt32BE(0xcafebabe, 0);
    javaClass.writeUInt32BE(52, 4);
    const javaPath = path.join(armLibDir, "NotMachO.class");
    fs.writeFileSync(javaPath, javaClass);
    assert.equal(isFatMachO(javaPath), false);

    // 4. Text shell script MUST NOT be treated as fat Mach-O
    const scriptPath = path.join(armLibDir, "pg_config.sh");
    fs.writeFileSync(scriptPath, "#!/bin/sh\n" + "echo hi\n".repeat(1000), { mode: 0o755 });
    assert.equal(isFatMachO(scriptPath), false);

    // 5. darwin-x64 fat binary MUST NOT be mutated when thinning for arm64
    const x64Bin = path.join(x64BinDir, "postgres");
    fs.writeFileSync(x64Bin, fatLib, { mode: 0o755 });

    const deduped = dedupeEmbeddedPgLibs(root, { platform: "darwin" });
    assert.equal(deduped.linked, 1);

    const fakeLipo = path.join(root, "fake-lipo.sh");
    fs.writeFileSync(
      fakeLipo,
      [
        "#!/bin/sh",
        'if [ "$1" != "-thin" ] || [ "$2" != "arm64" ]; then echo "bad arch" >&2; exit 2; fi',
        'out="$5"',
        'node -e "const fs=require(\'node:fs\');const b=Buffer.alloc(4096,2);b.writeUInt32BE(0xfeedfacf,0);fs.writeFileSync(process.argv[1],b)" "$out"',
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const thinRes = thinEmbeddedPgBinaries(root, { platform: "darwin", arch: "arm64", lipoBin: fakeLipo });
    // Only libicudata.68.2.dylib + libfat64.1.dylib thinned (symlink libicudata.68.dylib skipped; darwin-x64 skipped!)
    assert.equal(thinRes.thinned, 2);
    assert.equal(thinRes.failed, 0);
    assert.deepEqual(thinRes.errors, []);
    assert.equal(fs.lstatSync(path.join(armLibDir, "libicudata.68.dylib")).isSymbolicLink(), true);
    assert.equal(fs.statSync(path.join(armLibDir, "libicudata.68.dylib")).size, 4096);
    // darwin-x64 untouched!
    assert.equal(fs.statSync(x64Bin).size, 8192);
    assert.equal(isFatMachO(x64Bin), true);

    // 6. Failing lipo reports structured failure telemetry and leaves original binary intact & no .aa-thin temp file
    const failingLipo = path.join(root, "fail-lipo.sh");
    fs.writeFileSync(failingLipo, '#!/bin/sh\necho "lipo: missing slice x86_64" >&2\nexit 1\n', { mode: 0o755 });
    const failRes = thinEmbeddedPgBinaries(root, { platform: "darwin", arch: "x64", lipoBin: failingLipo });
    assert.equal(failRes.thinned, 0);
    assert.equal(failRes.failed, 1);
    assert.equal(failRes.errors.length, 1);
    assert.match(failRes.errors[0].message, /missing slice|lipo/i);
    assert.equal(fs.statSync(x64Bin).size, 8192);
    assert.equal(fs.existsSync(`${x64Bin}.aa-thin`), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
