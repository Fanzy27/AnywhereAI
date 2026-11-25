// DSH + ds-bot child-process host: thin CommonJS entry for the Electron main process.
// The implementation (fork of the pinned host.mjs, cookie exchange, /api/bot + /feed client, isolation) lives in the device-node
// package (@anywhereai/node, src/dsh/host.ts). This file only resolves the compiled module and the process-model options:
// under Electron 44.7 the child is started with ELECTRON_RUN_AS_NODE (Node 24), elsewhere with the bundled/system Node >= 24.9.
// Additive; nothing here is reachable from the page except through the allow-listed IPC in main.cjs.
'use strict'
const path = require('node:path')
const { pathToFileURL } = require('node:url')

/** Where the compiled node package lives: packaged -> resources/node/dist, dev -> ../../node/dist. */
function nodeDist(resourcesPath, isPackaged) {
  return isPackaged ? path.join(resourcesPath, 'runtime', 'node_modules', '@anywhereai', 'node', 'dist', 'index.js') : path.join(__dirname, '..', '..', 'node', 'dist', 'index.js')
}

let modPromise
function loadNodePackage(entry) { return (modPromise ??= import(pathToFileURL(entry).href)) }

/**
 * Options for DshHost. `dshInstallDir` is the pinned DSH+ds-bot install (contains src/host.mjs); absent => capability not offered.
 * Uses Electron's own binary in node mode so no second Node ships (spike §8 check 5b: Electron 44.7.0 passes).
 */
function dshOptions({ dshInstallDir, execPath = process.execPath, log }) {
  if (!dshInstallDir) return undefined
  return {
    hostEntry: path.join(dshInstallDir, 'src', 'host.mjs'),
    installDir: dshInstallDir,
    nodeExecutable: execPath,
    electronAsNode: Boolean(process.versions.electron),
    log,
  }
}

module.exports = { nodeDist, loadNodePackage, dshOptions }
