#!/usr/bin/env node
// Own external file bridge. Reads only the selected export; no extraction or listener.
import { readFile, stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { prepareUpload, validateMonitoring } from './source-protocol.mjs'
function invalid(code) {
  console.error(JSON.stringify({ level: 'error', code }))
  process.exit(1)
}
let settings = {},
  configDir = process.cwd()
if (process.env.AA_SOURCE_CONFIG_FILE) {
  try {
    const path = resolve(process.env.AA_SOURCE_CONFIG_FILE),
      info = await stat(path)
    if (!info.isFile() || info.size > 16384) invalid('E_SOURCE_CONFIG_INVALID')
    settings = JSON.parse(await readFile(path, 'utf8'))
    if (
      !settings ||
      typeof settings !== 'object' ||
      Array.isArray(settings) ||
      settings.protocolVersion !== '1'
    )
      invalid('E_PROTOCOL_UNSUPPORTED')
    configDir = dirname(path)
  } catch {
    invalid('E_SOURCE_CONFIG_INVALID')
  }
}
let base
try {
  base = new URL(process.env.AA_HUB_URL ?? settings.hubUrl ?? '')
} catch {
  invalid('E_HUB_URL_INVALID')
}
if (
  !['https:', 'http:'].includes(base.protocol) ||
  base.username ||
  base.password ||
  base.search ||
  base.hash ||
  (base.protocol === 'http:' &&
    !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))
)
  invalid('E_HTTPS_REQUIRED')
const token = process.env.AA_SOURCE_TOKEN ?? settings.token
if (
  typeof token !== 'string' ||
  !token ||
  token.length > 256 ||
  /[\r\n]/.test(token)
)
  invalid('E_SOURCE_TOKEN_REQUIRED')
const args = process.argv.slice(2),
  cliFile = args.find((a) => a !== '--watch')
if (args.some((a) => a.startsWith('--') && a !== '--watch'))
  invalid('E_ARGUMENT_UNSUPPORTED')
const file = cliFile ?? settings.file
if (typeof file !== 'string' || !file) invalid('E_EXPORT_FILE_REQUIRED')
const filename = resolve(cliFile ? process.cwd() : configDir, file),
  watch = args.includes('--watch')
const format = process.env.AA_SOURCE_FORMAT ?? settings.format ?? 'chatlab'
if (!['chatlab', 'normalized'].includes(format)) invalid('E_FORMAT_UNSUPPORTED')
let stopping = false,
  stamp
const controller = new AbortController()
process.once('SIGINT', () => {
  stopping = true
  controller.abort()
})
process.once('SIGTERM', () => {
  stopping = true
  controller.abort()
})
async function exchange(method, path, body) {
  const res = await fetch(
    new URL(base.pathname.replace(/\/+$/, '') + path, base.origin),
    {
      method,
      headers: {
        authorization: 'Bearer ' + token,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]),
      redirect: 'error',
    },
  )
  const data = await res.json().catch(() => null)
  if (!res.ok)
    throw new Error(
      typeof data?.error?.code === 'string'
        ? data.error.code
        : 'E_INGEST_FAILED',
    )
  return data
}
const post = (path, body) => exchange('POST', path, body)
async function once() {
  const config = await exchange('GET', '/api/v1/ingest/config')
  if (config?.protocolVersion !== '1') throw new Error('E_PROTOCOL_UNSUPPORTED')
  const monitoring = validateMonitoring(config.monitoring)
  if (config.paused) throw new Error('E_FORBIDDEN')
  const info = await stat(filename)
  if (!info.isFile() || info.size > 1_500_000)
    throw new Error('E_EXPORT_SIZE_LIMIT')
  // Selection changes must trigger a resend even when the export file is unchanged.
  const next = info.mtimeMs + ':' + info.size + ':' + JSON.stringify(monitoring)
  if (stamp === next) return
  const text = await readFile(filename, 'utf8')
  if (Buffer.byteLength(text) > 1_500_000)
    throw new Error('E_EXPORT_SIZE_LIMIT')
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error('E_EXPORT_JSON')
  }
  const prepared = prepareUpload(data, format, monitoring)
  if (prepared.subjects.length)
    await post('/api/v1/ingest/catalog', { subjects: prepared.subjects })
  const result = prepared.body
    ? await post('/api/v1/ingest/import', prepared.body)
    : { accepted: 0, duplicates: 0 }
  stamp = next
  console.log(
    JSON.stringify({
      level: 'info',
      message: prepared.body ? 'export_received' : 'export_filtered',
      accepted: result.accepted,
      duplicates: result.duplicates,
      ...(prepared.filtered || result.filtered
        ? { filtered: prepared.filtered + (result.filtered ?? 0) }
        : {}),
    }),
  )
}
try {
  do {
    try {
      await once()
      if (watch) await post('/api/v1/ingest/heartbeat', { status: 'ok' })
    } catch (e) {
      if (stopping) break
      const code = /^E_[A-Z0-9_]+$/.test(e.message)
        ? e.message
        : 'E_BRIDGE_FAILED'
      console.error(JSON.stringify({ level: 'error', code }))
      if (!watch) {
        process.exitCode = 1
        break
      }
      await post('/api/v1/ingest/heartbeat', {
        status: 'error',
        errorCode: code,
      }).catch(() => {})
    }
    if (watch)
      await pause(30000, undefined, { signal: controller.signal }).catch(
        () => {},
      )
  } while (watch && !stopping)
} finally {
  controller.abort()
}
