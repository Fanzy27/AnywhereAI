// Host-aware desktop packager wrapper around runtime preparation, web build, and electron-builder.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PLATFORMS = new Set(["--mac", "--win", "--linux"]);
const ARCHES = new Set(["--arm64", "--x64", "--ia32", "--armv7l"]);

export function resolveDistPlan(argv = [], opts = {}) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const env = opts.env ?? process.env;

  let platformFlag = null;
  const archFlags = [];
  let unsigned = env.CSC_IDENTITY_AUTO_DISCOVERY === "false";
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
    if (platform === "darwin") platformFlag = "--mac";
    else if (platform === "win32") platformFlag = "--win";
    else platformFlag = "--linux";
  }

  if (archFlags.length === 0) {
    if (platformFlag === "--win") {
      archFlags.push("--x64");
    } else {
      archFlags.push(arch === "arm64" ? "--arm64" : "--x64");
    }
  }

  const childEnv = { ...env };
  if (unsigned) {
    childEnv.CSC_IDENTITY_AUTO_DISCOVERY = "false";
    // Strip inherited signing credentials so unsigned builds never confuse electron-builder or after-pack.cjs.
    delete childEnv.CSC_LINK;
    delete childEnv.CSC_KEY_PASSWORD;
    delete childEnv.CSC_NAME;
  }

  const builderArgs = [platformFlag, ...archFlags];
  if (unsigned && platformFlag === "--mac") {
    builderArgs.push("-c.mac.identity=null");
  }
  builderArgs.push(...passthrough);

  return {
    platformFlag,
    archFlags,
    unsigned,
    skipRuntime,
    skipWeb,
    childEnv,
    builderArgs,
  };
}

function runNpmRunWeb(desktopDir, childEnv) {
  const npmExecPath = childEnv.npm_execpath;
  if (
    process.platform === "win32" &&
    npmExecPath &&
    /\.(?:c?m?js)$/i.test(npmExecPath) &&
    existsSync(npmExecPath)
  ) {
    execFileSync(process.execPath, [npmExecPath, "run", "web"], {
      cwd: desktopDir,
      env: childEnv,
      stdio: "inherit",
    });
    return;
  }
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

export function runDist(argv = process.argv.slice(2)) {
  const desktopDir = fileURLToPath(new URL("../", import.meta.url));
  const plan = resolveDistPlan(argv);

  if (!plan.skipRuntime) {
    execFileSync(process.execPath, [join(desktopDir, "scripts", "runtime.mjs")], {
      cwd: desktopDir,
      env: plan.childEnv,
      stdio: "inherit",
    });
  }

  if (!plan.skipWeb) {
    runNpmRunWeb(desktopDir, plan.childEnv);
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

  execFileSync(process.execPath, [builderCli, ...plan.builderArgs], {
    cwd: desktopDir,
    env: plan.childEnv,
    stdio: "inherit",
  });
}

const isDirectRun =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  runDist(process.argv.slice(2));
}
