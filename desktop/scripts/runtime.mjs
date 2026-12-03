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
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { dedupeEmbeddedPgLibs, thinEmbeddedPgBinaries } = require("./pg-dedupe.cjs");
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

// 1) Deduplicate byte-identical versioned shared libraries inside @embedded-postgres/*/native/lib
// (upstream ships physical duplicates such as 3×55MB libicudata*.dylib) and thin universal macOS
// fat binaries (x86_64+arm64) to the target architecture. after-pack.cjs re-runs both inside the
// assembled app bundle in case electron-builder dereferences symlinks when copying extraResources.
const pgDedupe = dedupeEmbeddedPgLibs(nmRoot);
if (pgDedupe.linked > 0) {
  console.log(
    `[runtime] deduplicated ${pgDedupe.linked} @embedded-postgres shared lib(s) (saved ${(pgDedupe.savedBytes / (1024 * 1024)).toFixed(1)} MB)`,
  );
}
const pgThin = thinEmbeddedPgBinaries(nmRoot);
if (pgThin.thinned > 0) {
  console.log(
    `[runtime] thinned ${pgThin.thinned} universal @embedded-postgres Mach-O file(s) to ${process.arch} (saved ${(pgThin.savedBytes / (1024 * 1024)).toFixed(1)} MB)`,
  );
}

// 2) Strip unused heavy optional native binaries:
// - @deepseek-ai/libreoffice-kit-{wasm,darwin-*,linux-*,win32-*} & @trycua: unused desktop native extras
//   (keep the tiny 349 KB `@deepseek-ai/libreoffice-kit` JS wrapper so `@deepseek-ai/dsh-office-to-pdf` imports cleanly)
// - @anthropic-ai/claude-agent-sdk-{darwin,linux,win32}-*: 196MB bundled standalone `claude` CLI binary;
//   node/src/adapters/claude-sdk.ts always resolves the user's local `claude` CLI and passes pathToClaudeCodeExecutable.
for (const unused of [
  join(nmRoot, "@deepseek-ai", "libreoffice-kit-wasm"),
  join(nmRoot, "@deepseek-ai", "libreoffice-kit-darwin-arm64"),
  join(nmRoot, "@deepseek-ai", "libreoffice-kit-darwin-x64"),
  join(nmRoot, "@deepseek-ai", "libreoffice-kit-linux-x64"),
  join(nmRoot, "@deepseek-ai", "libreoffice-kit-linux-arm64"),
  join(nmRoot, "@deepseek-ai", "libreoffice-kit-win32-x64"),
  join(nmRoot, "@deepseek-ai", "libreoffice-kit-win32-arm64"),
  join(nmRoot, "@anthropic-ai", "claude-agent-sdk-darwin-arm64"),
  join(nmRoot, "@anthropic-ai", "claude-agent-sdk-darwin-x64"),
  join(nmRoot, "@anthropic-ai", "claude-agent-sdk-linux-x64"),
  join(nmRoot, "@anthropic-ai", "claude-agent-sdk-linux-arm64"),
  join(nmRoot, "@anthropic-ai", "claude-agent-sdk-linux-x64-musl"),
  join(nmRoot, "@anthropic-ai", "claude-agent-sdk-linux-arm64-musl"),
  join(nmRoot, "@anthropic-ai", "claude-agent-sdk-win32-x64"),
  join(nmRoot, "@anthropic-ai", "claude-agent-sdk-win32-arm64"),
  join(nmRoot, "@trycua"),
]) {
  if (existsSync(unused)) rmSync(unused, { recursive: true, force: true });
}

// 3) Strip cross-platform prebuilds & non-target architecture binaries (e.g. 73MB Windows .pdb files in node-pty).
const targetPair = `${process.platform}-${process.arch}`;
for (const prebuildsDir of [
  join(nmRoot, "node-pty", "prebuilds"),
  join(root, "packages", "node", "node_modules", "node-pty", "prebuilds"),
]) {
  if (!existsSync(prebuildsDir)) continue;
  for (const ent of readdirSync(prebuildsDir, { withFileTypes: true })) {
    if (ent.name !== targetPair) {
      rmSync(join(prebuildsDir, ent.name), { recursive: true, force: true });
    }
  }
}
const cuaBinDir = join(nmRoot, "@deepseek-ai", "dsh-experimental-cua-macos", "native", "bin");
if (existsSync(cuaBinDir)) {
  for (const ent of readdirSync(cuaBinDir, { withFileTypes: true })) {
    if (ent.name !== targetPair) {
      rmSync(join(cuaBinDir, ent.name), { recursive: true, force: true });
    }
  }
}
const piTuiNative = join(nmRoot, "@earendil-works", "pi-tui", "native");
if (existsSync(piTuiNative)) {
  for (const ent of readdirSync(piTuiNative, { withFileTypes: true })) {
    if (ent.name !== process.platform) {
      rmSync(join(piTuiNative, ent.name), { recursive: true, force: true });
    }
  }
}

// 4) Strip unused browser-only DSH Web UI / Chrome DevTools / Document Preview assets (~57 MB):
// AnywhereAI renders its own Orca frontend and runs DSH strictly headless (agents/runtime/host.mjs).
// - dsh-experimental-inspector/lib/devtools (25 MB Chrome DevTools + Lighthouse worker): purely static web UI
// - dsh-web-frontend/dist (5.7 MB): dsh-web-app only resolves package.json at boot; dist is request-time only
// - dsh-*/lib/client*.js (26.6 MB, incl. client.js, client.browser.js, 7.2 MB Excel + 6.9 MB PDF previewers):
//   stubbed to 2 bytes (`;\n`) so dsh-client-modules `statSync` baseline passes cleanly at boot for every declared entry
for (const unusedUi of [
  join(nmRoot, "@deepseek-ai", "dsh-experimental-inspector", "lib", "devtools"),
  join(nmRoot, "@deepseek-ai", "dsh-web-frontend", "dist"),
]) {
  if (existsSync(unusedUi)) rmSync(unusedUi, { recursive: true, force: true });
}
const dsScope = join(nmRoot, "@deepseek-ai");
if (existsSync(dsScope)) {
  let stubbedClientBundles = 0;
  for (const pkg of readdirSync(dsScope)) {
    const libDir = join(dsScope, pkg, "lib");
    if (!existsSync(libDir)) continue;
    let files;
    try { files = readdirSync(libDir); } catch { continue; }
    for (const file of files) {
      if (file === "client.js" || /^client\..+\.js$/.test(file)) {
        const full = join(libDir, file);
        try {
          if (lstatSync(full).isFile() && lstatSync(full).size > 16) {
            writeFileSync(full, ";\n", "utf8");
            stubbedClientBundles++;
          }
        } catch { /* ignore */ }
      }
    }
  }
  console.log(
    `[runtime] stripped unused DSH browser assets (stubbed ${stubbedClientBundles} client*.js bundles)`,
  );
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
      const lower = ent.name.toLowerCase();
      if (
        lower.endsWith(".map") ||
        lower.endsWith(".pdb") ||
        lower.endsWith(".d.ts") ||
        lower.endsWith(".d.mts") ||
        lower.endsWith(".d.cts") ||
        lower.endsWith(".tsbuildinfo") ||
        (!full.includes("@anywhereai") &&
          (lower === "readme.md" ||
            lower === "readme.zh.md" ||
            lower === "readme.i18n.yaml" ||
            lower === "changelog.md" ||
            lower === "history.md"))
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
