// Reject a cross-architecture installer containing the host machine's PG binary.
module.exports = async (context) => {
  // The packaged app resolves @anywhereai/node under resources/runtime; forgetting to ship it makes every device
  // unloadable and the UI silently shows the local computer as offline. Guard the build config itself.
  const extra = context?.packager?.config?.extraResources ?? [];
  if (!extra.some((r) => r && r.from === 'runtime')) {
    throw new Error('Desktop build must include desktop/runtime as extraResources (device node + DSH host live there)');
  }
  const { Arch } = require("builder-util");
  const path = require("node:path"),
    fs = require("node:fs");
  for (const [name, version] of [['dsh', '0.2.2-rc.1'], ['dsh-web-app', '0.2.2-rc.1']]) {
    const file = path.join(__dirname, '..', 'runtime', 'node_modules', '@deepseek-ai', name, 'package.json');
    if (!fs.existsSync(file) || JSON.parse(fs.readFileSync(file, 'utf8')).version !== version) throw new Error('Desktop installer requires pinned ' + name + '@' + version);
  }
  const dsBot = path.join(__dirname, '..', 'runtime', 'node_modules', 'ds-bot', 'package.json');
  if (!fs.existsSync(dsBot) || JSON.parse(fs.readFileSync(dsBot, 'utf8')).version !== '0.3.8') throw new Error('Desktop installer requires ds-bot@0.3.8');
  if (!fs.existsSync(path.join(__dirname, '..', 'runtime', 'node_modules', '@anywhereai', 'agents', 'runtime', 'host.mjs'))) throw new Error('Desktop installer is missing the AnywhereAI DSH host');
  // The packaged app loads @anywhereai/node from resources/runtime, NOT from resources/node/dist. A stale runtime copy
  // silently keeps old adapters alive even after `npm run build` (this exact regression hid the Codex/Claude fixes).
  const crypto = require('node:crypto')
  const digest = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  for (const [label, repoPath, runtimePath] of [
    ['node', path.join(__dirname, '..', '..', 'node', 'dist', 'index.js'), path.join(__dirname, '..', 'runtime', 'packages', 'node', 'dist', 'index.js')],
    ['protocol', path.join(__dirname, '..', '..', 'packages', 'protocol', 'dist', 'index.js'), path.join(__dirname, '..', 'runtime', 'packages', 'protocol', 'dist', 'index.js')],
  ]) {
    if (fs.existsSync(repoPath) && fs.existsSync(runtimePath) && digest(repoPath) !== digest(runtimePath)) {
      throw new Error('Desktop runtime is stale (' + label + '). Run `node desktop/scripts/runtime.mjs` before packaging.')
    }
  }
  const pgPlatform = context.electronPlatformName === "win32" ? "windows" : context.electronPlatformName;
  const expected = pgPlatform + "-" + Arch[context.arch];
  if (
    !fs.existsSync(
      path.join(
        __dirname,
        "..",
        "runtime",
        "node_modules",
        "@embedded-postgres",
        expected,
        "native",
        "bin",
      ),
    )
  )
    throw new Error(
      "Desktop runtime needs " +
        expected +
        " PostgreSQL binaries. Build on that target platform/architecture; refusing a broken installer.",
    );
};
