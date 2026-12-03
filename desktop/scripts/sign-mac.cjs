"use strict";

/**
 * Bounded-FD custom macOS codesigner for electron-builder (`build.mac.sign`).
 *
 * Replaces @electron/osx-sign's unbounded Promise.all file walker (which opens 40,000+ files
 * concurrently inside Contents/Resources/runtime/node_modules and triggers EMFILE on macOS runners)
 * with a synchronous 1-FD-at-a-time Mach-O walker and strict inside-out Developer ID signing
 * ready for Apple Hardened Runtime & Notarization.
 */
const { execFile, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

const THIN_MACHO_MAGICS = new Set([
  0xfeedface, // MH_MAGIC
  0xcefaedfe, // MH_CIGAM
  0xfeedfacf, // MH_MAGIC_64
  0xcffaedfe, // MH_CIGAM_64
]);

const SKIP_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".mts", ".cts",
  ".json", ".map", ".md", ".markdown", ".txt", ".rst", ".license",
  ".css", ".scss", ".less", ".html", ".htm", ".xml", ".svg",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".icns",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".yml", ".yaml", ".toml", ".ini", ".cfg", ".conf", ".env",
  ".sql", ".csv", ".tsv", ".log", ".lock",
  ".plist", ".strings", ".nib", ".car", ".pak", ".asar",
  ".class", ".jar", ".py", ".pyc", ".rb", ".sh", ".bash", ".zsh",
  ".h", ".hpp", ".c", ".cc", ".cpp", ".m", ".mm", ".swift", ".go", ".rs", ".java", ".kt",
  ".wasm", ".onnx", ".gz", ".tgz", ".zip", ".tar", ".bz2", ".xz", ".7z",
  ".pdf", ".mp3", ".mp4", ".wav", ".ogg", ".webm",
]);

const BUNDLE_EXTS = new Set([
  ".app",
  ".framework",
  ".appex",
  ".xpc",
  ".plugin",
  ".qlgenerator",
  ".mdimporter",
]);

const SHARED_LIB_PATH_RE = /\.(?:dylib|node)$|\.so(?:\.\d+)*$/i;

function isSharedLibraryPath(filePath) {
  return SHARED_LIB_PATH_RE.test(path.basename(filePath));
}

function isMachO(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (SKIP_EXTS.has(ext)) return false;
  let fd = -1;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(8);
    const bytes = fs.readSync(fd, buf, 0, 8, 0);
    if (bytes < 4) return false;
    const magicBE = buf.readUInt32BE(0);
    if (THIN_MACHO_MAGICS.has(magicBE)) return true;
    if (magicBE === 0xcafebabe || magicBE === 0xcafebabf) {
      // Distinguish Mach-O universal binary (nfat_arch is small, < 20) from Java class file (version >= 45)
      if (bytes < 8) return false;
      const nfat = buf.readUInt32BE(4);
      return nfat > 0 && nfat < 20;
    }
    if (magicBE === 0xbebafeca || magicBE === 0xbfbabefa) {
      if (bytes < 8) return false;
      const nfat = buf.readUInt32LE(4);
      return nfat > 0 && nfat < 20;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function collectSignTargets(appPath, ignoreFn) {
  const files = [];
  const bundles = [];

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = path.join(dir, name);
      if (ignoreFn && ignoreFn(full)) continue;
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
        const ext = path.extname(name).toLowerCase();
        if (BUNDLE_EXTS.has(ext) && full !== appPath) {
          bundles.push(full);
        }
      } else if (st.isFile()) {
        if (name.endsWith(".cstemp")) {
          try { fs.unlinkSync(full); } catch {}
          continue;
        }
        if (isMachO(full)) {
          files.push(full);
        }
      }
    }
  };

  walk(appPath);

  const depthOf = (p) => p.split(path.sep).length;
  // Sign deepest Mach-O files first, then deepest nested bundles (.framework/.app/.xpc), then root .app last.
  files.sort((a, b) => depthOf(b) - depthOf(a) || a.localeCompare(b));
  bundles.sort((a, b) => depthOf(b) - depthOf(a) || a.localeCompare(b));

  return { files, bundles };
}

function buildCodesignArgs(target, { identity, keychain, entitlements, hardenedRuntime, timestamp }) {
  const args = ["--sign", identity, "--force"];
  if (keychain) args.push("--keychain", keychain);
  if (timestamp !== false) args.push("--timestamp");
  if (hardenedRuntime !== false) args.push("--options", "runtime");
  if (entitlements) args.push("--entitlements", entitlements);
  args.push(target);
  return args;
}

async function runCodesignWithRetry(target, opts, retryOpts = {}) {
  const maxAttempts = retryOpts.maxAttempts ?? 3;
  const delayMs = retryOpts.delayMs ?? 1500;
  const execFn = retryOpts.execFn ?? execFileAsync;
  const args = buildCodesignArgs(target, opts);
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await execFn("codesign", args);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, delayMs * attempt));
      }
    }
  }
  const stderr =
    lastErr && lastErr.stderr
      ? Buffer.isBuffer(lastErr.stderr)
        ? lastErr.stderr.toString("utf8").trim()
        : String(lastErr.stderr).trim()
      : "";
  const detail = stderr || (lastErr && lastErr.message ? String(lastErr.message) : String(lastErr));
  const wrapped = new Error(`[sign-mac] codesign failed for ${target}: ${detail}`);
  wrapped.cause = lastErr;
  throw wrapped;
}

async function runPool(items, concurrency, worker) {
  let idx = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx++];
      await worker(current);
    }
  });
  await Promise.all(runners);
}

async function customMacSign(opts) {
  const appPath = opts.app;
  const identity = opts.identity;
  if (!identity) {
    throw new Error("[sign-mac] Missing signing identity");
  }

  const startedAt = Date.now();
  const ignoreFn = typeof opts.ignore === "function" ? opts.ignore : null;
  const { files, bundles } = collectSignTargets(appPath, ignoreFn);
  console.log(
    `[sign-mac] discovered ${files.length} Mach-O files and ${bundles.length} nested bundles in ${Date.now() - startedAt}ms`,
  );

  const getOpts = (targetPath, isBundle) => {
    const ext = path.extname(targetPath).toLowerCase();
    const isLib = !isBundle && isSharedLibraryPath(targetPath);
    const perFile = typeof opts.optionsForFile === "function" ? opts.optionsForFile(targetPath) : {};
    // Dynamic libraries (.dylib/.so/.so.*/.node) and .framework wrappers should not carry app entitlements
    const entitlements =
      isLib || ext === ".framework"
        ? undefined
        : perFile?.entitlements || undefined;
    return {
      identity,
      keychain: opts.keychain,
      entitlements,
      hardenedRuntime: perFile?.hardenedRuntime !== false,
      timestamp: perFile?.timestamp !== false,
    };
  };

  // Skip signing a bundle's own primary Mach-O twice if it's immediately under Contents/MacOS of a bundle
  // (signing the enclosing bundle signs its primary executable cleanly with bundle Info.plist + resources).
  const bundleSet = new Set([appPath, ...bundles]);
  const leafFiles = files.filter((file) => {
    const parent = path.dirname(file);
    const grandParent = path.dirname(parent);
    const greatGrand = path.dirname(grandParent);
    return !(
      path.basename(parent) === "MacOS" &&
      path.basename(grandParent) === "Contents" &&
      bundleSet.has(greatGrand) &&
      path.basename(file) === path.basename(greatGrand, path.extname(greatGrand))
    );
  });

  // Sign independent Mach-O leaf files with bounded concurrency (8) so timestamp calls stay fast without EMFILE
  await runPool(leafFiles, 8, (file) => runCodesignWithRetry(file, getOpts(file, false)));

  // Sign nested bundles strictly sequentially, deepest first, with the same TSA retry resilience
  for (const bundle of bundles) {
    await runCodesignWithRetry(bundle, getOpts(bundle, true));
  }

  await runCodesignWithRetry(appPath, getOpts(appPath, true));

  console.log(`[sign-mac] signed ${appPath} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s; verifying...`);
  execFileSync("codesign", ["--verify", "--deep", "--strict", "--verbose=1", appPath], {
    stdio: "inherit",
  });
}

customMacSign.isMachO = isMachO;
customMacSign.isSharedLibraryPath = isSharedLibraryPath;
customMacSign.collectSignTargets = collectSignTargets;
customMacSign.buildCodesignArgs = buildCodesignArgs;
customMacSign.runCodesignWithRetry = runCodesignWithRetry;
module.exports = customMacSign;
