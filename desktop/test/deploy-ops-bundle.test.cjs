"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const VERIFY_SCRIPT = path.join(REPO_ROOT, "ops", "verify-server-bundle.mjs");
const BUILD_SCRIPT = path.join(REPO_ROOT, "ops", "build-server-bundle.mjs");

let modPromise = null;
function loadVerifier() {
  if (!modPromise) {
    modPromise = import(pathToFileURL(VERIFY_SCRIPT).href);
  }
  return modPromise;
}

function makeElfHeader(arch) {
  // Minimal 64-byte ELF64 little-endian header with matching e_machine (62=x86_64, 183=aarch64).
  const buf = Buffer.alloc(64, 0);
  buf[0] = 0x7f;
  buf[1] = 0x45; // E
  buf[2] = 0x4c; // L
  buf[3] = 0x46; // F
  buf[4] = 2; // ELFCLASS64
  buf[5] = 1; // ELFDATA2LSB
  buf[6] = 1; // EV_CURRENT
  buf.writeUInt16LE(3, 16); // ET_DYN
  buf.writeUInt16LE(arch === "arm64" ? 183 : 62, 18); // e_machine
  return buf;
}

function makeMachoHeader() {
  const buf = Buffer.alloc(32, 0);
  buf.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64 (little-endian -> cf fa ed fe)
  return buf;
}

function makePeHeader() {
  const buf = Buffer.alloc(64, 0);
  buf[0] = 0x4d; // M
  buf[1] = 0x5a; // Z
  return buf;
}

function makePkg(nmDir, pkgName, manifest = {}, files = {}) {
  const dir = path.join(nmDir, pkgName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: pkgName, version: "1.0.0", ...manifest }, null, 2),
  );
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return dir;
}

async function makeValidStage(arch = "x64", parentDir = null, { realElf = false } = {}) {
  const { REQUIRED_SERVER_PACKAGES } = await loadVerifier();
  const base = parentDir || fs.mkdtempSync(path.join(os.tmpdir(), "aa-deploy-bundle-"));
  const stage = parentDir ? path.join(parentDir, "stage") : base;
  const nm = path.join(stage, "node_modules");
  fs.mkdirSync(nm, { recursive: true });

  for (const pkg of REQUIRED_SERVER_PACKAGES) {
    makePkg(nm, pkg);
  }

  const binContent = realElf ? makeElfHeader(arch) : "stub";
  const addonContent = realElf ? makeElfHeader(arch) : "stub";

  const executables = [
    path.join(nm, "@embedded-postgres", `linux-${arch}`, "native", "bin", "postgres"),
    path.join(nm, "@deepseek-ai", `node-addon-system-linux-${arch}`, "bin", "landlock-run"),
    path.join(nm, "@vscode", `ripgrep-linux-${arch}`, "bin", "rg"),
  ];
  const addons = [
    path.join(nm, `node-addon-require-builtin-linux-${arch}-gnu`, "prebuilt", `linux-${arch}-gnu.node`),
    path.join(nm, "@deepseek-ai", `node-addon-system-linux-${arch}`, "bin", "glibc", "system.node"),
    path.join(nm, "@img", `sharp-linux-${arch}`, "lib", "sharp.node"),
    path.join(nm, "node-pty", "prebuilds", `linux-${arch}`, "pty.node"),
  ];

  for (const p of executables) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, binContent);
    if (realElf) fs.chmodSync(p, 0o755);
  }
  for (const p of addons) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, addonContent);
  }

  makePkg(nm, "node-addon-require-builtin");
  makePkg(nm, "@deepseek-ai/node-addon-system");
  makePkg(nm, "sharp");
  makePkg(nm, "@vscode/ripgrep");

  for (const [pluginName, expectedId] of [
    ["community-git-worktree", "community.git-worktree"],
    ["community-literature", "community.literature"],
  ]) {
    const pDir = path.join(stage, "plugins", pluginName);
    fs.mkdirSync(path.join(pDir, "web-dist"), { recursive: true });
    fs.writeFileSync(path.join(pDir, "manifest.json"), JSON.stringify({ id: expectedId }));
    fs.writeFileSync(path.join(pDir, "sidecar.mjs"), "export {};\n");
    fs.writeFileSync(path.join(pDir, "web-dist", "index.html"), "<html></html>\n");
  }
  return { base, stage, nm };
}

test("verifyServerBundleIntegrity does NOT leak package resolution into parent directory above stageRoot", async (t) => {
  const { verifyServerBundleIntegrity } = await loadVerifier();
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "aa-bundle-leak-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));

  // Put a copy of `ws` in parent/node_modules (simulating staging inside a workspace root)
  makePkg(path.join(parent, "node_modules"), "ws");
  const { stage, nm } = await makeValidStage("x64", parent);

  // Remove `ws` from inside the staged bundle — verifier MUST fail instead of resolving ../node_modules/ws!
  fs.rmSync(path.join(nm, "ws"), { recursive: true, force: true });

  assert.throws(
    () => verifyServerBundleIntegrity(stage, "x64"),
    (err) => {
      assert.match(String(err.message), /missing required package: ws/);
      return true;
    },
    "Expected verifyServerBundleIntegrity to reject missing package even when parent/node_modules contains it",
  );
});

test("verifyServerBundleIntegrity catches unresolved minified ESM static imports and exports", async (t) => {
  const { verifyServerBundleIntegrity } = await loadVerifier();
  const { base, stage, nm } = await makeValidStage("x64");
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  // Write esbuild/rollup-style minified ESM without spaces after import/export or from
  makePkg(nm, "@deepseek-ai/dsh-minified-probe", {}, {
    "dist/bundle.mjs": [
      'import{foo as f}from"missing-minified-a";',
      'import*as ns from"missing-minified-b";',
      'import"missing-side-effect-c";',
      'export{bar}from"missing-reexport-d";',
      'export*from"missing-star-e";',
      'const lazy = async () => import("intentionally-dynamic-optional");',
    ].join(""),
  });

  assert.throws(
    () => verifyServerBundleIntegrity(stage, "x64"),
    (err) => {
      const msg = String(err.message);
      assert.match(msg, /missing-minified-a/);
      assert.match(msg, /missing-minified-b/);
      assert.match(msg, /missing-side-effect-c/);
      assert.match(msg, /missing-reexport-d/);
      assert.match(msg, /missing-star-e/);
      assert.doesNotMatch(msg, /intentionally-dynamic-optional/);
      return true;
    },
  );
});

test("verifyServerBundleIntegrity detects dangling symlinks inside node_modules/.bin and missing agents cordis.patch.yml plugins", async (t) => {
  const { verifyServerBundleIntegrity } = await loadVerifier();
  const { base, stage, nm } = await makeValidStage("x64");
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  // Create a dangling symlink inside node_modules/.bin
  const binDir = path.join(nm, ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.symlinkSync(path.join(nm, "deleted-pkg", "cli.js"), path.join(binDir, "broken-cli"));

  // Add packages/agents/cordis.patch.yml referencing a missing package
  const agentsDir = path.join(stage, "packages", "agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentsDir, "cordis.patch.yml"),
    "- insert:\n    - id: missing-bridge\n      name: '@anywhereai/nonexistent-plugin'\n",
  );

  assert.throws(
    () => verifyServerBundleIntegrity(stage, "x64"),
    (err) => {
      const msg = String(err.message);
      assert.match(msg, /dangling symlink.*\.bin\/broken-cli/);
      assert.match(msg, /@anywhereai\/nonexistent-plugin/);
      return true;
    },
  );
});

test("verifyServerBundleIntegrity rejects wrong-arch ELF, Mach-O, Windows PE, and non-executable ELF binaries", async (t) => {
  const { verifyServerBundleIntegrity } = await loadVerifier();
  const { base, stage, nm } = await makeValidStage("x64", null, { realElf: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  // Valid x64 ELF bundle with executable helper binaries passes
  assert.equal(verifyServerBundleIntegrity(stage, "x64").ok, true);

  // 1) Wrong-arch arm64 ELF for postgres in x64 bundle
  const pgBin = path.join(nm, "@embedded-postgres", "linux-x64", "native", "bin", "postgres");
  fs.writeFileSync(pgBin, makeElfHeader("arm64"));
  fs.chmodSync(pgBin, 0o755);

  // 2) macOS Mach-O binary in node-pty linux-x64 prebuild
  const ptyNode = path.join(nm, "node-pty", "prebuilds", "linux-x64", "pty.node");
  fs.writeFileSync(ptyNode, makeMachoHeader());

  // 3) Windows PE binary in sharp linux-x64 addon
  const sharpNode = path.join(nm, "@img", "sharp-linux-x64", "lib", "sharp.node");
  fs.writeFileSync(sharpNode, makePeHeader());

  // 4) Real x64 ELF landlock-run missing executable bit (0o644)
  const landlockBin = path.join(nm, "@deepseek-ai", "node-addon-system-linux-x64", "bin", "landlock-run");
  fs.writeFileSync(landlockBin, makeElfHeader("x64"));
  fs.chmodSync(landlockBin, 0o644);

  assert.throws(
    () => verifyServerBundleIntegrity(stage, "x64"),
    (err) => {
      const msg = String(err.message);
      assert.match(msg, /postgres.*arm64|wrong.*arch.*postgres/i);
      assert.match(msg, /pty\.node.*Mach-O|wrong-OS/i);
      assert.match(msg, /sharp\.node.*Windows PE|wrong-OS/i);
      assert.match(msg, /landlock-run.*not executable/i);
      return true;
    },
  );
});

test("verify-server-bundle.mjs CLI works via relative invocation and rejects invalid --arch", async (t) => {
  const { base, stage } = await makeValidStage("x64", null, { realElf: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const out = execFileSync(process.execPath, ["ops/verify-server-bundle.mjs", stage, "--arch", "x64"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);

  assert.throws(
    () =>
      execFileSync(process.execPath, ["ops/verify-server-bundle.mjs", stage, "--arch", "mips"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: "pipe",
      }),
    (err) => err.status === 2,
  );
});

test("build-server-bundle.mjs restores execute bits for embedded-postgres binaries and builds valid manifest", async (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-build-bundle-out-"));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));

  // Confirm build-server-bundle.mjs source restores execute bits on embedded-postgres native/bin binaries too
  const src = fs.readFileSync(BUILD_SCRIPT, "utf8");
  assert.match(src, /@embedded-postgres[\s\S]*native.*bin[\s\S]*chmodSync/);

  // Run real --no-web bundle build (fast, no network) and verify tarball + sha256 + RELEASE_MANIFEST.json
  const stdout = execFileSync(
    process.execPath,
    [BUILD_SCRIPT, "--arch", "x64", "--no-web", "--out", outDir],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  const res = JSON.parse(stdout.trim());
  assert.equal(res.ok, true);
  assert.equal(res.arch, "x64");
  assert.equal(res.preinstalled, false);
  assert.ok(fs.existsSync(res.tarball));
  assert.ok(fs.existsSync(`${res.tarball}.sha256`));
  const shaLine = fs.readFileSync(`${res.tarball}.sha256`, "utf8").trim();
  assert.ok(shaLine.startsWith(`${res.sha256}  anywhereai-server-linux-x64.tar.gz`));

  // Confirm both flagship featured community plugins are bundled inside the server tarball
  const listing = execFileSync("tar", ["-tzf", res.tarball], { encoding: "utf8" });
  for (const expected of [
    "plugins/community-git-worktree/manifest.json",
    "plugins/community-git-worktree/sidecar.mjs",
    "plugins/community-git-worktree/web-dist/worktree-diff.html",
    "plugins/community-literature/manifest.json",
    "plugins/community-literature/sidecar.mjs",
    "plugins/community-literature/web-dist/paper-reader.html",
  ]) {
    assert.ok(listing.includes(expected), `server tarball missing ${expected}`);
  }
});

test("verifyServerBundleIntegrity fails when bundled flagship featured plugins are missing, empty web-dist, or contain symlinks", async (t) => {
  const { verifyServerBundleIntegrity } = await loadVerifier();
  const { base, stage } = await makeValidStage("x64", null, { realElf: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const manifestPath = path.join(stage, "plugins", "community-git-worktree", "manifest.json");
  const origManifest = fs.readFileSync(manifestPath, "utf8");
  fs.rmSync(manifestPath);
  assert.throws(
    () => verifyServerBundleIntegrity(stage, "x64"),
    /missing bundled featured plugin asset: plugins\/community-git-worktree\/manifest\.json/,
  );
  fs.writeFileSync(manifestPath, origManifest);

  const htmlPath = path.join(stage, "plugins", "community-literature", "web-dist", "index.html");
  fs.rmSync(htmlPath);
  assert.throws(
    () => verifyServerBundleIntegrity(stage, "x64"),
    /missing or empty bundled featured plugin web-dist HTML assets: plugins\/community-literature\/web-dist/,
  );
  fs.writeFileSync(htmlPath, "<html></html>\n");

  const symPath = path.join(stage, "plugins", "community-literature", "evil-link");
  fs.symlinkSync("manifest.json", symPath);
  assert.throws(
    () => verifyServerBundleIntegrity(stage, "x64"),
    /forbidden symlink inside bundled featured plugin/,
  );
});

test("ops/build-release.mjs stages both flagship community plugins", async (t) => {
  const releaseScript = path.join(REPO_ROOT, "ops", "build-release.mjs");
  const outRoot = execFileSync(process.execPath, [releaseScript], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  t.after(() => fs.rmSync(outRoot, { recursive: true, force: true }));

  for (const rel of [
    "plugins/community-git-worktree/manifest.json",
    "plugins/community-git-worktree/sidecar.mjs",
    "plugins/community-git-worktree/web-dist/worktree-diff.html",
    "plugins/community-literature/manifest.json",
    "plugins/community-literature/sidecar.mjs",
    "plugins/community-literature/web-dist/paper-reader.html",
  ]) {
    assert.equal(fs.existsSync(path.join(outRoot, rel)), true, `build-release missing ${rel}`);
  }
});
