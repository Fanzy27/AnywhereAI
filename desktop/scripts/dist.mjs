// Host-aware desktop packager wrapper around runtime preparation, web build, and electron-builder.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = fileURLToPath(new URL("../", import.meta.url));
const argv = process.argv.slice(2);

const PLATFORMS = new Set(["--mac", "--win", "--linux"]);
const ARCHES = new Set(["--arm64", "--x64", "--ia32", "--armv7l"]);

let platformFlag = null;
const archFlags = [];
let unsigned = process.env.CSC_IDENTITY_AUTO_DISCOVERY === "false";
let skipRuntime = false;
let skipWeb = false;
const passthrough = [];

for (const arg of argv) {
  if (PLATFORMS.has(arg)) {
    platformFlag = arg;
  } else if (ARCHES.has(arg)) {
    archFlags.push(arg);
  } else if (arg === "--unsigned") {
    unsigned = true;
  } else if (arg === "--skip-runtime") {
    skipRuntime = true;
  } else if (arg === "--skip-web") {
    skipWeb = true;
  } else {
    passthrough.push(arg);
  }
}

if (!platformFlag) {
  if (process.platform === "darwin") platformFlag = "--mac";
  else if (process.platform === "win32") platformFlag = "--win";
  else platformFlag = "--linux";
}

if (archFlags.length === 0) {
  if (platformFlag === "--win") {
    archFlags.push("--x64");
  } else {
    archFlags.push(process.arch === "arm64" ? "--arm64" : "--x64");
  }
}

const childEnv = { ...process.env };
if (unsigned) {
  childEnv.CSC_IDENTITY_AUTO_DISCOVERY = "false";
}

if (!skipRuntime) {
  execFileSync(process.execPath, [join(desktopDir, "scripts", "runtime.mjs")], {
    cwd: desktopDir,
    env: childEnv,
    stdio: "inherit",
  });
}

if (!skipWeb) {
  if (process.platform === "win32") {
    execFileSync("cmd.exe", ["/d", "/s", "/c", "npm", "run", "web"], {
      cwd: desktopDir,
      env: childEnv,
      stdio: "inherit",
    });
  } else {
    execFileSync("npm", ["run", "web"], {
      cwd: desktopDir,
      env: childEnv,
      stdio: "inherit",
    });
  }
}

const builderCli = join(
  desktopDir,
  "node_modules",
  "electron-builder",
  "cli.js",
);
if (!existsSync(builderCli)) {
  throw new Error(
    `electron-builder CLI not found at ${builderCli}. Run npm ci/install in desktop/ first.`,
  );
}

const builderArgs = [platformFlag, ...archFlags];
if (unsigned && platformFlag === "--mac") {
  builderArgs.push("-c.mac.identity=null");
}
builderArgs.push(...passthrough);

execFileSync(process.execPath, [builderCli, ...builderArgs], {
  cwd: desktopDir,
  env: childEnv,
  stdio: "inherit",
});
