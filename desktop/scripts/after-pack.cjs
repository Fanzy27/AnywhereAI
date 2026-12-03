"use strict";

const { execFileSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const { Arch } = require("builder-util");
const { dedupeEmbeddedPgLibs, thinEmbeddedPgBinaries } = require("./pg-dedupe.cjs");

function shouldAdHocSignMac(context, env = process.env) {
  const explicitIdentityNull =
    context?.packager?.platformSpecificBuildOptions?.identity === null;
  const hasCert = Boolean(
    (env.CSC_LINK && env.CSC_LINK.trim()) ||
      (env.CSC_NAME && env.CSC_NAME.trim()),
  );
  const explicitUnsigned =
    explicitIdentityNull || env.CSC_IDENTITY_AUTO_DISCOVERY === "false";

  if (explicitIdentityNull) return true;
  if (hasCert || !explicitUnsigned) return false;
  return true;
}

/**
 * Post-pack hook (runs BEFORE electron-builder's macOS Developer ID signing phase):
 * 1. Deduplicates byte-identical `@embedded-postgres/*\/native/lib` `.dylib`/`.so` copies into
 *    relative symlinks (in case electron-builder dereferenced symlinks while copying extraResources)
 *    and strips unused architecture slices from macOS universal Mach-O binaries via `lipo -thin`.
 * 2. Ensures unsigned macOS builds receive a clean ad-hoc signature (`codesign --force --deep --sign -`)
 *    instead of retaining Electron's broken template signature ("code has no resources but signature
 *    indicates they must be present"). Signed Developer ID builds skip ad-hoc signing and let
 *    electron-builder perform full Developer ID signing + Apple notarization.
 */
async function afterPack(context) {
  const platform = context.electronPlatformName;

  if (platform === "darwin" || platform === "linux") {
    const runtimeNodeModules =
      platform === "darwin"
        ? path.join(
            context.appOutDir,
            `${context.packager.appInfo.productFilename}.app`,
            "Contents",
            "Resources",
            "runtime",
            "node_modules",
          )
        : path.join(context.appOutDir, "resources", "runtime", "node_modules");

    const pgDedupe = dedupeEmbeddedPgLibs(runtimeNodeModules, { platform });
    if (pgDedupe.linked > 0) {
      console.log(
        `[afterPack] deduplicated ${pgDedupe.linked} @embedded-postgres shared lib(s) (saved ${(pgDedupe.savedBytes / (1024 * 1024)).toFixed(1)} MB)`,
      );
    }
    if (platform === "darwin") {
      const targetArch = Arch[context.arch] || process.arch;
      const pgThin = thinEmbeddedPgBinaries(runtimeNodeModules, { platform, arch: targetArch });
      if (pgThin.thinned > 0) {
        console.log(
          `[afterPack] thinned ${pgThin.thinned} universal @embedded-postgres Mach-O file(s) to ${targetArch} (saved ${(pgThin.savedBytes / (1024 * 1024)).toFixed(1)} MB)`,
        );
      }
      if (pgThin.failed > 0) {
        console.warn(
          `[afterPack] warning: lipo failed on ${pgThin.failed} Mach-O file(s): ${pgThin.errors[0]?.message || "unknown error"}`,
        );
      }
    }
  }

  if (platform !== "darwin") return;
  if (!shouldAdHocSignMac(context, process.env)) return;

  const appFilename = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appFilename);
  if (!fs.existsSync(appPath)) return;

  console.log(`[afterPack] applying clean ad-hoc signature to unsigned macOS bundle: ${appPath}`);
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", appPath], {
    stdio: "inherit",
  });
}

afterPack.shouldAdHocSignMac = shouldAdHocSignMac;
module.exports = afterPack;
