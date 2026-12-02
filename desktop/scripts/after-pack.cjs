"use strict";

const { execFileSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");

/**
 * Ensures unsigned macOS builds receive a clean ad-hoc signature (`codesign --force --deep --sign -`)
 * instead of retaining Electron's broken template signature ("code has no resources but signature
 * indicates they must be present"). Signed Developer ID builds skip this hook and let electron-builder
 * perform full Developer ID signing + Apple notarization.
 */
module.exports = async (context) => {
  if (context.electronPlatformName !== "darwin") return;

  const hasCert = Boolean(
    (process.env.CSC_LINK && process.env.CSC_LINK.trim()) ||
      (process.env.CSC_NAME && process.env.CSC_NAME.trim()),
  );
  const explicitUnsigned =
    process.env.CSC_IDENTITY_AUTO_DISCOVERY === "false" ||
    context.packager?.platformSpecificBuildOptions?.identity === null;

  if (hasCert || !explicitUnsigned) return;

  const appFilename = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appFilename);
  if (!fs.existsSync(appPath)) return;

  console.log(`[afterPack] applying clean ad-hoc signature to unsigned macOS bundle: ${appPath}`);
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", appPath], {
    stdio: "inherit",
  });
};
