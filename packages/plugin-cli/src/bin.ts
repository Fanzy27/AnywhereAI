#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import type { PluginTemplateKind } from '@anywhereai/create-plugin'
import {
  devPluginDir,
  generateEd25519KeypairToDir,
  initPlugin,
  packPluginDir,
  signArtifactFile,
  validatePluginDir,
  verifyArtifactSignature,
} from './commands.ts'

const HELP = [
  'AnywhereAI Plugin CLI (@anywhereai/plugin-cli)',
  '',
  'Commands:',
  '  init <dir> [--id <id>] [--slug <slug>] [--template <kind>] [--force] [--json]',
  '  validate [dir] [--json]',
  '  pack [dir] [--out <file.aaplug>] [--sums <SHA256SUMS.txt>] [--json]',
  '  dev [dir] [--hub <url>] [--token <token>] [--reload] [--json]',
  '  sign keygen --out-dir <dir> [--force] [--json]',
  '  sign create --file <path> --key <private.pem> [--key-id <id>] [--out <sig>] [--json]',
  '  sign verify --file <path> [--sig <sig>] --pub <public.pem> [--json]',
].join('\n')

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2)

  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(HELP)
    process.exit(cmd ? 0 : 1)
  }

  if (cmd === 'init') {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      strict: true,
      options: {
        id: { type: 'string' },
        slug: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        author: { type: 'string' },
        template: { type: 'string' },
        force: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
    })
    const dir = positionals[0]
    if (!dir) throw new Error('init requires a target <dir>')
    const res = initPlugin({
      targetDir: dir,
      id: values.id,
      slug: values.slug,
      displayName: values.name,
      description: values.description,
      author: values.author,
      template: values.template as PluginTemplateKind | undefined,
      force: values.force,
    })
    console.log(values.json ? JSON.stringify(res, null, 2) : `Initialized ${res.pluginId} (${res.template}) in ${res.dir}`)
    return
  }

  if (cmd === 'validate') {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      strict: true,
      options: { json: { type: 'boolean', default: false } },
    })
    const dir = positionals[0] ?? '.'
    const res = validatePluginDir(dir)
    console.log(
      values.json
        ? JSON.stringify(res, null, 2)
        : `VALID: ${res.pluginId}@${res.version} (api=${res.pluginApiVersion}, tools=${res.wireToolNames.length})`,
    )
    return
  }

  if (cmd === 'pack') {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      strict: true,
      options: {
        out: { type: 'string' },
        sums: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    })
    const dir = positionals[0] ?? '.'
    const res = packPluginDir(dir, {
      outPath: values.out,
      sumsPath: values.sums,
    })
    console.log(
      values.json
        ? JSON.stringify(res, null, 2)
        : `PACKED: ${res.outPath}\n  archiveSha256:  ${res.archiveSha256}\n  manifestSha256: ${res.manifestSha256}\n  files: ${res.fileCount}`,
    )
    return
  }

  if (cmd === 'dev') {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      strict: true,
      options: {
        hub: { type: 'string' },
        token: { type: 'string' },
        reload: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
    })
    const dir = positionals[0] ?? '.'
    const res = await devPluginDir(dir, {
      hubUrl: values.hub,
      token: values.token,
      reload: values.reload,
    })
    console.log(values.json ? JSON.stringify(res, null, 2) : `${res.envLine}`)
    return
  }

  if (cmd === 'sign') {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      strict: true,
      options: {
        'out-dir': { type: 'string' },
        file: { type: 'string' },
        key: { type: 'string' },
        'key-id': { type: 'string' },
        out: { type: 'string' },
        sig: { type: 'string' },
        pub: { type: 'string' },
        force: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
    })
    const sub = positionals[0]
    if (sub === 'keygen') {
      const outDir = values['out-dir'] ?? '.'
      const res = generateEd25519KeypairToDir(outDir, { force: values.force })
      console.log(
        values.json
          ? JSON.stringify({ dir: res.dir, privateKeyPath: res.privateKeyPath, publicKeyPath: res.publicKeyPath }, null, 2)
          : `Generated Ed25519 keys in ${res.dir}`,
      )
      return
    }
    if (sub === 'create') {
      const filePath = values.file
      const keyPath = values.key
      const keyId = values['key-id'] ?? 'aa-reg-2026-v1'
      if (!filePath || !keyPath) throw new Error('sign create requires --file and --key')
      const res = signArtifactFile({
        filePath,
        outSigPath: values.out,
        privateKeyPem: readFileSync(keyPath, 'utf8'),
        keyId,
      })
      console.log(values.json ? JSON.stringify(res, null, 2) : `Signed ${filePath} -> ${res.sigPath}`)
      return
    }
    if (sub === 'verify') {
      const filePath = values.file
      const sigPath = values.sig ?? (filePath ? `${filePath}.sig` : undefined)
      const pubPath = values.pub
      if (!filePath || !sigPath || !pubPath) throw new Error('sign verify requires --file, --sig, and --pub')
      const res = verifyArtifactSignature({
        filePath,
        sigPath,
        publicKeyPem: readFileSync(pubPath, 'utf8'),
      })
      if (!res.valid) {
        console.error(values.json ? JSON.stringify(res, null, 2) : `VERIFY FAILED: ${res.reason}`)
        process.exit(1)
      }
      console.log(values.json ? JSON.stringify(res, null, 2) : `VERIFIED: ${filePath} (keyId=${res.keyId})`)
      return
    }
    throw new Error('sign subcommand must be one of: keygen | create | verify')
  }

  throw new Error(`unknown command "${cmd}"`)
}

main().catch((err) => {
  console.error(`[plugin-cli] ERROR: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
