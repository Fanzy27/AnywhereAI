#!/usr/bin/env node
/**
 * Prepares mobile/ios for an App Store / TestFlight Release archive:
 * - Sets DEVELOPMENT_TEAM, MARKETING_VERSION, CURRENT_PROJECT_VERSION, and Release CODE_SIGN_IDENTITY
 *   on the App and AnywhereAIWidgetExtension targets (leaving SPM dependencies untouched).
 * - Optionally overrides Bundle ID (`--bundle-id`, default `app.anywhereai.mobile`) and updates the
 *   widget extension Bundle ID (`<id>.widgets`) plus App Group (`group.<id>`) across entitlements,
 *   Swift shared store, capacitor.config.json, and project.pbxproj.
 * - Renders mobile/ios/ExportOptions.plist from ExportOptions.plist.template.
 *
 * Usage:
 *   node mobile/scripts/prepare-ios-release.mjs --team-id TEAM123 [--bundle-id app.anywhereai.mobile] [--version 1.0.0] [--build-number 42]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const mobileDir = fileURLToPath(new URL("../", import.meta.url));
const argv = process.argv.slice(2);

let teamId = (process.env.APPLE_TEAM_ID || "").trim();
let bundleId = (process.env.IOS_BUNDLE_ID || "app.anywhereai.mobile").trim();
let marketingVersion = (process.env.IOS_MARKETING_VERSION || "").trim();
let buildNumber = (process.env.IOS_BUILD_NUMBER || "").trim();
let signIdentity = (process.env.IOS_CODE_SIGN_IDENTITY || "Apple Distribution").trim();

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--team-id" && argv[i + 1]) teamId = argv[++i].trim();
  else if (a === "--bundle-id" && argv[i + 1]) bundleId = argv[++i].trim();
  else if (a === "--version" && argv[i + 1]) marketingVersion = argv[++i].trim();
  else if (a === "--build-number" && argv[i + 1]) buildNumber = argv[++i].trim();
  else if (a === "--sign-identity" && argv[i + 1]) signIdentity = argv[++i].trim();
  else {
    console.error(`Unknown argument: ${a}`);
    process.exit(2);
  }
}

if (!teamId) {
  console.error("Missing --team-id (or APPLE_TEAM_ID env var).");
  process.exit(1);
}
if (!/^[A-Za-z0-9.-]{3,128}$/.test(bundleId) || !bundleId.includes(".")) {
  console.error(`Invalid bundle ID: ${bundleId}`);
  process.exit(1);
}

const DEFAULT_BUNDLE_ID = "app.anywhereai.mobile";
const DEFAULT_WIDGET_ID = "app.anywhereai.mobile.widgets";
const DEFAULT_APP_GROUP = "group.app.anywhereai.mobile";

const widgetBundleId = `${bundleId}.widgets`;
const appGroupId = `group.${bundleId}`;

// 1. Update Bundle ID & App Group across entitlements, Swift shared store, and capacitor.config.json
if (bundleId !== DEFAULT_BUNDLE_ID) {
  for (const rel of [
    "capacitor.config.json",
    "ios/App/App/capacitor.config.json",
  ]) {
    const p = join(mobileDir, rel);
    try {
      const cfg = JSON.parse(readFileSync(p, "utf8"));
      cfg.appId = bundleId;
      writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n");
    } catch {
      // ios/App/App/capacitor.config.json may not exist until cap sync runs
    }
  }
  for (const rel of [
    "ios/App/App/App.entitlements",
    "ios/App/AnywhereAIWidgetExtension/AnywhereAIWidgetExtension.entitlements",
    "ios/App/WidgetShared/WidgetSharedStore.swift",
  ]) {
    const p = join(mobileDir, rel);
    const content = readFileSync(p, "utf8");
    writeFileSync(p, content.split(DEFAULT_APP_GROUP).join(appGroupId));
  }
}

// 2. Patch Release build configs in project.pbxproj (App + AnywhereAIWidgetExtension)
const pbxPath = join(mobileDir, "ios/App/App.xcodeproj/project.pbxproj");
let pbx = readFileSync(pbxPath, "utf8");

if (bundleId !== DEFAULT_BUNDLE_ID) {
  pbx = pbx
    .split(`PRODUCT_BUNDLE_IDENTIFIER = ${DEFAULT_WIDGET_ID};`)
    .join(`PRODUCT_BUNDLE_IDENTIFIER = ${widgetBundleId};`)
    .split(`PRODUCT_BUNDLE_IDENTIFIER = ${DEFAULT_BUNDLE_ID};`)
    .join(`PRODUCT_BUNDLE_IDENTIFIER = ${bundleId};`);
}

if (marketingVersion) {
  pbx = pbx.replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${marketingVersion};`);
}
if (buildNumber) {
  pbx = pbx.replace(/CURRENT_PROJECT_VERSION = [^;]+;/g, `CURRENT_PROJECT_VERSION = ${buildNumber};`);
}

// Inject DEVELOPMENT_TEAM and Release CODE_SIGN_IDENTITY on App & WidgetExtension targets only
const upsertSetting = (block, key, value) => {
  const formatted = /\s/.test(value) ? `"${value}"` : value;
  const re = new RegExp(`(\\t+)(${key} = )[^;]+;`);
  if (re.test(block)) {
    return block.replace(re, `$1$2${formatted};`);
  }
  return block.replace(
    /(\t+)(CODE_SIGN_STYLE = Automatic;)/,
    `$1$2\n$1${key} = ${formatted};`,
  );
};

// Patch target Release configs (504EC318... for App Release, AA770402... for Widget Release)
// and also set DEVELOPMENT_TEAM on Debug configs (504EC317..., AA770401...) for consistency.
for (const [id, isRelease] of [
  ["504EC3171FED79650016851F", false],
  ["504EC3181FED79650016851F", true],
  ["AA7704012F0000010016851F", false],
  ["AA7704022F0000010016851F", true],
]) {
  const blockRe = new RegExp(`(${id} \\/\\* (?:Debug|Release) \\*\\/ = \\{[\\s\\S]*?\\n\\t\\t\\};)`);
  const match = pbx.match(blockRe);
  if (!match) {
    throw new Error(`Could not locate XCBuildConfiguration ${id} in project.pbxproj`);
  }
  let block = match[1];
  block = upsertSetting(block, "DEVELOPMENT_TEAM", teamId);
  if (isRelease && signIdentity) {
    block = upsertSetting(block, "CODE_SIGN_IDENTITY", signIdentity);
  }
  pbx = pbx.replace(match[1], block);
}

writeFileSync(pbxPath, pbx);

// 3. Render ExportOptions.plist
const templatePath = join(mobileDir, "ios/ExportOptions.plist.template");
const exportOutPath = join(mobileDir, "ios/ExportOptions.plist");
const exportPlist = readFileSync(templatePath, "utf8").replaceAll("__APPLE_TEAM_ID__", teamId);
writeFileSync(exportOutPath, exportPlist);

console.log(
  JSON.stringify({
    ok: true,
    teamId,
    bundleId,
    widgetBundleId,
    appGroupId,
    marketingVersion: marketingVersion || "(unchanged)",
    buildNumber: buildNumber || "(unchanged)",
    signIdentity,
    exportOptions: exportOutPath,
  }),
);
