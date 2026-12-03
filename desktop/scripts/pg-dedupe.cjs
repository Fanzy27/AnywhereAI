"use strict";

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const SHARED_LIB_RE = /\.(?:dylib|so)(?:\.\d+)*$/;

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function isFatMachO(filePath) {
  let fd = -1;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(8);
    if (fs.readSync(fd, buf, 0, 8, 0) < 8) return false;
    const magic = buf.readUInt32BE(0);
    if (magic === 0xcafebabe || magic === 0xcafebabf) {
      const nfat = buf.readUInt32BE(4);
      return nfat >= 2 && nfat < 20;
    }
    if (magic === 0xbebafeca || magic === 0xbfbabefa) {
      const nfat = buf.readUInt32LE(4);
      return nfat >= 2 && nfat < 20;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Atomically replaces `targetPath` with a relative symlink pointing to `linkTarget`.
 * Creates the symlink at a sibling temporary path first and renames over `targetPath`,
 * so `targetPath` is never deleted if symlink creation fails (e.g. EPERM or interrupt).
 */
function replaceWithSymlinkAtomic(linkTarget, targetPath) {
  const tmpLink = `${targetPath}.aa-link-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.symlinkSync(linkTarget, tmpLink);
    fs.renameSync(tmpLink, targetPath);
  } catch (err) {
    try { fs.rmSync(tmpLink, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Replaces byte-identical duplicate shared libraries inside `@embedded-postgres/*\/native/lib`
 * (e.g. `libicudata.68.2.dylib`, `libicudata.68.dylib`, `libicudata.dylib`) with relative
 * same-directory symlinks to the canonical longest-versioned file.
 *
 * Safe for macOS codesign/notarization (`sign-mac.cjs` skips symlinks and seals the canonical
 * Mach-O binary; Apple `codesign` seals relative symlinks in CodeResources) and idempotent.
 */
function dedupeEmbeddedPgLibs(nodeModulesDir, opts = {}) {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") {
    return { linked: 0, savedBytes: 0, dirsScanned: 0 };
  }

  const pgScopeDir = path.join(nodeModulesDir, "@embedded-postgres");
  if (!fs.existsSync(pgScopeDir)) {
    return { linked: 0, savedBytes: 0, dirsScanned: 0 };
  }

  let linked = 0;
  let savedBytes = 0;
  let dirsScanned = 0;

  let pkgEntries;
  try {
    pkgEntries = fs.readdirSync(pgScopeDir);
  } catch {
    return { linked: 0, savedBytes: 0, dirsScanned: 0 };
  }

  for (const pkgName of pkgEntries) {
    const libDir = path.join(pgScopeDir, pkgName, "native", "lib");
    let libStat;
    try {
      libStat = fs.statSync(libDir);
    } catch {
      continue;
    }
    if (!libStat.isDirectory()) continue;
    dirsScanned++;

    const bySize = new Map();
    for (const name of fs.readdirSync(libDir)) {
      if (!SHARED_LIB_RE.test(name)) continue;
      const full = path.join(libDir, name);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size === 0) continue;
      const list = bySize.get(st.size) ?? [];
      list.push({ name, full, size: st.size });
      bySize.set(st.size, list);
    }

    for (const group of bySize.values()) {
      if (group.length < 2) continue;
      const byHash = new Map();
      for (const item of group) {
        const digest = sha256File(item.full);
        const list = byHash.get(digest) ?? [];
        list.push(item);
        byHash.set(digest, list);
      }

      for (const dupes of byHash.values()) {
        if (dupes.length < 2) continue;
        // Keep the most specific versioned filename (e.g. libicudata.68.2.dylib) as the real file.
        dupes.sort((a, b) => b.name.length - a.name.length || a.name.localeCompare(b.name));
        const canonical = dupes[0];
        for (let i = 1; i < dupes.length; i++) {
          const dup = dupes[i];
          replaceWithSymlinkAtomic(canonical.name, dup.full);
          linked++;
          savedBytes += dup.size;
        }
      }
    }
  }

  return { linked, savedBytes, dirsScanned };
}

/**
 * Strips the unused architecture slice from macOS universal (x86_64 + arm64) binaries inside
 * `@embedded-postgres/darwin-<arch>/native` via Apple's `lipo -thin`.
 * Run AFTER `dedupeEmbeddedPgLibs` so symlinks are skipped and each canonical binary is thinned once.
 */
function thinEmbeddedPgBinaries(nodeModulesDir, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const lipoBin = opts.lipoBin ?? "lipo";
  if (platform !== "darwin") {
    return { thinned: 0, savedBytes: 0, failed: 0, errors: [] };
  }
  const lipoArch = arch === "arm64" ? "arm64" : arch === "x64" ? "x86_64" : null;
  if (!lipoArch) return { thinned: 0, savedBytes: 0, failed: 0, errors: [] };

  const pgScopeDir = path.join(nodeModulesDir, "@embedded-postgres");
  if (!fs.existsSync(pgScopeDir)) {
    return { thinned: 0, savedBytes: 0, failed: 0, errors: [] };
  }

  let thinned = 0;
  let savedBytes = 0;
  let failed = 0;
  const errors = [];

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = path.join(dir, name);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile() && st.size > 4096 && isFatMachO(full)) {
        const tmp = `${full}.aa-thin`;
        try {
          execFileSync(lipoBin, ["-thin", lipoArch, full, "-output", tmp], {
            stdio: ["ignore", "ignore", "pipe"],
          });
          const newSize = fs.statSync(tmp).size;
          if (newSize > 0 && newSize < st.size) {
            fs.chmodSync(tmp, st.mode & 0o777);
            fs.renameSync(tmp, full);
            thinned++;
            savedBytes += st.size - newSize;
          } else {
            fs.rmSync(tmp, { force: true });
          }
        } catch (err) {
          try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
          failed++;
          const stderrText =
            err && err.stderr
              ? Buffer.isBuffer(err.stderr)
                ? err.stderr.toString("utf8").trim()
                : String(err.stderr).trim()
              : "";
          errors.push({
            file: full,
            message: stderrText || (err && err.message ? String(err.message) : String(err)),
          });
        }
      }
    }
  };

  let pkgEntries;
  try {
    pkgEntries = fs.readdirSync(pgScopeDir);
  } catch {
    return { thinned: 0, savedBytes: 0, failed: 0, errors: [] };
  }
  const allowedPkgs = new Set([`darwin-${arch}`, "darwin-universal"]);
  for (const pkgName of pkgEntries) {
    if (!allowedPkgs.has(pkgName)) continue;
    const nativeDir = path.join(pgScopeDir, pkgName, "native");
    if (fs.existsSync(nativeDir)) walk(nativeDir);
  }

  return { thinned, savedBytes, failed, errors };
}

module.exports = { dedupeEmbeddedPgLibs, thinEmbeddedPgBinaries, isFatMachO };
