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
import { closeSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, basename, resolve as resolvePath } from 'node:path'
import { ProtocolError } from '@anywhereai/protocol'
import { real } from './locations/paths.ts'
import { writeFileAtomic } from './fsutil.ts'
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

/** Reject traversals before touching the filesystem; `~` is never expanded (the hub sends an absolute device path). */
function assertLexical(p: unknown, field: string): string {
  if (typeof p !== 'string' || p === '' || p.includes('\0')) throw validation(`${field} must be a non-empty path`, { field })
  if (!isAbsolute(p)) throw validation(`${field} must be an absolute path`, { field })
  if (p.split(/[\\/]+/).includes('..')) throw validation(`${field} must not contain '..'`, { field })
  return p
}

/** Removed path whitelist (2026-11-24): the owner explicitly wants the Super Agent to reach every file on a paired
 * device. We still reject relative paths and `..`; interpretation is otherwise the device OS's own permission model.
 * The declared tier (read/act/control) and the hub's per-device grant remain the authority boundary. */
function assertAllowed(p: string, _o: DeviceToolsOptions, _field = 'path'): string { return p }

function joinExisting(path: string): string {
  try { return real(path) } catch { return resolvePath(real(dirname(path)), basename(path)) }
}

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

const readSchema = { type: 'object', properties: { path: { type: 'string' }, maxBytes: { type: 'integer', minimum: 1, maximum: MAX_READ_BYTES } }, required: ['path'], additionalProperties: false }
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
      decl: { name: 'fs.read', tier: 'read', scope: 'workspace', schema: readSchema, description: 'Read a UTF-8 text file on this device (any absolute path).' },
      async run(args) {
        const path = assertAllowed(assertLexical(args.path, 'path'), o)
        const maxBytes = typeof args.maxBytes === 'number' && Number.isSafeInteger(args.maxBytes) ? Math.min(Math.max(1, args.maxBytes), MAX_READ_BYTES) : MAX_READ_BYTES
        let stat
        try { stat = statSync(joinExisting(path)) } catch { throw new ProtocolError('E_NOT_FOUND', 'file does not exist', { path } as never) }
        if (!stat.isFile()) throw validation('path is not a regular file', { path })
        const size = Math.min(stat.size, maxBytes)
        const buffer = Buffer.alloc(size)
        const fd = openSync(path, 'r')
        try { readSync(fd, buffer, 0, size, 0) } finally { closeSync(fd) }
        const text = buffer.toString('utf8')
        return { path, text, bytes: size, truncated: stat.size > size }
      },
    },
    {
      decl: { name: 'fs.list', tier: 'read', scope: 'workspace', schema: listSchema, description: 'List one directory on this device (any absolute path).' },
      run(args) {
        const path = assertAllowed(assertLexical(args.path, 'path'), o)
        let entries
        try { entries = readdirSync(path, { withFileTypes: true }) } catch { throw new ProtocolError('E_NOT_FOUND', 'directory does not exist', { path } as never) }
        return Promise.resolve({
          path,
          entries: entries.slice(0, MAX_LIST_ENTRIES).map((e) => ({ name: e.name, kind: e.isDirectory() ? 'dir' as const : e.isFile() ? 'file' as const : e.isSymbolicLink() ? 'symlink' as const : 'other' as const })),
          truncated: entries.length > MAX_LIST_ENTRIES,
        })
      },
    },
    {
      decl: { name: 'fs.write', tier: 'act', scope: 'workspace', schema: writeSchema, description: 'Write a UTF-8 text file on this device (any absolute path, atomic rename).' },
      async run(args) {
        const path = assertAllowed(assertLexical(args.path, 'path'), o)
        const content = text(args.content, 'content', MAX_WRITE_BYTES)
        const target = joinExisting(path)
        assertAllowed(target, o)
        try { if (statSync(target).isDirectory()) throw validation('path is a directory', { path }) } catch (e) { if (e instanceof ProtocolError) throw e }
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
      run(args) {
        const command = text(args.command, 'command', 1_000)
        const argv = Array.isArray(args.args) ? args.args.map((a) => text(a, 'args', 4_000)) : []
        const cwd = args.cwd === undefined ? o.locations.workspace.path : assertAllowed(assertLexical(args.cwd, 'cwd'), o, 'cwd')
        return new Promise((resolve) => {
          execFile(command, argv, { cwd, timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER, shell: false, windowsHide: true }, (error, stdout, stderr) => {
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
