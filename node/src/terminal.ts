/** Human-operated terminal registry. Uses Microsoft node-pty (MIT); lifecycle/cursor transport is own work. */
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { basename, delimiter, dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, statSync } from 'node:fs'
import type { IPty } from 'node-pty'
import { ProtocolError, type TerminalInfo, type TerminalReadResult } from '@anywhereai/protocol'
import { getSearchDirs } from './adapters/env.ts'

const LIMIT = 8
const BUFFER_CHUNKS = 256
const TTL = 30_000
type Chunk = { seq: number; data: string }
interface Rec { info: TerminalInfo; ownerId: string; pty: IPty; output: Chunk[]; seq: number; status: 'running' | 'exited'; exitCode: number | null; timer: NodeJS.Timeout; inputs: Map<string, string> }
export interface TerminalOptions { homeDir: string; env?: NodeJS.ProcessEnv; shell?: string }
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const processChildren = (pid: number): number[] => {
  try {
    const rows = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 2000 }).trim().split('\n').map(row => row.trim().split(/\s+/).map(Number))
    const children: number[] = [], owned = new Set([pid])
    for (let count = 0; count < rows.length; count++) {
      let added = false
      for (const [child, parent] of rows) if (owned.has(parent!) && !owned.has(child!)) { owned.add(child!); children.push(child!); added = true }
      if (!added) break
    }
    return children.reverse()
  } catch { return [] }
}

export class TerminalRegistry {
  private records = new Map<string, Rec>()
  private readonly options: TerminalOptions
  constructor(options: TerminalOptions) { this.options = options }

  open(input: { terminalId: string; sessionId: string; ownerId: string; cwd: string; cols: number; rows: number }): TerminalInfo {
    const existing = this.records.get(input.terminalId)
    if (existing) return this.require(input).info
    if (this.records.size >= LIMIT) throw new ProtocolError('E_CONFLICT', 'too many open terminals')
    const require = createRequire(import.meta.url)
    const root = dirname(require.resolve('node-pty/package.json'))
    // npm's macOS prebuild helper can arrive without its executable bit; it belongs to this dependency, never a user file.
    if (process.platform !== 'win32') {
      const helper = join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper')
      if (existsSync(helper) && !(statSync(helper).mode & 0o100)) chmodSync(helper, statSync(helper).mode | 0o100)
    }
    const { spawn } = require('node-pty') as typeof import('node-pty')
    const shell = this.options.shell ?? (process.platform === 'win32' ? 'powershell.exe' : this.options.env?.SHELL ?? process.env.SHELL ?? '/bin/sh')
    // Allow-list: the owner's shell must not inherit model/provider/client credentials from the Agent host process.
    const source = this.options.env ?? process.env
    const env: Record<string, string> = {}
    for (const key of ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'SystemRoot', 'COMSPEC', 'PATHEXT']) if (source[key]) env[key] = source[key]!
    // Because the PTY intentionally skips shell profile scripts (`-f` / `--norc`), enrich PATH with the same
    // agent & toolchain install directories (e.g. ~/.gemini/bin for `agy`, ~/.local/bin for `claude`/`codex`)
    // that the node uses for CLI discovery, while keeping explicit source PATH entries first.
    const sourcePathKey = Object.keys(source).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
    const enrichedPath = getSearchDirs(this.options.homeDir, {
      basePath: source[sourcePathKey] ?? '',
      includeShellPath: true,
      existingOnly: true,
    })
    if (enrichedPath.length > 0) {
      env[process.platform === 'win32' ? sourcePathKey : 'PATH'] = enrichedPath.join(delimiter)
    }
    Object.assign(env, { HOME: this.options.homeDir, USERPROFILE: this.options.homeDir, TERM: 'xterm-256color', COLORTERM: 'truecolor', ANYWHEREAI_TERMINAL: randomUUID() })
    let pty: IPty
    const shellArgs = process.platform === 'win32' ? ['-NoLogo', '-NoProfile'] : basename(shell).startsWith('zsh') ? ['-f', '-i'] : basename(shell).startsWith('bash') ? ['--noprofile', '--norc', '-i'] : ['-i']
    try { pty = spawn(shell, shellArgs, { cwd: input.cwd, env, name: 'xterm-256color', cols: input.cols, rows: input.rows }) }
    catch { throw new ProtocolError('E_AGENT_UNAVAILABLE', 'the device terminal could not start') }
    const info = { terminalId: input.terminalId, sessionId: input.sessionId, cwd: input.cwd, shell, pid: pty.pid, cols: input.cols, rows: input.rows }
    const record: Rec = { info, ownerId: input.ownerId, pty, output: [], seq: 0, status: 'running', exitCode: null, timer: setTimeout(() => { void this.close(input) }, TTL), inputs: new Map() }
    record.timer.unref()
    this.records.set(input.terminalId, record)
    pty.onData(data => {
      // Retain bounded raw ANSI/UTF-8 output; readers report gaps rather than pretend scrollback is complete.
      for (let at = 0; at < data.length; at += 4_096) record.output.push({ seq: ++record.seq, data: data.slice(at, at + 4_096) })
      if (record.output.length > BUFFER_CHUNKS) record.output.splice(0, record.output.length - BUFFER_CHUNKS)
    })
    pty.onExit(({ exitCode }) => { record.status = 'exited'; record.exitCode = exitCode })
    return info
  }

  private require(input: { terminalId: string; sessionId: string; ownerId: string }): Rec {
    const record = this.records.get(input.terminalId)
    if (!record) throw new ProtocolError('E_NOT_FOUND', 'terminal is closed')
    if (record.ownerId !== input.ownerId || record.info.sessionId !== input.sessionId) throw new ProtocolError('E_FORBIDDEN', 'terminal belongs to a different owner or session')
    clearTimeout(record.timer)
    record.timer = setTimeout(() => { void this.close(input) }, TTL); record.timer.unref()
    return record
  }
  input(input: { terminalId: string; sessionId: string; ownerId: string; inputId: string; data: string }): { accepted: boolean } {
    const record = this.require(input)
    if (record.status === 'exited') return { accepted: false }
    const hash = createHash('sha256').update(input.data).digest('hex')
    if (record.inputs.has(input.inputId) && record.inputs.get(input.inputId) !== hash) throw new ProtocolError('E_CONFLICT', 'terminal input id was reused with different bytes')
    if (!record.inputs.has(input.inputId)) {
      if (record.inputs.size >= 20_000) throw new ProtocolError('E_CONFLICT', 'terminal input ledger is full; reopen this terminal')
      record.inputs.set(input.inputId, hash)
      record.pty.write(input.data)
    }
    return { accepted: true }
  }
  resize(input: { terminalId: string; sessionId: string; ownerId: string; cols: number; rows: number }): { accepted: boolean } {
    const record = this.require(input)
    if (record.status === 'exited') return { accepted: false }
    record.pty.resize(input.cols, input.rows); record.info.cols = input.cols; record.info.rows = input.rows
    return { accepted: true }
  }
  read(input: { terminalId: string; sessionId: string; ownerId: string; after: number }): TerminalReadResult {
    const record = this.require(input)
    if (input.after > record.seq) throw new ProtocolError('E_VALIDATION', 'terminal cursor is beyond the latest output')
    const chunks = record.output.filter(chunk => chunk.seq > input.after).slice(0, 8)
    return { terminalId: input.terminalId, chunks, cursor: chunks.at(-1)?.seq ?? input.after, truncated: input.after < (record.output[0]?.seq ?? 1) - 1, status: record.status, exitCode: record.exitCode }
  }
  async close(input: { terminalId: string; sessionId: string; ownerId: string }): Promise<{ closed: boolean }> {
    if (!this.records.has(input.terminalId)) return { closed: true }
    const record = this.require(input); clearTimeout(record.timer); this.records.delete(input.terminalId)
    if (process.platform === 'win32') { try { record.pty.kill() } catch { /* already exited */ } }
    else {
      // PTYs have their own process group. Terminate descendants too, including long-running foreground commands.
      const children = record.status === 'running' ? processChildren(record.pty.pid) : []
      for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
        for (const child of children) { try { process.kill(child, signal) } catch { /* child already exited */ } }
        try { process.kill(-record.pty.pid, signal) } catch { /* group already gone */ }
        try { record.pty.kill(signal) } catch { /* already exited */ }
        if (signal === 'SIGTERM') await wait(80)
      }
    }
    return { closed: true }
  }
  async closeSession(sessionId: string): Promise<void> { await Promise.all([...this.records.values()].filter(record => record.info.sessionId === sessionId).map(record => this.close({ terminalId: record.info.terminalId, sessionId, ownerId: record.ownerId }))) }
  async closeAll(): Promise<void> { await Promise.all([...this.records.values()].map(record => this.close({ terminalId: record.info.terminalId, sessionId: record.info.sessionId, ownerId: record.ownerId }))) }
}
