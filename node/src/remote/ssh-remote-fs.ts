/**
 * Remote filesystem, workspace browsing, file tools, session discovery/import, and interactive PTY terminal
 * implemented purely over `ssh -T` / `ssh -tt` (zero Node.js or daemon required on the remote host).
 */
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, posix } from 'node:path'
import type { IPty } from 'node-pty'
import { ProtocolError, type ParamsOf, type ResultOf, type TerminalInfo, type TerminalReadResult } from '@anywhereai/protocol'
import { buildSshBaseArgs, shellQuote, sshDestination, type SshTransport } from './ssh-transport.ts'
import { importClaudeTranscript, importCodexRollout } from '../discovery/transcript-import.ts'
import type { DeviceTool, RemoteDiscoveryBridge, RemoteFsBridge, TerminalController } from '../node.ts'
import type { ImportedHistoryBatch } from '../adapters/types.ts'
import { sanitizeSegment, type RemoteAttachmentStager } from '../attachments.ts'

const MAX_READ_BYTES = 1_048_576
const MAX_WRITE_BYTES = 1_048_576
const MAX_LIST_ENTRIES = 2_000
const WORKSPACE_BROWSE_LIMIT = 2_000
const WORKSPACE_CRUMBS_LIMIT = 100

function assertRemotePath(raw: unknown, field = 'path'): string {
  if (typeof raw !== 'string' || raw === '' || raw.includes('\0') || /[\r\n]/.test(raw)) {
    throw new ProtocolError('E_VALIDATION', `${field} must be a non-empty POSIX path`, { field } as never)
  }
  if (!raw.startsWith('/')) {
    throw new ProtocolError('E_VALIDATION', `${field} must be an absolute path`, { field } as never)
  }
  if (raw.split('/').includes('..')) {
    throw new ProtocolError('E_VALIDATION', `${field} must not contain '..'`, { field } as never)
  }
  return posix.normalize(raw)
}

function remoteDeniedDirs(remoteHome: string): string[] {
  const h = posix.normalize(remoteHome)
  return [
    posix.join(h, '.ssh'),
    posix.join(h, '.dsh'),
    posix.join(h, '.claude'),
    posix.join(h, '.codex'),
  ]
}

function isWithinPosix(target: string, root: string): boolean {
  const t = posix.normalize(target)
  const r = posix.normalize(root)
  return t === r || t.startsWith(r.endsWith('/') ? r : `${r}/`)
}

function assertWorkspaceAllowed(target: string, remoteHome: string): void {
  const norm = posix.normalize(target)
  if (norm === '/') {
    throw new ProtocolError('E_FORBIDDEN', 'the filesystem root cannot be used as a workspace')
  }
  if (remoteDeniedDirs(remoteHome).some((d) => isWithinPosix(norm, d))) {
    throw new ProtocolError('E_FORBIDDEN', 'this directory cannot be used as a workspace')
  }
}

function posixCrumbs(target: string, remoteHome: string): Array<{ name: string; path: string }> {
  const home = posix.normalize(remoteHome)
  const insideHome = isWithinPosix(target, home)
  const crumbs: Array<{ name: string; path: string }> = []
  let at = posix.normalize(target)
  for (;;) {
    const name = posix.basename(at)
    crumbs.unshift({ name: name === '' ? at : name, path: at })
    if (insideHome && at === home) break
    const up = posix.dirname(at)
    if (up === at) break
    at = up
  }
  return crumbs.slice(-WORKSPACE_CRUMBS_LIMIT)
}

function posixParent(target: string): string | undefined {
  const up = posix.dirname(posix.normalize(target))
  if (up === target || posix.dirname(up) === up) return undefined
  return up
}

/** Remote workspace validation, directory browsing, and folder creation over `ssh -T`. */
export function createRemoteFsBridge(transport: SshTransport, remoteHome: string): RemoteFsBridge {
  const cleanHome = assertRemotePath(remoteHome, 'remoteHome')
  return {
    async validateCwd(candidate: string): Promise<string> {
      const target = assertRemotePath(candidate, 'cwd')
      assertWorkspaceAllowed(target, cleanHome)
      const res = await transport.execShell(`cd ${shellQuote(target)} 2>/dev/null && pwd -P`, { timeoutMs: 10_000 })
      const resolved = res.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('/'))
      if (res.code !== 0 || !resolved) {
        throw new ProtocolError('E_VALIDATION', 'remote working directory does not exist')
      }
      assertWorkspaceAllowed(resolved, cleanHome)
      return resolved
    },

    async browse(path: string | undefined, showHidden: boolean): Promise<ResultOf<'node.workspace.browse'>> {
      const requested = path ? assertRemotePath(path, 'path') : cleanHome
      assertWorkspaceAllowed(requested, cleanHome)
      const qTarget = shellQuote(requested)
      const script = [
        `t=$(cd ${qTarget} 2>/dev/null && pwd -P) || { echo '__AA_ERR_NODIR__'; exit 2; }`,
        `printf 'REAL\\t%s\\n' "$t"`,
        `for p in "$t"/* "$t"/.*; do`,
        `  [ -e "$p" ] || continue`,
        `  n=$(basename "$p")`,
        `  [ "$n" = "." ] || [ "$n" = ".." ] && continue`,
        `  if [ -d "$p" ]; then printf 'DIR\\t%s\\n' "$n"; fi`,
        `done`,
      ].join('\n')
      const res = await transport.execShell(script, { timeoutMs: 15_000 })
      if (res.code !== 0 || res.stdout.includes('__AA_ERR_NODIR__')) {
        throw new ProtocolError('E_VALIDATION', 'remote directory does not exist or is not readable')
      }
      let realPath = requested
      const denied = remoteDeniedDirs(cleanHome)
      const entries: Array<{ name: string; path: string; hidden?: true }> = []
      for (const line of res.stdout.split(/\r?\n/)) {
        const idx = line.indexOf('\t')
        if (idx < 0) continue
        const tag = line.slice(0, idx)
        const val = line.slice(idx + 1)
        if (tag === 'REAL' && val.startsWith('/')) {
          realPath = posix.normalize(val)
          assertWorkspaceAllowed(realPath, cleanHome)
        } else if (tag === 'DIR' && val) {
          const hidden = val.startsWith('.')
          if (hidden && !showHidden) continue
          const full = posix.join(realPath, val)
          if (val.length > 500 || full.length > 4_096) continue
          if (denied.some((d) => isWithinPosix(full, d))) continue
          entries.push({ name: val, path: full, ...(hidden ? { hidden: true as const } : {}) })
        }
      }
      entries.sort((a, b) => {
        const al = a.name.toLowerCase(), bl = b.name.toLowerCase()
        if (al !== bl) return al < bl ? -1 : 1
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
      })
      const parent = posixParent(realPath)
      return {
        path: realPath,
        home: cleanHome,
        ...(parent !== undefined ? { parent } : {}),
        crumbs: posixCrumbs(realPath, cleanHome),
        entries: entries.slice(0, WORKSPACE_BROWSE_LIMIT),
      }
    },

    async create(name: string, parent: string | undefined): Promise<{ cwd: string }> {
      if (!name || name === '.' || name === '..' || /[\/\\\0\r\n]/.test(name)) {
        throw new ProtocolError('E_VALIDATION', 'invalid project name')
      }
      const base = parent ? assertRemotePath(parent, 'parent') : posix.join(cleanHome, 'projects')
      assertWorkspaceAllowed(base, cleanHome)
      const target = posix.join(base, name)
      assertWorkspaceAllowed(target, cleanHome)
      const res = await transport.execShell(`mkdir -p ${shellQuote(target)} && cd ${shellQuote(target)} && pwd -P`, { timeoutMs: 10_000 })
      const resolved = res.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('/'))
      if (res.code !== 0 || !resolved) {
        throw new ProtocolError('E_INTERNAL', res.stderr.trim() || 'failed to create remote directory')
      }
      return { cwd: resolved }
    },
  }
}

const readSchema = { type: 'object', properties: { path: { type: 'string' }, maxBytes: { type: 'integer', minimum: 1, maximum: MAX_READ_BYTES } }, required: ['path'], additionalProperties: false }
const listSchema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false }
const writeSchema = { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false }

/** Remote `fs.read`, `fs.list`, and `fs.write` tools implemented over POSIX `ssh -T` (zero remote Node required). */
export function buildRemoteDeviceTools(transport: SshTransport, remoteHome: string): DeviceTool[] {
  const cleanHome = assertRemotePath(remoteHome, 'remoteHome')
  const sshDir = posix.join(cleanHome, '.ssh')

  const assertReadableOrWritable = (rawPath: unknown): string => {
    const p = assertRemotePath(rawPath, 'path')
    if (isWithinPosix(p, sshDir)) {
      throw new ProtocolError('E_FORBIDDEN', 'reading or modifying remote ~/.ssh is forbidden')
    }
    return p
  }

  return [
    {
      decl: { name: 'fs.read', tier: 'read', scope: 'workspace', schema: readSchema, description: 'Read a UTF-8 text file on the remote SSH host.' },
      async run(args) {
        const path = assertReadableOrWritable(args['path'])
        const maxBytes = typeof args['maxBytes'] === 'number' && Number.isSafeInteger(args['maxBytes'])
          ? Math.min(Math.max(1, args['maxBytes']), MAX_READ_BYTES)
          : MAX_READ_BYTES
        const q = shellQuote(path)
        const script = [
          `[ -f ${q} ] || { echo '__AA_NOFILE__'; exit 2; }`,
          `sz=$(wc -c < ${q} | tr -d ' ')`,
          `printf 'SIZE\\t%s\\n' "$sz"`,
          `head -c ${String(maxBytes)} ${q}`,
        ].join('\n')
        const res = await transport.execShell(script, { timeoutMs: 15_000 })
        if (res.code !== 0 || res.stdout.startsWith('__AA_NOFILE__')) {
          throw new ProtocolError('E_NOT_FOUND', 'remote file does not exist', { path } as never)
        }
        const nl = res.stdout.indexOf('\n')
        const header = nl >= 0 ? res.stdout.slice(0, nl) : res.stdout
        const body = nl >= 0 ? res.stdout.slice(nl + 1) : ''
        const totalSize = header.startsWith('SIZE\t') ? Number.parseInt(header.slice(5).trim(), 10) : Buffer.byteLength(body)
        const bytes = Buffer.byteLength(body, 'utf8')
        return { path, text: body, bytes, truncated: Number.isFinite(totalSize) ? totalSize > bytes : false }
      },
    },
    {
      decl: { name: 'fs.list', tier: 'read', scope: 'workspace', schema: listSchema, description: 'List one directory on the remote SSH host.' },
      async run(args) {
        const path = assertReadableOrWritable(args['path'])
        const q = shellQuote(path)
        const script = [
          `[ -d ${q} ] || { echo '__AA_NODIR__'; exit 2; }`,
          `for p in ${q}/* ${q}/.*; do`,
          `  [ -e "$p" ] || [ -L "$p" ] || continue`,
          `  n=$(basename "$p")`,
          `  [ "$n" = "." ] || [ "$n" = ".." ] && continue`,
          `  if [ -L "$p" ]; then k=symlink; elif [ -d "$p" ]; then k=dir; elif [ -f "$p" ]; then k=file; else k=other; fi`,
          `  printf '%s\\t%s\\n' "$k" "$n"`,
          `done`,
        ].join('\n')
        const res = await transport.execShell(script, { timeoutMs: 15_000 })
        if (res.code !== 0 || res.stdout.startsWith('__AA_NODIR__')) {
          throw new ProtocolError('E_NOT_FOUND', 'remote directory does not exist', { path } as never)
        }
        const entries: Array<{ name: string; kind: 'file' | 'dir' | 'symlink' | 'other' }> = []
        for (const line of res.stdout.split(/\r?\n/)) {
          const idx = line.indexOf('\t')
          if (idx < 0) continue
          const k = line.slice(0, idx)
          const name = line.slice(idx + 1)
          if (!name) continue
          const kind = k === 'dir' ? 'dir' : k === 'file' ? 'file' : k === 'symlink' ? 'symlink' : 'other'
          entries.push({ name, kind })
        }
        return { path, entries: entries.slice(0, MAX_LIST_ENTRIES), truncated: entries.length > MAX_LIST_ENTRIES }
      },
    },
    {
      decl: { name: 'fs.write', tier: 'act', scope: 'workspace', schema: writeSchema, description: 'Write a UTF-8 text file atomically on the remote SSH host.' },
      async run(args) {
        const path = assertReadableOrWritable(args['path'])
        if (typeof args['content'] !== 'string' || Buffer.byteLength(args['content']) > MAX_WRITE_BYTES) {
          throw new ProtocolError('E_VALIDATION', 'content must be a UTF-8 string up to 1 MiB')
        }
        const b64 = Buffer.from(args['content'], 'utf8').toString('base64')
        const dir = posix.dirname(path)
        const tmp = `${path}.aa-tmp-${randomUUID().slice(0, 8)}`
        const script = `mkdir -p ${shellQuote(dir)} && base64 -d > ${shellQuote(tmp)} && mv -f ${shellQuote(tmp)} ${shellQuote(path)}`
        const res = await transport.execShell(script, { timeoutMs: 15_000, stdin: b64 })
        if (res.code !== 0) {
          throw new ProtocolError('E_INTERNAL', res.stderr.trim() || 'remote write failed')
        }
        return { path, bytes: Buffer.byteLength(args['content'], 'utf8') }
      },
    },
  ]
}

/** Remote attachment stager over `ssh -T`: uploads binary blobs atomically to `${remoteHome}/.anywhereai/attachments/<sessionId>/`. */
export function createRemoteAttachmentStager(transport: SshTransport, remoteHome: string): RemoteAttachmentStager {
  const cleanHome = assertRemotePath(remoteHome, 'remoteHome')
  return {
    async stage(opts): Promise<string> {
      const safeSession = sanitizeSegment(opts.sessionId, 80, 'session')
      const safeId = sanitizeSegment(opts.attachmentId, 80, 'att')
      const safeName = sanitizeSegment(opts.fileName, 120, 'file')
      const sessionDir = posix.join(cleanHome, '.anywhereai', 'attachments', safeSession)
      const dest = posix.join(sessionDir, `${safeId}_${safeName}`)
      const qDest = shellQuote(dest)
      const check = await transport.execShell(
        `[ -f ${qDest} ] && sz=$(wc -c < ${qDest} | tr -d ' ') && [ "$sz" = "${String(opts.data.length)}" ] && echo __AA_OK__`,
        { timeoutMs: 10_000 },
      ).catch(() => ({ code: 1, stdout: '', stderr: '' }))
      if (check.code === 0 && check.stdout.includes('__AA_OK__')) {
        return dest
      }
      const tmp = `${dest}.aa-tmp-${randomUUID().slice(0, 8)}`
      const qTmp = shellQuote(tmp)
      const qDir = shellQuote(sessionDir)
      const b64 = opts.data.toString('base64')
      const script = `mkdir -p -m 700 ${qDir} && (base64 -d 2>/dev/null || base64 -D) > ${qTmp} && chmod 600 ${qTmp} && mv -f ${qTmp} ${qDest}`
      const res = await transport.execShell(script, { timeoutMs: 30_000, stdin: b64 })
      if (res.code !== 0) {
        await transport.execShell(`rm -f ${qTmp}`, { timeoutMs: 5_000 }).catch(() => undefined)
        throw new ProtocolError('E_AGENT_UNAVAILABLE', res.stderr.trim() || 'failed to stage remote attachment')
      }
      return dest
    },

    async cleanupSession(sessionId: string): Promise<void> {
      const safeSession = sanitizeSegment(sessionId, 80, 'session')
      const sessionDir = posix.join(cleanHome, '.anywhereai', 'attachments', safeSession)
      await transport.execShell(`rm -rf ${shellQuote(sessionDir)}`, { timeoutMs: 10_000 }).catch(() => undefined)
    },
  }
}

/** Remote external session discovery and lossless full-history import over `ssh -T`. */
export function createRemoteDiscoveryBridge(
  transport: SshTransport,
  remoteHome: string,
  enabledAgentIds: readonly string[],
): RemoteDiscoveryBridge {
  const cleanHome = assertRemotePath(remoteHome, 'remoteHome')
  const fileIndex = new Map<string, { engine: 'claude' | 'codex'; file: string }>()

  return {
    async discover(params: ParamsOf<'node.session.discover'>): Promise<ResultOf<'node.session.discover'>['sessions']> {
      const wantClaude = enabledAgentIds.includes('claude') && (!params.agentId || params.agentId === 'claude')
      const wantCodex = enabledAgentIds.includes('codex') && (!params.agentId || params.agentId === 'codex')
      const scriptParts: string[] = []
      if (wantClaude) {
        const root = shellQuote(posix.join(cleanHome, '.claude', 'projects'))
        scriptParts.push(
          `if [ -d ${root} ]; then find ${root} -maxdepth 2 -type f -name '*.jsonl' 2>/dev/null | head -n 120 | while IFS= read -r f; do m=$(stat -c '%Y' "$f" 2>/dev/null || stat -f '%m' "$f" 2>/dev/null || echo 0); h=$(head -n 3 "$f" | tr '\\r\\n' '  ' | cut -c1-400); printf 'CLAUDE\\t%s\\t%s\\t%s\\n' "$m" "$f" "$h"; done; fi`,
        )
      }
      if (wantCodex) {
        const root = shellQuote(posix.join(cleanHome, '.codex', 'sessions'))
        scriptParts.push(
          `if [ -d ${root} ]; then find ${root} -maxdepth 5 -type f -name 'rollout-*.jsonl' 2>/dev/null | head -n 120 | while IFS= read -r f; do m=$(stat -c '%Y' "$f" 2>/dev/null || stat -f '%m' "$f" 2>/dev/null || echo 0); h=$(head -n 3 "$f" | tr '\\r\\n' '  ' | cut -c1-400); printf 'CODEX\\t%s\\t%s\\t%s\\n' "$m" "$f" "$h"; done; fi`,
        )
      }
      if (scriptParts.length === 0) return []
      const res = await transport.execShell(scriptParts.join('; '), { timeoutMs: 20_000 })
      const out: ResultOf<'node.session.discover'>['sessions'] = []
      const uuidTail = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i
      for (const line of res.stdout.split(/\r?\n/)) {
        const p1 = line.indexOf('\t')
        if (p1 < 0) continue
        const kind = line.slice(0, p1)
        const rest1 = line.slice(p1 + 1)
        const p2 = rest1.indexOf('\t')
        if (p2 < 0) continue
        const mtimeSec = Number.parseInt(rest1.slice(0, p2), 10)
        const rest2 = rest1.slice(p2 + 1)
        const p3 = rest2.indexOf('\t')
        const file = p3 >= 0 ? rest2.slice(0, p3) : rest2
        const snippet = p3 >= 0 ? rest2.slice(p3 + 1) : ''
        if (!file.startsWith('/')) continue
        const cwdMatch = /"cwd"\s*:\s*"([^"]+)"/.exec(snippet)
        const cwd = cwdMatch?.[1]
        if (params.cwd && cwd !== params.cwd) continue
        if (kind === 'CLAUDE') {
          const id = posix.basename(file, '.jsonl')
          if (id.startsWith('agent-')) continue
          fileIndex.set(`claude:${id}`, { engine: 'claude', file })
          out.push({
            agentId: 'claude',
            engine: 'claude',
            engineRef: id,
            title: id.slice(0, 60),
            ...(cwd ? { cwd } : {}),
            ...(Number.isFinite(mtimeSec) && mtimeSec > 0 ? { lastAt: mtimeSec * 1000 } : {}),
            sourceStore: 'remote-claude',
            sourceLabel: `Claude (${transport.target.host})`,
            canImportHistory: true,
          })
        } else if (kind === 'CODEX') {
          const id = uuidTail.exec(file)?.[1] ?? posix.basename(file, '.jsonl')
          fileIndex.set(`codex:${id}`, { engine: 'codex', file })
          out.push({
            agentId: 'codex',
            engine: 'codex',
            engineRef: id,
            title: id.slice(0, 60),
            ...(cwd ? { cwd } : {}),
            ...(Number.isFinite(mtimeSec) && mtimeSec > 0 ? { lastAt: mtimeSec * 1000 } : {}),
            sourceStore: 'remote-codex',
            sourceLabel: `Codex (${transport.target.host})`,
            canImportHistory: true,
          })
        }
      }
      let filtered = out
      if (params.query && params.query.trim()) {
        const q = params.query.trim().toLowerCase()
        filtered = filtered.filter((s) => s.title.toLowerCase().includes(q) || s.engineRef.toLowerCase().includes(q) || (s.cwd?.toLowerCase().includes(q) ?? false))
      }
      filtered.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
      return filtered.slice(0, params.limit)
    },

    async importHistory(params: ParamsOf<'node.session.import_history'>): Promise<ImportedHistoryBatch> {
      const key = `${params.agentId}:${params.engineRef}`
      let entry = fileIndex.get(key)
      if (!entry && (params.agentId === 'claude' || params.agentId === 'codex')) {
        const safeRef = params.engineRef.replace(/[^A-Za-z0-9._-]/g, '')
        const findCmd = params.agentId === 'claude'
          ? `find ${shellQuote(posix.join(cleanHome, '.claude', 'projects'))} -maxdepth 2 -type f -name ${shellQuote(`${safeRef}.jsonl`)} 2>/dev/null | head -n 1`
          : `find ${shellQuote(posix.join(cleanHome, '.codex', 'sessions'))} -maxdepth 5 -type f -name ${shellQuote(`*${safeRef}.jsonl`)} 2>/dev/null | head -n 1`
        const found = await transport.execShell(findCmd, { timeoutMs: 10_000 })
        const file = found.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('/'))
        if (file) entry = { engine: params.agentId, file }
      }
      if (!entry) {
        return { events: [], nextSourceSeq: Math.max(0, params.afterSourceSeq ?? 0), hasMore: false, truncated: false }
      }
      const res = await transport.execShell(`cat ${shellQuote(entry.file)}`, { timeoutMs: 25_000 })
      if (res.code !== 0 || !res.stdout) {
        return { events: [], nextSourceSeq: Math.max(0, params.afterSourceSeq ?? 0), hasMore: false, truncated: false }
      }
      const tmpDir = mkdtempSync(join(tmpdir(), 'aa-ssh-import-'))
      try {
        const localFile = join(tmpDir, 'transcript.jsonl')
        writeFileSync(localFile, res.stdout, 'utf8')
        const opts = {
          sessionId: params.sessionId,
          engineRef: params.engineRef,
          ...(params.afterSourceSeq !== undefined ? { afterSourceSeq: params.afterSourceSeq } : {}),
          maxEvents: params.maxEvents,
          maxBytes: params.maxBytes,
        }
        return entry.engine === 'claude'
          ? importClaudeTranscript(localFile, opts)
          : importCodexRollout(localFile, opts)
      } finally {
        try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    },
  }
}

const TERM_LIMIT = 8
const TERM_BUFFER_CHUNKS = 256
const TERM_TTL = 30_000

interface RemoteTermRec {
  info: TerminalInfo
  ownerId: string
  pty: IPty
  output: Array<{ seq: number; data: string }>
  seq: number
  status: 'running' | 'exited'
  exitCode: number | null
  timer: NodeJS.Timeout
  inputs: Map<string, string>
}

/** Interactive remote terminal backed by local `node-pty` running `ssh -tt` (zero port forwarding). */
export class RemoteTerminalRegistry implements TerminalController {
  private readonly records = new Map<string, RemoteTermRec>()
  private readonly transport: SshTransport

  constructor(transport: SshTransport) {
    this.transport = transport
  }

  open(input: ParamsOf<'node.terminal.open'> & { cwd: string }): TerminalInfo {
    const existing = this.records.get(input.terminalId)
    if (existing) return this.require(input).info
    if (this.records.size >= TERM_LIMIT) throw new ProtocolError('E_CONFLICT', 'too many open terminals')
    const require = createRequire(import.meta.url)
    const root = dirname(require.resolve('node-pty/package.json'))
    if (process.platform !== 'win32') {
      const helper = join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper')
      if (existsSync(helper) && !(statSync(helper).mode & 0o100)) chmodSync(helper, statSync(helper).mode | 0o100)
    }
    const { spawn } = require('node-pty') as typeof import('node-pty')
    const sshBin = this.transport.target.sshBinary ?? 'ssh'
    const remoteCmd = `cd ${shellQuote(input.cwd)} && exec "\${SHELL:-/bin/sh}" -l`
    const sshArgs = [...buildSshBaseArgs(this.transport.target, { tty: true }), sshDestination(this.transport.target), remoteCmd]
    const env: Record<string, string> = { TERM: 'xterm-256color', COLORTERM: 'truecolor' }
    for (const k of ['PATH', 'HOME', 'USER', 'SSH_AUTH_SOCK', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR']) {
      if (process.env[k]) env[k] = process.env[k]!
    }
    let pty: IPty
    try {
      pty = spawn(sshBin, sshArgs, { cwd: process.cwd(), env, name: 'xterm-256color', cols: input.cols, rows: input.rows })
    } catch {
      throw new ProtocolError('E_AGENT_UNAVAILABLE', 'remote SSH terminal could not start')
    }
    const info: TerminalInfo = {
      terminalId: input.terminalId,
      sessionId: input.sessionId,
      cwd: input.cwd,
      shell: `ssh:${this.transport.target.host}`,
      pid: pty.pid,
      cols: input.cols,
      rows: input.rows,
    }
    const record: RemoteTermRec = {
      info,
      ownerId: input.ownerId,
      pty,
      output: [],
      seq: 0,
      status: 'running',
      exitCode: null,
      timer: setTimeout(() => { void this.close(input) }, TERM_TTL),
      inputs: new Map(),
    }
    record.timer.unref()
    this.records.set(input.terminalId, record)
    pty.onData((data) => {
      for (let at = 0; at < data.length; at += 4_096) record.output.push({ seq: ++record.seq, data: data.slice(at, at + 4_096) })
      if (record.output.length > TERM_BUFFER_CHUNKS) record.output.splice(0, record.output.length - TERM_BUFFER_CHUNKS)
    })
    pty.onExit(({ exitCode }) => { record.status = 'exited'; record.exitCode = exitCode })
    return info
  }

  private require(input: { terminalId: string; sessionId: string; ownerId: string }): RemoteTermRec {
    const record = this.records.get(input.terminalId)
    if (!record) throw new ProtocolError('E_NOT_FOUND', 'terminal is closed')
    if (record.ownerId !== input.ownerId || record.info.sessionId !== input.sessionId) {
      throw new ProtocolError('E_FORBIDDEN', 'terminal belongs to a different owner or session')
    }
    clearTimeout(record.timer)
    record.timer = setTimeout(() => { void this.close(input) }, TERM_TTL)
    record.timer.unref()
    return record
  }

  input(input: ParamsOf<'node.terminal.input'>): { accepted: boolean } {
    const record = this.require(input)
    if (record.status === 'exited') return { accepted: false }
    const hash = createHash('sha256').update(input.data).digest('hex')
    if (record.inputs.has(input.inputId) && record.inputs.get(input.inputId) !== hash) {
      throw new ProtocolError('E_CONFLICT', 'terminal input id was reused with different bytes')
    }
    if (!record.inputs.has(input.inputId)) {
      record.inputs.set(input.inputId, hash)
      record.pty.write(input.data)
    }
    return { accepted: true }
  }

  resize(input: ParamsOf<'node.terminal.resize'>): { accepted: boolean } {
    const record = this.require(input)
    if (record.status === 'exited') return { accepted: false }
    record.pty.resize(input.cols, input.rows)
    record.info.cols = input.cols
    record.info.rows = input.rows
    return { accepted: true }
  }

  read(input: ParamsOf<'node.terminal.read'>): TerminalReadResult {
    const record = this.require(input)
    if (input.after > record.seq) throw new ProtocolError('E_VALIDATION', 'terminal cursor is beyond the latest output')
    const chunks = record.output.filter((c) => c.seq > input.after).slice(0, 8)
    return {
      terminalId: input.terminalId,
      chunks,
      cursor: chunks.at(-1)?.seq ?? input.after,
      truncated: input.after < (record.output[0]?.seq ?? 1) - 1,
      status: record.status,
      exitCode: record.exitCode,
    }
  }

  async close(input: { terminalId: string; sessionId: string; ownerId: string }): Promise<{ closed: boolean }> {
    if (!this.records.has(input.terminalId)) return { closed: true }
    const record = this.require(input)
    clearTimeout(record.timer)
    this.records.delete(input.terminalId)
    try { record.pty.kill() } catch { /* ignore */ }
    return { closed: true }
  }

  async closeSession(sessionId: string): Promise<void> {
    await Promise.all(
      [...this.records.values()]
        .filter((r) => r.info.sessionId === sessionId)
        .map((r) => this.close({ terminalId: r.info.terminalId, sessionId, ownerId: r.ownerId })),
    )
  }

  async closeAll(): Promise<void> {
    await Promise.all(
      [...this.records.values()].map((r) => this.close({ terminalId: r.info.terminalId, sessionId: r.info.sessionId, ownerId: r.ownerId })),
    )
  }
}
