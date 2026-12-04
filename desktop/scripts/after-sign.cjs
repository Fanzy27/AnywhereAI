"use strict";

/**
 * Post-sign hook for electron-builder (`build.afterSign`).
 *
 * Notarizes and staples the signed macOS `.app` bundle BEFORE electron-builder packs it into
 * the `.dmg`, so users who drag `AnywhereAI.app` into `/Applications` get an offline-verified
 * Apple notarization ticket (`Contents/CodeSignature/CodeTicket`) instead of stalling on online
 * Gatekeeper lookups during first launch.
 */
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function resolveNotarizeCredentials(env = process.env) {
  const apiKey = typeof env.APPLE_API_KEY === "string" ? env.APPLE_API_KEY.trim() : "";
  const apiKeyId = typeof env.APPLE_API_KEY_ID === "string" ? env.APPLE_API_KEY_ID.trim() : "";
  const apiIssuer = typeof env.APPLE_API_ISSUER === "string" ? env.APPLE_API_ISSUER.trim() : "";
  if (apiKey && apiKeyId && apiIssuer) {
    return { mode: "apiKey", key: apiKey, keyId: apiKeyId, issuer: apiIssuer };
  }
  const appleId = typeof env.APPLE_ID === "string" ? env.APPLE_ID.trim() : "";
  const password =
    typeof env.APPLE_APP_SPECIFIC_PASSWORD === "string" ? env.APPLE_APP_SPECIFIC_PASSWORD.trim() : "";
  const teamId = typeof env.APPLE_TEAM_ID === "string" ? env.APPLE_TEAM_ID.trim() : "";
  if (appleId && password && teamId) {
    return { mode: "appleId", appleId, password, teamId };
  }
  return null;
}

function shouldNotarizeMacApp(context, env = process.env) {
  if (context?.electronPlatformName !== "darwin") return false;
  if (env.AA_SKIP_APP_NOTARIZE === "1") return false;
  if (context?.packager?.platformSpecificBuildOptions?.identity === null) return false;
  if (env.CSC_IDENTITY_AUTO_DISCOVERY === "false") return false;
  const hasCert = Boolean(
    (env.CSC_LINK && env.CSC_LINK.trim()) ||
      (env.CSC_NAME && env.CSC_NAME.trim()),
  );
  if (!hasCert) return false;
  return Boolean(resolveNotarizeCredentials(env));
}

function buildNotarySubmitArgs(zipPath, creds) {
  if (!creds) throw new Error("[afterSign] missing notarization credentials");
  if (creds.mode === "apiKey") {
    return [
      "notarytool",
      "submit",
      zipPath,
      "--key",
      creds.key,
      "--key-id",
      creds.keyId,
      "--issuer",
      creds.issuer,
      "--wait",
    ];
  }
  return [
    "notarytool",
    "submit",
    zipPath,
    "--apple-id",
    creds.appleId,
    "--password",
    creds.password,
    "--team-id",
    creds.teamId,
    "--wait",
  ];
}

async function afterSign(context, deps = {}) {
  const env = deps.env ?? process.env;
  const execFn = deps.execFileSync ?? execFileSync;
  if (!shouldNotarizeMacApp(context, env)) return;

  const creds = resolveNotarizeCredentials(env);
  const appFilename = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appFilename);
  if (!fs.existsSync(appPath)) {
    throw new Error(`[afterSign] signed macOS app not found at ${appPath}`);
  }

  const startedAt = Date.now();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-notarize-app-"));
  const zipPath = path.join(tmpDir, `${context.packager.appInfo.productFilename}.zip`);
  try {
    console.log(`[afterSign] archiving ${appPath} for Apple notarization...`);
    execFn("ditto", ["-c", "-k", "--keepParent", appPath, zipPath], { stdio: "inherit" });

    console.log(`[afterSign] submitting ${appFilename} to Apple notary service (${creds.mode})...`);
    execFn("xcrun", buildNotarySubmitArgs(zipPath, creds), { stdio: "inherit" });

    console.log(`[afterSign] stapling notarization ticket onto ${appPath}...`);
    execFn("xcrun", ["stapler", "staple", appPath], { stdio: "inherit" });
    execFn("xcrun", ["stapler", "validate", appPath], { stdio: "inherit" });
    console.log(
      `[afterSign] notarized and stapled ${appFilename} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

afterSign.resolveNotarizeCredentials = resolveNotarizeCredentials;
afterSign.shouldNotarizeMacApp = shouldNotarizeMacApp;
afterSign.buildNotarySubmitArgs = buildNotarySubmitArgs;
module.exports = afterSign;
