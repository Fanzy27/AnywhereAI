// Own desktop runtime builder: pinned production package closure, external to asar for PostgreSQL executables.
import {
  chmodSync,
  cpSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { dedupeEmbeddedPgLibs, thinEmbeddedPgBinaries } = require("./pg-dedupe.cjs");

export const WORKSPACE_PACKAGES = Object.freeze([
  ["core", "server/core"],
  ["node", "node"],
  ["docs", "packages/docs"],
  ["protocol", "packages/protocol"],
  ["agents", "agents"],
]);

export const FEATURED_PLUGIN_DIRS = Object.freeze([
  "community-git-worktree",
  "community-literature",
]);

const PRUNABLE_SUBDIRS = new Set([
  "__tests__",
  "tests",
  "test",
  "docs",
  "example",
  "examples",
  ".github",
]);

function stripPrebuildsDir(prebuildsDir, keepName) {
  if (!existsSync(prebuildsDir)) return;
  for (const ent of readdirSync(prebuildsDir, { withFileTypes: true })) {
    if (ent.name !== keepName) {
      rmSync(join(prebuildsDir, ent.name), { recursive: true, force: true });
    }
  }
}

export function isDshBrowserClientFile(file) {
  if (file === "client.node.js" || file.startsWith("client.node.")) return false;
  return file === "client.js" || /^client\..+\.js$/.test(file);
}

/**
 * Stages the compiled workspace packages (`core`, `node`, `docs`, `protocol`, `agents`) and shared `skills/`
 * into `runtimeRoot/packages/` and `runtimeRoot/skills/`.
 */
export function copyRuntimePackages(platformDir, runtimeRoot) {
  rmSync(join(runtimeRoot, "packages"), { recursive: true, force: true });
  mkdirSync(join(runtimeRoot, "packages"), { recursive: true });
  for (const [name, rel] of WORKSPACE_PACKAGES) {
    const srcRoot = join(platformDir, rel);
    const dest = join(runtimeRoot, "packages", name);
    mkdirSync(dest, { recursive: true });
    cpSync(join(srcRoot, "dist"), join(dest, "dist"), { recursive: true });
    const pkg = JSON.parse(readFileSync(join(srcRoot, "package.json"), "utf8"));
    delete pkg.devDependencies;
    delete pkg.optionalDependencies;
    delete pkg.scripts;
    writeFileSync(join(dest, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
    if (name === "agents") {
      cpSync(join(srcRoot, "runtime"), join(dest, "runtime"), { recursive: true });
      const patchFile = join(srcRoot, "cordis.patch.yml");
      if (existsSync(patchFile)) cpSync(patchFile, join(dest, "cordis.patch.yml"));
    }
    if (name === "core") {
      cpSync(join(srcRoot, "migrations"), join(dest, "migrations"), { recursive: true });
    }
  }
  rmSync(join(runtimeRoot, "skills"), { recursive: true, force: true });
  if (existsSync(join(platformDir, "skills"))) {
    cpSync(join(platformDir, "skills"), join(runtimeRoot, "skills"), { recursive: true });
  }
  rmSync(join(runtimeRoot, "plugins"), { recursive: true, force: true });
  const assertNoSymlinksInDir = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        throw new Error(`Refusing to stage symlink inside featured plugin: ${full}`);
      }
      if (ent.isDirectory()) assertNoSymlinksInDir(full);
    }
  };
  for (const name of FEATURED_PLUGIN_DIRS) {
    const srcPlugin = join(platformDir, "plugins", name);
    if (!existsSync(srcPlugin) || lstatSync(srcPlugin).isSymbolicLink()) {
      throw new Error(`Missing or symlinked flagship plugin directory: plugins/${name}`);
    }
    const destPlugin = join(runtimeRoot, "plugins", name);
    mkdirSync(destPlugin, { recursive: true });
    for (const entry of ["manifest.json", "sidecar.mjs", "web-dist"]) {
      const srcEntry = join(srcPlugin, entry);
      if (!existsSync(srcEntry)) {
        throw new Error(`Missing required flagship plugin asset: plugins/${name}/${entry}`);
      }
      const st = lstatSync(srcEntry);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to stage symlinked flagship plugin asset: plugins/${name}/${entry}`);
      }
      if (entry === "web-dist") {
        if (!st.isDirectory()) {
          throw new Error(`Flagship plugin asset plugins/${name}/web-dist must be a directory`);
        }
        assertNoSymlinksInDir(srcEntry);
      } else if (!st.isFile() || st.size === 0) {
        throw new Error(`Flagship plugin asset plugins/${name}/${entry} must be a non-empty regular file`);
      }
      cpSync(srcEntry, join(destPlugin, entry), { recursive: true });
    }
  }
}

/**
 * Scheme A slimming: strip unused heavy native extras, cross-OS/cross-arch prebuilds, browser-only DSH bundles,
 * and dev/doc/map files from packaged runtime while preserving `@embedded-postgres`, `dsh`, `dsh-web-app`, `ds-bot`,
 * `sherpa-onnx`, `node-pty`, Node.js `client.node.js` exports, and `@anywhereai/*`.
 */
export function slimDesktopRuntime(runtimeRoot, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const silent = opts.silent === true;
  const log = (...args) => {
    if (!silent) console.log(...args);
  };

  const nmRoot = join(runtimeRoot, "node_modules");
  if (!existsSync(nmRoot)) {
    return { pgDedupe: { linked: 0, savedBytes: 0, dirsScanned: 0 }, pgThin: { thinned: 0, savedBytes: 0, failed: 0, errors: [] }, stubbedClientBundles: 0, removedDanglingSymlinks: 0 };
  }

  // 1) Deduplicate byte-identical versioned shared libraries inside @embedded-postgres/*/native/lib
  // (upstream ships physical duplicates such as 3×55MB libicudata*.dylib) and thin universal macOS
  // fat binaries (x86_64+arm64) to the target architecture. after-pack.cjs re-runs both inside the
  // assembled app bundle in case electron-builder dereferences symlinks when copying extraResources.
  const pgDedupe = dedupeEmbeddedPgLibs(nmRoot, { platform });
  if (pgDedupe.linked > 0) {
    log(
      `[runtime] deduplicated ${pgDedupe.linked} @embedded-postgres shared lib(s) (saved ${(pgDedupe.savedBytes / (1024 * 1024)).toFixed(1)} MB)`,
    );
  }
  const pgThin = thinEmbeddedPgBinaries(nmRoot, { platform, arch, ...(opts.lipoBin ? { lipoBin: opts.lipoBin } : {}) });
  if (pgThin.thinned > 0) {
    log(
      `[runtime] thinned ${pgThin.thinned} universal @embedded-postgres Mach-O file(s) to ${arch} (saved ${(pgThin.savedBytes / (1024 * 1024)).toFixed(1)} MB)`,
    );
  }
  if (pgThin.failed > 0 && !silent) {
    console.warn(`[runtime] warning: lipo failed on ${pgThin.failed} Mach-O file(s): ${pgThin.errors[0]?.message || "unknown error"}`);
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
  const targetPair = `${platform}-${arch}`;
  stripPrebuildsDir(join(nmRoot, "node-pty", "prebuilds"), targetPair);
  stripPrebuildsDir(join(runtimeRoot, "packages", "node", "node_modules", "node-pty", "prebuilds"), targetPair);

  const cuaBinDir = join(nmRoot, "@deepseek-ai", "dsh-experimental-cua-macos", "native", "bin");
  stripPrebuildsDir(cuaBinDir, targetPair);

  const piTuiNative = join(nmRoot, "@earendil-works", "pi-tui", "native");
  if (existsSync(piTuiNative)) {
    stripPrebuildsDir(piTuiNative, platform);
    stripPrebuildsDir(join(piTuiNative, platform, "prebuilds"), targetPair);
  }

  // 4) Strip unused browser-only DSH Web UI / Chrome DevTools / Document Preview assets (~57 MB):
  // AnywhereAI renders its own Orca frontend and runs DSH strictly headless (agents/runtime/host.mjs).
  // - dsh-experimental-inspector/lib/devtools (25 MB Chrome DevTools + Lighthouse worker): purely static web UI
  // - dsh-web-frontend/dist (5.7 MB): dsh-web-app only resolves package.json at boot; dist is request-time only
  // - dsh-*/lib/client*.js (26.6 MB, incl. client.js, client.browser.js, 7.2 MB Excel + 6.9 MB PDF previewers):
  //   stubbed to 2 bytes (`;\n`) so dsh-client-modules `statSync` baseline passes cleanly at boot for every declared entry.
  //   NEVER stub `client.node.js` / `client.node.*.js` — those are Node.js runtime exports!
  for (const unusedUi of [
    join(nmRoot, "@deepseek-ai", "dsh-experimental-inspector", "lib", "devtools"),
    join(nmRoot, "@deepseek-ai", "dsh-web-frontend", "dist"),
  ]) {
    if (existsSync(unusedUi)) rmSync(unusedUi, { recursive: true, force: true });
  }
  const dsScope = join(nmRoot, "@deepseek-ai");
  let stubbedClientBundles = 0;
  if (existsSync(dsScope)) {
    for (const pkg of readdirSync(dsScope)) {
      const libDir = join(dsScope, pkg, "lib");
      if (!existsSync(libDir)) continue;
      let files;
      try { files = readdirSync(libDir); } catch { continue; }
      for (const file of files) {
        if (!isDshBrowserClientFile(file)) continue;
        const full = join(libDir, file);
        try {
          const st = lstatSync(full);
          if (st.isFile() && st.size > 16) {
            writeFileSync(full, ";\n", "utf8");
            stubbedClientBundles++;
          }
        } catch { /* ignore */ }
      }
    }
    log(
      `[runtime] stripped unused DSH browser assets (stubbed ${stubbedClientBundles} client*.js bundles)`,
    );
  }

  // 5) Package-boundary-safe recursive prune of docs/tests/maps/pdbs + nested node-pty prebuilds.
  // Use Dirent flags directly (avoids ~40k redundant lstatSync syscalls) and collect symlinks for a fast post-prune sweep.
  const nestedSpawnHelpers = [];
  const seenSymlinks = [];
  const pruneDir = (dir, depthFromNm, insideScope) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        seenSymlinks.push(full);
        continue;
      }
      if (ent.isDirectory()) {
        if (ent.name === "node_modules") {
          const nestedPrebuilds = join(full, "node-pty", "prebuilds");
          stripPrebuildsDir(nestedPrebuilds, targetPair);
          const nestedHelper = join(nestedPrebuilds, targetPair, "spawn-helper");
          if (existsSync(nestedHelper)) nestedSpawnHelpers.push(nestedHelper);
          pruneDir(full, 0, false);
          continue;
        }
        const isPkgBoundary =
          (depthFromNm === 0 && !ent.name.startsWith("@")) ||
          (depthFromNm === 1 && insideScope);
        if (
          !isPkgBoundary &&
          !full.includes("@embedded-postgres") &&
          !full.includes("@anywhereai") &&
          PRUNABLE_SUBDIRS.has(ent.name)
        ) {
          rmSync(full, { recursive: true, force: true });
          continue;
        }
        if (depthFromNm === 0 && ent.name.startsWith("@")) {
          pruneDir(full, 1, true);
        } else {
          pruneDir(full, depthFromNm + 1, false);
        }
      } else if (ent.isFile()) {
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
  pruneDir(nmRoot, 0, false);

  // 6) Fast post-prune dangling symlink sweep (re-checks every recorded symlink, including `.bin/` visited before pruning).
  let removedDanglingSymlinks = 0;
  for (const linkPath of seenSymlinks) {
    try {
      if (lstatSync(linkPath).isSymbolicLink() && !existsSync(linkPath)) {
        rmSync(linkPath, { force: true });
        removedDanglingSymlinks++;
      }
    } catch { /* already removed */ }
  }

  // 7) Restore executable bits on POSIX helper binaries skipped by `npm ci --ignore-scripts`.
  if (platform !== "win32") {
    const pgPlatform = platform;
    const execCandidates = [
      join(nmRoot, "@vscode", `ripgrep-${targetPair}`, "bin", "rg"),
      join(nmRoot, "@deepseek-ai", `node-addon-system-${targetPair}`, "bin", "landlock-run"),
      join(nmRoot, "node-pty", "prebuilds", targetPair, "spawn-helper"),
      join(runtimeRoot, "packages", "node", "node_modules", "node-pty", "prebuilds", targetPair, "spawn-helper"),
      join(nmRoot, "@embedded-postgres", `${pgPlatform}-${arch}`, "native", "bin", "postgres"),
      join(nmRoot, "@embedded-postgres", `${pgPlatform}-${arch}`, "native", "bin", "initdb"),
      join(nmRoot, "@embedded-postgres", `${pgPlatform}-${arch}`, "native", "bin", "pg_ctl"),
      ...nestedSpawnHelpers,
    ];
    for (const binPath of execCandidates) {
      try {
        if (existsSync(binPath) && lstatSync(binPath).isFile()) {
          chmodSync(binPath, 0o755);
        }
      } catch { /* ignore */ }
    }
  }

  return { pgDedupe, pgThin, stubbedClientBundles, removedDanglingSymlinks };
}

function runNpm(args, cwd) {
  const npmExecPath = process.env.npm_execpath;
  if (
    process.platform === "win32" &&
    npmExecPath &&
    /\.(?:c?m?js)$/i.test(npmExecPath) &&
    existsSync(npmExecPath)
  ) {
    execFileSync(process.execPath, [npmExecPath, ...args], {
      cwd,
      stdio: "inherit",
    });
    return;
  }
  if (process.platform === "win32") {
    execFileSync("cmd.exe", ["/d", "/s", "/c", "npm", ...args], {
      cwd,
      stdio: "inherit",
    });
  } else {
    execFileSync("npm", args, { cwd, stdio: "inherit" });
  }
}

export function buildDesktopRuntime(argv = process.argv.slice(2)) {
  const desktop = fileURLToPath(new URL("../", import.meta.url));
  const platform = join(desktop, "..");
  const root = join(desktop, "runtime");

  copyRuntimePackages(platform, root);

  cpSync(join(desktop, "runtime-package.json"), join(root, "package.json"));
  const lock = join(desktop, "runtime-package-lock.json");
  if (argv.includes("--lock")) {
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
  if (!existsSync(lock)) {
    throw new Error(
      "Generate the pinned desktop runtime lock first: node scripts/runtime.mjs --lock",
    );
  }
  cpSync(lock, join(root, "package-lock.json"));
  runNpm(
    ["ci", "--omit=dev", "--include=optional", "--ignore-scripts", "--no-audit", "--no-fund"],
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
  if (existsSync(hydrate)) {
    execFileSync(process.execPath, [hydrate], { cwd: root, stdio: "inherit" });
  }

  slimDesktopRuntime(root, { platform: process.platform, arch: process.arch });
  console.log(
    "Desktop runtime prepared & slimmed for " + process.platform + "/" + process.arch,
  );
}

const isDirectRun =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  buildDesktopRuntime(process.argv.slice(2));
}
