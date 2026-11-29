// Own desktop runtime builder: pinned production package closure, external to asar for PostgreSQL executables.
import {
  cpSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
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
cpSync(join(desktop, "runtime-package.json"), join(root, "package.json"));
const lock = join(desktop, "runtime-package-lock.json");
if (process.argv.includes("--lock")) {
  execFileSync(
    "npm",
    [
      "install",
      "--package-lock-only",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ],
    { cwd: root, stdio: "inherit" },
  );
  cpSync(join(root, "package-lock.json"), lock);
}
if (!existsSync(lock))
  throw new Error(
    "Generate the pinned desktop runtime lock first: node scripts/runtime.mjs --lock",
  );
cpSync(lock, join(root, "package-lock.json"));
execFileSync(
  "npm",
  ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
  { cwd: root, stdio: "inherit" },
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
console.log(
  "Desktop runtime prepared for " + process.platform + "/" + process.arch,
);
