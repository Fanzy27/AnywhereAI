"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const SHARED_LIB_RE = /\.(?:dylib|so)(?:\.\d+)*$/;

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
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
          fs.unlinkSync(dup.full);
          fs.symlinkSync(canonical.name, dup.full);
          linked++;
          savedBytes += dup.size;
        }
      }
    }
  }

  return { linked, savedBytes, dirsScanned };
}

module.exports = { dedupeEmbeddedPgLibs };
