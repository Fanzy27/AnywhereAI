/**
 * The built-in device tools the hub may call through `node.tool.call` (super-agent-tools §6.3). Own work.
 *
 * Nothing here is ambient: a tool exists only because the node DECLARED it in `node.hello.tools`, the hub checks that
 * declaration, and the node validates every path again (absolute, no `..`). The owner explicitly removed the
 * workspace/home whitelist (2026-11-24), so tools use the device OS permission model. `shell.exec` is declared only when the operator opted in with
 * `AA_DEVICE_EXEC=1`, has tier `control`, and runs without a shell (argv array, bounded time and output).
 *
 * Tiers follow the protocol: read = safe to run unprompted, act = changes local state, control = executes code.
 */
import { execFile } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs'
import { ProtocolError } from '@anywhereai/protocol'
import { writeFileAtomic } from './fsutil.ts'
import { trimIncompleteUtf8Tail } from './file-access.ts'
import { assertDevicePathAllowed, scrubChildEnv } from './path-guard.ts'
import type { DeviceTool } from './node.ts'
import type { ResolvedLocations } from './locations/resolve.ts'

export const DEVICE_TOOL_NAMES = ['fs.read', 'fs.list', 'fs.write', 'notify', 'shell.exec'] as const
const MAX_READ_BYTES = 1_048_576
const MAX_WRITE_BYTES = 1_048_576
const MAX_LIST_ENTRIES = 2_000
const EXEC_TIMEOUT_MS = 30_000
const EXEC_MAX_BUFFER = 1_048_576

export interface DeviceToolsOptions {
  locations: ResolvedLocations
  homeDir: string
  env?: Readonly<Record<string, string | undefined>>
  /** Notification sink (tests inject one; the default uses the OS without a shell). */
  notify?: (title: string, body: string) => Promise<{ shown: boolean; reason?: string }>
  /** Override for tests: force shell.exec on/off instead of reading AA_DEVICE_EXEC. */
  exec?: boolean
}

const validation = (message: string, details?: Record<string, unknown>) => new ProtocolError('E_VALIDATION', message, details as never)
const forbidden = (message: string, details?: Record<string, unknown>) => new ProtocolError('E_FORBIDDEN', message, details as never)

const text = (v: unknown, field: string, max: number): string => {
  if (typeof v !== 'string') throw validation(`${field} must be a string`, { field })
  if (v.length > max) throw validation(`${field} is too large`, { field, max })
  return v
}

/** Default OS notification without a shell; unsupported platforms report `shown:false` instead of failing the call. */
async function defaultNotify(title: string, body: string): Promise<{ shown: boolean; reason?: string }> {
  const args = process.platform === 'darwin'
    ? ['-e', `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`]
    : process.platform === 'linux'
      ? [title, body]
      : undefined
  if (args === undefined) return { shown: false, reason: 'notifications are not supported on this platform' }
  const bin = process.platform === 'darwin' ? 'osascript' : 'notify-send'
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 10_000 }, (error) => { resolve(error === null ? { shown: true } : { shown: false, reason: 'the notification helper failed' }) })
  })
}

const readSchema = {
  type: 'object',
  properties: {
    path: { type: 'string' },
    offset: { type: 'integer', minimum: 0 },
    maxBytes: { type: 'integer', minimum: 1, maximum: MAX_READ_BYTES },
  },
  required: ['path'],
  additionalProperties: false,
}
const listSchema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false }
const writeSchema = { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false }
const notifySchema = { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } }, required: ['title'], additionalProperties: false }
const execSchema = { type: 'object', properties: { command: { type: 'string' }, args: { type: 'array', items: { type: 'string' }, maxItems: 200 }, cwd: { type: 'string' } }, required: ['command'], additionalProperties: false }

/**
 * The minimum device tool set. Read-only tools are always declared; `shell.exec` only with explicit opt-in, because
 * declaring it is what lets the Super Agent run commands on this computer.
 */
export function buildDeviceTools(o: DeviceToolsOptions): DeviceTool[] {
  const exec = o.exec ?? o.env?.AA_DEVICE_EXEC === '1'
  const notify = o.notify ?? defaultNotify
  const tools: DeviceTool[] = [
    {
      decl: { name: 'fs.read', tier: 'read', scope: 'workspace', schema: readSchema, description: 'Read a UTF-8 text file on this device (supports optional byte offset + maxBytes for large files; sensitive credential/runtime paths are blocked).' },
      async run(args) {
        const { lexical: path, canonical } = assertDevicePathAllowed(args.path, { homeDir: o.homeDir, locations: o.locations, mode: 'read' })
        const rawOffset = args.offset
        if (rawOffset !== undefined && (typeof rawOffset !== 'number' || !Number.isSafeInteger(rawOffset) || rawOffset < 0)) {
          throw validation('offset must be a non-negative integer', { field: 'offset' })
        }
        const offset = rawOffset ?? 0
        const maxBytes = typeof args.maxBytes === 'number' && Number.isSafeInteger(args.maxBytes) ? Math.min(Math.max(1, args.maxBytes), MAX_READ_BYTES) : MAX_READ_BYTES
        let fd: number
        try {
          fd = openSync(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        } catch (e) {
          const code = (e as NodeJS.ErrnoException)?.code
          if (code === 'ENOENT' || code === 'ENOTDIR') throw new ProtocolError('E_NOT_FOUND', 'file does not exist', { path, reason: 'file_not_found' } as never)
          if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM') throw forbidden('permission denied', { path, reason: 'permission_denied' })
          throw new ProtocolError('E_NOT_FOUND', 'file does not exist', { path, reason: 'file_not_found' } as never)
        }
        try {
          const stat = fstatSync(fd)
          if (!stat.isFile()) throw validation('path is not a regular file', { path })
          const totalBytes = stat.size
          if (offset >= totalBytes) {
            return { path, text: '', offset, bytes: 0, totalBytes, truncated: false, eof: true }
          }
          const size = Math.min(totalBytes - offset, maxBytes)
          const buffer = Buffer.alloc(size)
          let filled = 0
          while (filled < size) {
            const n = readSync(fd, buffer, filled, size - filled, offset + filled)
            if (n <= 0) break
            filled += n
          }
          const rawSlice = filled === size ? buffer : buffer.subarray(0, filled)
          const atEof = offset + rawSlice.length >= totalBytes || rawSlice.length === 0
          const slice = atEof ? rawSlice : trimIncompleteUtf8Tail(rawSlice)
          const eof = offset + slice.length >= totalBytes || slice.length === 0
          const includePaging = rawOffset !== undefined || !eof
          return {
            path,
            text: slice.toString('utf8'),
            bytes: slice.length,
            truncated: !eof,
            ...(includePaging ? { offset, totalBytes, eof } : {}),
            ...(!eof ? { nextOffset: offset + slice.length } : {}),
          }
        } finally {
          closeSync(fd)
        }
      },
    },
    {
      decl: { name: 'fs.list', tier: 'read', scope: 'workspace', schema: listSchema, description: 'List one directory on this device (sensitive credential/runtime paths are blocked).' },
      async run(args) {
        const { lexical: path, canonical } = assertDevicePathAllowed(args.path, { homeDir: o.homeDir, locations: o.locations, mode: 'list' })
        let entries
        try {
          entries = readdirSync(canonical, { withFileTypes: true })
        } catch (e) {
          const code = (e as NodeJS.ErrnoException)?.code
          if (code === 'EACCES' || code === 'EPERM') throw forbidden('permission denied', { path, reason: 'permission_denied' })
          throw new ProtocolError('E_NOT_FOUND', 'directory does not exist', { path, reason: 'file_not_found' } as never)
        }
        return {
          path,
          entries: entries.slice(0, MAX_LIST_ENTRIES).map((e) => ({ name: e.name, kind: e.isDirectory() ? 'dir' as const : e.isFile() ? 'file' as const : e.isSymbolicLink() ? 'symlink' as const : 'other' as const })),
          truncated: entries.length > MAX_LIST_ENTRIES,
        }
      },
    },
    {
      decl: { name: 'fs.write', tier: 'act', scope: 'workspace', schema: writeSchema, description: 'Write a UTF-8 text file on this device (atomic rename; sensitive paths and Vault writes are blocked).' },
      async run(args) {
        const { lexical: path, canonical: target } = assertDevicePathAllowed(args.path, { homeDir: o.homeDir, locations: o.locations, mode: 'write' })
        const content = text(args.content, 'content', MAX_WRITE_BYTES)
        try {
          const st = lstatSync(target)
          if (st.isSymbolicLink()) throw forbidden('writing through a symbolic link is forbidden', { path })
          if (st.isDirectory()) throw validation('path is a directory', { path })
        } catch (e) {
          if (e instanceof ProtocolError) throw e
        }
        writeFileAtomic(target, content)
        return { path: target, bytes: Buffer.byteLength(content) }
      },
    },
    {
      decl: { name: 'notify', tier: 'act', scope: 'device', schema: notifySchema, description: 'Show a local desktop notification on this device.' },
      async run(args) {
        const title = text(args.title, 'title', 200)
        const body = args.body === undefined ? '' : text(args.body, 'body', 2_000)
        return notify(title, body)
      },
    },
  ]
  if (exec) {
    tools.push({
      decl: { name: 'shell.exec', tier: 'control', scope: 'workspace', schema: execSchema, description: 'Run one command (argv, no shell) on this device. Declared only when AA_DEVICE_EXEC=1.' },
      async run(args) {
        const command = text(args.command, 'command', 1_000)
        const argv = Array.isArray(args.args) ? args.args.map((a) => text(a, 'args', 4_000)) : []
        const cwd = args.cwd === undefined
          ? o.locations.workspace.path
          : assertDevicePathAllowed(args.cwd, { homeDir: o.homeDir, locations: o.locations, mode: 'cwd', field: 'cwd' }).canonical
        const env = scrubChildEnv(o.env ?? process.env)
        return new Promise((resolve) => {
          execFile(command, argv, { cwd, env, timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER, shell: false, windowsHide: true }, (error, stdout, stderr) => {
            const timedOut = error !== null && (error as { killed?: boolean }).killed === true
            resolve({
              command, args: argv, cwd, exitCode: error === null ? 0 : typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : null,
              stdout: String(stdout ?? '').slice(0, EXEC_MAX_BUFFER), stderr: String(stderr ?? '').slice(0, EXEC_MAX_BUFFER), timedOut,
            })
          })
        })
      },
    })
  }
  return tools
}
