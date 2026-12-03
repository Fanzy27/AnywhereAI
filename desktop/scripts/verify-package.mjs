// Verifies the packaged macOS .app (and .dmg if built) contains valid icon.icns, Info.plist CFBundleIconFile,
// web/node resources, and matching-arch embedded-postgres binaries.
import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = fileURLToPath(new URL("../", import.meta.url));
const distDir = join(desktopDir, "dist");
const argv = process.argv.slice(2);

let arch = null;
let requireDmg = false;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--arch" && argv[i + 1]) {
    arch = argv[++i];
  } else if (argv[i].startsWith("--arch=")) {
    arch = argv[i].slice("--arch=".length);
  } else if (argv[i] === "--require-dmg") {
    requireDmg = true;
  }
}

if (!arch) {
  const hostArch = process.arch === "arm64" ? "arm64" : "x64";
  if (existsSync(join(distDir, `mac-${hostArch}`, "AnywhereAI.app"))) {
    arch = hostArch;
  } else if (existsSync(join(distDir, "mac-arm64", "AnywhereAI.app"))) {
    arch = "arm64";
  } else if (existsSync(join(distDir, "mac-x64", "AnywhereAI.app")) || existsSync(join(distDir, "mac", "AnywhereAI.app"))) {
    arch = "x64";
  } else {
    arch = hostArch;
  }
}

const results = [];
const check = (name, ok, detail = "") => {
  results.push(Boolean(ok));
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
};

const appCandidates = [
  join(distDir, `mac-${arch}`, "AnywhereAI.app"),
  ...(arch === "x64" ? [join(distDir, "mac", "AnywhereAI.app")] : []),
];
const appPath = appCandidates.find((p) => existsSync(p)) ?? appCandidates[0];
check("macOS .app bundle exists", existsSync(appPath), appPath);

if (!existsSync(appPath)) {
  process.exit(1);
}

const contentsDir = join(appPath, "Contents");
const resourcesDir = join(contentsDir, "Resources");

// 1. Verify Info.plist CFBundleIconFile
const plistPath = join(contentsDir, "Info.plist");
let iconFileProp = "";
if (existsSync(plistPath)) {
  try {
    const raw = execFileSync("plutil", ["-convert", "json", "-o", "-", plistPath], {
      encoding: "utf8",
    });
    const plist = JSON.parse(raw);
    iconFileProp = typeof plist.CFBundleIconFile === "string" ? plist.CFBundleIconFile.trim() : "";
  } catch (err) {
    console.error("Failed to parse Info.plist:", err.message);
  }
}
check("Info.plist has CFBundleIconFile", iconFileProp.length > 0, `CFBundleIconFile=${JSON.stringify(iconFileProp)}`);

const expectedPlistIcon = iconFileProp.endsWith(".icns") ? iconFileProp : `${iconFileProp}.icns`;
const icnsPath = join(resourcesDir, "icon.icns");
check(
  "Contents/Resources/icon.icns exists and matches CFBundleIconFile",
  existsSync(icnsPath) &&
    statSync(icnsPath).size > 0 &&
    Boolean(iconFileProp) &&
    existsSync(join(resourcesDir, expectedPlistIcon)),
  existsSync(icnsPath) ? `${statSync(icnsPath).size} bytes` : "missing",
);

// 2. Validate icon.icns via iconutil -c iconset in isolated temp dir
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "aa-verify-icns-")));
try {
  const iconsetDir = join(tmp, "icon.iconset");
  let iconsetFiles = [];
  let iconutilOk = false;
  try {
    execFileSync("iconutil", ["-c", "iconset", icnsPath, "-o", iconsetDir], {
      stdio: "pipe",
    });
    iconsetFiles = readdirSync(iconsetDir).filter((f) => f.endsWith(".png"));
    iconutilOk = iconsetFiles.length >= 6 && iconsetFiles.includes("icon_512x512@2x.png");
  } catch (err) {
    console.error("iconutil failed:", err.stderr?.toString?.() || err.message);
  }
  check(
    "iconutil -c iconset extracts valid PNG layers",
    iconutilOk,
    `${iconsetFiles.length} layers (${iconsetFiles.slice(0, 4).join(", ")}${iconsetFiles.length > 4 ? ", …" : ""})`,
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// 3. Verify embedded-postgres darwin-<arch> binaries
const pgBinDir = join(
  resourcesDir,
  "runtime",
  "node_modules",
  "@embedded-postgres",
  `darwin-${arch}`,
  "native",
  "bin",
);
const postgresBin = join(pgBinDir, "postgres");
const initdbBin = join(pgBinDir, "initdb");
let pgExecOk = false;
if (existsSync(postgresBin) && existsSync(initdbBin)) {
  try {
    accessSync(postgresBin, constants.X_OK);
    accessSync(initdbBin, constants.X_OK);
    pgExecOk = true;
  } catch {
    pgExecOk = false;
  }
}
check(
  `embedded-postgres darwin-${arch} binaries executable`,
  pgExecOk,
  postgresBin,
);

// 4. Verify core web & runtime resources
check("packaged web/index.html exists", existsSync(join(resourcesDir, "web", "index.html")));
check(
  "packaged runtime node/dist/index.js exists",
  existsSync(join(resourcesDir, "runtime", "packages", "node", "dist", "index.js")),
);
check(
  "packaged runtime core/dist/index.js exists",
  existsSync(join(resourcesDir, "runtime", "packages", "core", "dist", "index.js")),
);

// 5. Verify .dmg if built (or required)
const dmgCandidates = readdirSync(distDir)
  .filter((f) => f.endsWith(".dmg"))
  .filter((f) => (arch === "arm64" ? f.includes("arm64") : !f.includes("arm64") || f.includes("x64")));
if (dmgCandidates.length > 0 || requireDmg) {
  const dmgPath = dmgCandidates[0] ? join(distDir, dmgCandidates[0]) : join(distDir, `AnywhereAI-*-${arch}.dmg`);
  let dmgOk = false;
  let dmgDetail = "missing";
  if (dmgCandidates[0] && existsSync(dmgPath) && statSync(dmgPath).size > 0) {
    try {
      execFileSync("hdiutil", ["verify", dmgPath], { stdio: "pipe" });
      dmgOk = true;
      dmgDetail = `${dmgCandidates[0]} (${statSync(dmgPath).size} bytes)`;
    } catch (err) {
      dmgDetail = `hdiutil verify failed: ${err.stderr?.toString?.() || err.message}`;
    }
  }
  check("macOS .dmg artifact verified", dmgOk, dmgDetail);
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} package checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
