// Own desktop runtime builder: pinned production package closure, external to asar for PostgreSQL executables.
import {
  cpSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const desktop = fileURLToPath(new URL("../", import.meta.url)),
  platform = join(desktop, ".."),
  root = join(desktop, "runtime");
rmSync(join(root, "packages"), { recursive: true, force: true });
mkdirSync(join(root, "packages"), { recursive: true });
for (const [name, rel] of [
  ["core", "server/core"],
  ["node", "node"],
  ["docs", "packages/docs"],
  ["protocol", "packages/protocol"],
  ["agents", "agents"],
]) {
  const dest = join(root, "packages", name);
  mkdirSync(dest, { recursive: true });
  cpSync(join(platform, rel, "dist"), join(dest, "dist"), { recursive: true });
  const pkg = JSON.parse(
    readFileSync(join(platform, rel, "package.json"), "utf8"),
  );
  delete pkg.devDependencies;
  delete pkg.optionalDependencies;
  delete pkg.scripts;
  writeFileSync(
    join(dest, "package.json"),
    JSON.stringify(pkg, null, 2) + "\n",
  );
  if (name === "agents") cpSync(join(platform, rel, "runtime"), join(dest, "runtime"), { recursive: true });
  if (name === "core")
    cpSync(join(platform, rel, "migrations"), join(dest, "migrations"), {
      recursive: true,
    });
}
rmSync(join(root, "skills"), { recursive: true, force: true });
if (existsSync(join(platform, "skills"))) {
  cpSync(join(platform, "skills"), join(root, "skills"), { recursive: true });
}
cpSync(join(desktop, "runtime-package.json"), join(root, "package.json"));
const lock = join(desktop, "runtime-package-lock.json");
const runNpm = (args, cwd) => {
  if (process.platform === "win32") {
    execFileSync("cmd.exe", ["/d", "/s", "/c", "npm", ...args], {
      cwd,
      stdio: "inherit",
    });
  } else {
    execFileSync("npm", args, { cwd, stdio: "inherit" });
  }
};
if (process.argv.includes("--lock")) {
  runNpm(
    [
      "install",
      "--package-lock-only",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ],
    root,
  );
  cpSync(join(root, "package-lock.json"), lock);
}
if (!existsSync(lock))
  throw new Error(
    "Generate the pinned desktop runtime lock first: node scripts/runtime.mjs --lock",
  );
cpSync(lock, join(root, "package-lock.json"));
runNpm(
  ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
  root,
);
const pgPlatform = process.platform === "win32" ? "windows" : process.platform;
const hydrate = join(
  root,
  "node_modules",
  "@embedded-postgres",
  pgPlatform + "-" + process.arch,
  "scripts",
  "hydrate-symlinks.js",
);
if (existsSync(hydrate))
  execFileSync(process.execPath, [hydrate], { cwd: root, stdio: "inherit" });

// Scheme A slimming: strip unused heavy native extras and dev/doc/map files from packaged runtime
// while preserving @embedded-postgres, dsh, dsh-web-app, ds-bot, sherpa-onnx, node-pty and @anywhereai/*.
const nmRoot = join(root, "node_modules");
for (const unused of [
  join(nmRoot, "@deepseek-ai", "libreoffice-kit"),
  join(nmRoot, "@deepseek-ai", "libreoffice-kit-darwin-arm64"),
  join(nmRoot, "@deepseek-ai", "libreoffice-kit-darwin-x64"),
  join(nmRoot, "@deepseek-ai", "libreoffice-kit-linux-x64"),
  join(nmRoot, "@deepseek-ai", "libreoffice-kit-linux-arm64"),
  join(nmRoot, "@deepseek-ai", "libreoffice-kit-win32-x64"),
  join(nmRoot, "@trycua"),
]) {
  if (existsSync(unused)) rmSync(unused, { recursive: true, force: true });
}
const pruneDir = (dir) => {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    const full = join(dir, ent.name);
    let st;
    try { st = lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink()) {
      if (!existsSync(full)) rmSync(full, { force: true });
      continue;
    }
    if (st.isDirectory()) {
      if (
        !full.includes("@embedded-postgres") &&
        !full.includes("@anywhereai") &&
        (ent.name === "__tests__" ||
          ent.name === "tests" ||
          ent.name === "test" ||
          ent.name === "docs" ||
          ent.name === "example" ||
          ent.name === "examples" ||
          ent.name === ".github")
      ) {
        rmSync(full, { recursive: true, force: true });
        continue;
      }
      pruneDir(full);
    } else if (st.isFile()) {
      if (
        ent.name.endsWith(".map") ||
        ent.name.endsWith(".d.ts") ||
        ent.name.endsWith(".d.mts") ||
        ent.name.endsWith(".d.cts") ||
        ent.name.endsWith(".tsbuildinfo")
      ) {
        rmSync(full, { force: true });
      }
    }
  }
};
pruneDir(nmRoot);
console.log(
  "Desktop runtime prepared & slimmed for " + process.platform + "/" + process.arch,
);
