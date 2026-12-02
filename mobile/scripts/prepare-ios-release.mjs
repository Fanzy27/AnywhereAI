#!/usr/bin/env node
/**
 * Prepares mobile/ios for an App Store / TestFlight Release archive:
 * - Sets DEVELOPMENT_TEAM, MARKETING_VERSION, CURRENT_PROJECT_VERSION on App and AnywhereAIWidgetExtension.
 * - Optionally overrides Bundle ID (`--bundle-id`, default `app.anywhereai.mobile`) and updates the
 *   widget extension Bundle ID (`<id>.widgets`) plus App Group (`group.<id>`) across entitlements,
 *   Swift shared store, capacitor.config.json, and project.pbxproj.
 * - When `--profiles-json <path>` (produced by fetch-ios-profiles.mjs) is supplied, configures clean
 *   Manual Release signing (`CODE_SIGN_STYLE = Manual`, `CODE_SIGN_IDENTITY = "Apple Distribution"`,
 *   `PROVISIONING_PROFILE_SPECIFIER = <uuid>`) ONLY on App & AnywhereAIWidgetExtension Release configs
 *   (leaving SPM dependencies untouched) and writes a matching Manual ExportOptions.plist.
 * - Otherwise renders Automatic ExportOptions.plist from ExportOptions.plist.template.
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
let profilesJsonPath = "";

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--team-id" && argv[i + 1]) teamId = argv[++i].trim();
  else if (a === "--bundle-id" && argv[i + 1]) bundleId = argv[++i].trim();
  else if (a === "--version" && argv[i + 1]) marketingVersion = argv[++i].trim();
  else if (a === "--build-number" && argv[i + 1]) buildNumber = argv[++i].trim();
  else if (a === "--profiles-json" && argv[i + 1]) profilesJsonPath = argv[++i].trim();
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

const profilesData = profilesJsonPath ? JSON.parse(readFileSync(profilesJsonPath, "utf8")) : null;
const manualProfiles = profilesData?.profiles || null;

// 1. Update Bundle ID & App Group across entitlements, Swift shared store, and capacitor.config.json
if (bundleId !== DEFAULT_BUNDLE_ID) {
  for (const rel of ["capacitor.config.json", "ios/App/App/capacitor.config.json"]) {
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

// 2. Patch project.pbxproj target build configs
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

const upsertSetting = (block, key, value) => {
  const formatted = /[^A-Za-z0-9._-]/.test(value) ? `"${value}"` : value;
  const re = new RegExp(`(\\t+)(${key} = )[^;]+;`);
  if (re.test(block)) {
    return block.replace(re, `$1$2${formatted};`);
  }
  return block.replace(
    /(\t+)(CODE_SIGN_STYLE = [^;]+;)/,
    `$1$2\n$1${key} = ${formatted};`,
  );
};

// Target build configs: App (Debug/Release) and WidgetExtension (Debug/Release)
const targetConfigs = [
  { id: "504EC3171FED79650016851F", isRelease: false, bid: bundleId },
  { id: "504EC3181FED79650016851F", isRelease: true, bid: bundleId },
  { id: "AA7704012F0000010016851F", isRelease: false, bid: widgetBundleId },
  { id: "AA7704022F0000010016851F", isRelease: true, bid: widgetBundleId },
];

for (const cfg of targetConfigs) {
  const blockRe = new RegExp(`(${cfg.id} \\/\\* (?:Debug|Release) \\*\\/ = \\{[\\s\\S]*?\\n\\t\\t\\};)`);
  const match = pbx.match(blockRe);
  if (!match) {
    throw new Error(`Could not locate XCBuildConfiguration ${cfg.id} in project.pbxproj`);
  }
  let block = match[1];
  block = upsertSetting(block, "DEVELOPMENT_TEAM", teamId);
  if (cfg.isRelease && manualProfiles && manualProfiles[cfg.bid]) {
    const prof = manualProfiles[cfg.bid];
    block = upsertSetting(block, "CODE_SIGN_STYLE", "Manual");
    block = upsertSetting(block, "CODE_SIGN_IDENTITY", "Apple Distribution");
    block = upsertSetting(block, "PROVISIONING_PROFILE_SPECIFIER", prof.name);
  } else {
    block = block.replace(/^\t+CODE_SIGN_IDENTITY = [^;]+;\n/gm, "");
    block = block.replace(/^\t+PROVISIONING_PROFILE_SPECIFIER = [^;]+;\n/gm, "");
  }
  pbx = pbx.replace(match[1], block);
}

if (manualProfiles) {
  pbx = pbx.replace(/ProvisioningStyle = Automatic;/g, "ProvisioningStyle = Manual;");
}

writeFileSync(pbxPath, pbx);

// 3. Render ExportOptions.plist
const exportOutPath = join(mobileDir, "ios/ExportOptions.plist");
if (manualProfiles && manualProfiles[bundleId] && manualProfiles[widgetBundleId]) {
  const esc = (s) =>
    String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>method</key>
\t<string>app-store-connect</string>
\t<key>destination</key>
\t<string>upload</string>
\t<key>signingStyle</key>
\t<string>manual</string>
\t<key>signingCertificate</key>
\t<string>Apple Distribution</string>
\t<key>teamID</key>
\t<string>${esc(teamId)}</string>
\t<key>provisioningProfiles</key>
\t<dict>
\t\t<key>${esc(bundleId)}</key>
\t\t<string>${esc(manualProfiles[bundleId].name)}</string>
\t\t<key>${esc(widgetBundleId)}</key>
\t\t<string>${esc(manualProfiles[widgetBundleId].name)}</string>
\t</dict>
\t<key>uploadSymbols</key>
\t<true/>
\t<key>manageAppVersionAndBuildNumber</key>
\t<false/>
</dict>
</plist>
`;
  writeFileSync(exportOutPath, plist);
} else {
  const templatePath = join(mobileDir, "ios/ExportOptions.plist.template");
  const exportPlist = readFileSync(templatePath, "utf8").replaceAll("__APPLE_TEAM_ID__", teamId);
  writeFileSync(exportOutPath, exportPlist);
}

console.log(
  JSON.stringify({
    ok: true,
    signingStyle: manualProfiles ? "manual" : "automatic",
    teamId,
    bundleId,
    widgetBundleId,
    appGroupId,
    marketingVersion: marketingVersion || "(unchanged)",
    buildNumber: buildNumber || "(unchanged)",
    exportOptions: exportOutPath,
  }),
);
