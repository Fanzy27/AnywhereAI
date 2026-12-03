/**
 * DSH + ds-bot child-process host (desktop-shell-eval.md §8 spike, architecture decision 4 "Y").
 *
 * Starts the pinned DSH host script as a CHILD PROCESS (`fork(host.mjs)` under Electron 44.7 node mode or a bundled Node 24),
 * waits for the IPC `ready` message (launch URL), exchanges the launch token for a cookie with `fetch(redirect:'manual')`
 * (no page is ever loaded), then speaks `POST /api/bot {endpoint,payload}` and `GET /api/bot/feed` (SSE) with reconnect
 * via `hello`. Never calls `phone-*` or `folder-pick` endpoints (native dialogs).
 *
 * Process model follows DS-Bot app/src/host-process.mjs (Apache-2.0, see NOTICE): `--expose-internals`, ELECTRON_RUN_AS_NODE,
 * stderr tail, token redaction, shutdown message then kill after a grace period. Own TypeScript rewrite, no copied code.
 *
 * ISOLATION (data-locations §1): DSH_HOME and every DS_BOT_* path point INTO the resolved data directory; nothing else is
 * written. `isolateHome` additionally points HOME at a directory inside it (tests; production default is off because DSH's
 * local-agent detection looks in the user's real ~/.local/bin).
 */
import { fork, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { NodeMcpSyncParams } from '@anywhereai/protocol'

export const DSH_PINNED = { dsh: '0.2.2-rc.1', electron: '44.7.0', node: '>=24.9' } as const

export interface DshHostOptions {
  /** `host.mjs` of the pinned install. */
  hostEntry: string
  /** Install dir (holds node_modules + ds-bot); becomes the child's cwd. */
  installDir: string
  /** Node 24 binary, or the Electron binary (then `electronAsNode` must be true). */
  nodeExecutable: string
  electronAsNode?: boolean
  /** Resolved data dir (AA_HOME). DSH data lives in `<dataDir>/dsh`. */
  dataDir: string
  /** Workspace for Bots (DS_BOT_WORKSPACE). */
  workspaceDir: string
  /** Shell data dir (DS_BOT_SHELL_DATA). Default `<dataDir>/dsh-shell`. */
  shellDataDir?: string
  /** Point HOME at `<dataDir>/dsh-home` so nothing can leak into the real home. */
  isolateHome?: boolean
  /** Extra env (model endpoint etc.). Secrets are passed here by the caller and never logged. */
  env?: Record<string, string>
  /** PATH for the child (default: parent's). */
  pathEnv?: string
  startTimeoutMs?: number
  stopGraceMs?: number
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void
}

const ReadyMessage = z.looseObject({ type: z.literal('ready'), url: z.string().url() })
const FatalMessage = z.looseObject({ type: z.literal('fatal'), message: z.string() })
const ApiReply = z.looseObject({ ok: z.boolean(), value: z.unknown().optional(), error: z.unknown().optional() })

const redactToken = (t: string): string => t.replace(/([?&]token=)[^&\s"']+/g, '$1<hidden>')

export type DshState = 'stopped' | 'starting' | 'ready' | 'stopping' | 'failed'

export interface FeedEvent { event: string; data: unknown }

export class DshHost {
  private child: ChildProcess | undefined
  private st: DshState = 'stopped'
  private starting: Promise<void> | undefined
  private base: string | undefined
  private cookie = ''
  private stderrTail = ''
  private feedAbort: AbortController | undefined
  private readonly feedListeners = new Set<(e: FeedEvent) => void>()
  private readonly o: DshHostOptions
  private exitWaiter: Promise<void> | undefined
  private latestMcpSync: NodeMcpSyncParams | undefined
  private readonly ipcPending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()

  constructor(o: DshHostOptions) { this.o = o }

  state(): DshState { return this.st }
  /** Origin of the loopback server once ready (no token). */
  origin(): string | undefined { return this.base }

  /** Environment for the child: sanitised, with every location pointing into `dataDir`. Exported for isolation tests. */
  buildEnv(): Record<string, string> {
    const o = this.o
    const shell = o.shellDataDir ?? join(o.dataDir, 'dsh-shell')
    const home = join(o.dataDir, 'dsh-home')
    const env: Record<string, string> = {
      PATH: o.pathEnv ?? process.env.PATH ?? '',
      DSH_HOME: join(o.dataDir, 'dsh'),
      DS_BOT_HOME: join(o.dataDir, 'dsh'),
      DS_BOT_WORKSPACE: o.workspaceDir,
      DS_BOT_SHELL_DATA: shell,
      DS_BOT_RUNTIME_DIR: join(o.dataDir, 'dsh-runtime'),
      DS_BOT_COMPUTER_HELPER_HOME: join(o.dataDir, 'dsh-computer-use'),
      DS_BOT_APP: '1',
      DS_BOT_PORT: '0',
      ...(o.isolateHome ? { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local', 'share') } : (process.env.HOME ? { HOME: process.env.HOME } : {})),
      ...(o.electronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      ...(o.env ?? {}),
    }
    return env
  }

  /** Lazy start: concurrent callers share one start. Resolves when the API answers `hello`. */
  start(): Promise<void> {
    if (this.st === 'ready') return Promise.resolve()
    this.starting ??= this.doStart().finally(() => { this.starting = undefined })
    return this.starting
  }

  private async doStart(): Promise<void> {
    const o = this.o
    this.st = 'starting'
    this.stderrTail = ''
    for (const d of [join(o.dataDir, 'dsh'), join(o.dataDir, 'dsh-shell'), join(o.dataDir, 'dsh-runtime'), o.workspaceDir, ...(o.isolateHome ? [join(o.dataDir, 'dsh-home')] : [])]) mkdirSync(d, { recursive: true })
    const child = fork(o.hostEntry, [], {
      cwd: o.installDir, execPath: o.nodeExecutable, execArgv: ['--expose-internals'], env: this.buildEnv(), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    this.child = child
    child.stdout?.setEncoding('utf8'); child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (c: string) => { o.log?.('debug', 'dsh stdout', { text: redactToken(c).slice(0, 500) }) })
    child.stderr?.on('data', (c: string) => { this.stderrTail = (this.stderrTail + c).slice(-8_192) })
    this.exitWaiter = new Promise<void>((r) => { child.once('close', () => { r() }) })
    child.on('message', (m: unknown) => {
      if (m !== null && typeof m === 'object' && (m as { type?: unknown }).type === 'response') {
        const resp = m as { id?: unknown; value?: unknown; error?: unknown }
        if (typeof resp.id === 'string') {
          const p = this.ipcPending.get(resp.id)
          if (p) {
            clearTimeout(p.timer)
            this.ipcPending.delete(resp.id)
            if (resp.error !== undefined) p.reject(new Error(typeof resp.error === 'string' ? resp.error : 'DSH IPC error'))
            else p.resolve(resp.value)
          }
        }
      }
    })
    child.on('exit', (code) => {
      this.o.log?.(this.st === 'stopping' ? 'info' : 'warn', 'dsh host exited', { code })
      if (this.st !== 'stopping') this.st = 'failed'
      this.child = undefined
      this.base = undefined
      this.cookie = ''
      this.feedAbort?.abort()
      for (const [id, p] of this.ipcPending) {
        clearTimeout(p.timer)
        p.reject(new Error('DSH host exited'))
        this.ipcPending.delete(id)
      }
    })
    let url: string
    try {
      url = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => { reject(new Error('DSH host did not become ready in time')) }, o.startTimeoutMs ?? 120_000)
        timer.unref?.()
        child.on('message', (m: unknown) => {
          const r = ReadyMessage.safeParse(m)
          if (r.success) { clearTimeout(timer); resolve(r.data.url); return }
          const f = FatalMessage.safeParse(m)
          if (f.success) { clearTimeout(timer); reject(new Error(`DSH host failed: ${f.data.message}`)) }
        })
        child.once('error', (e) => { clearTimeout(timer); reject(e) })
        child.once('exit', (c) => { clearTimeout(timer); reject(new Error(`DSH host exited (${String(c)})`)) })
      })
      // Launch-token exchange without loading a page: 303 + Set-Cookie. The token is spent into a cookie and not kept.
      const u = new URL(url)
      this.base = u.origin
      const r = await fetch(url, { redirect: 'manual' })
      const cookies = r.headers.getSetCookie().map((c) => c.split(';')[0]).filter((c): c is string => c !== undefined && c !== '')
      if (cookies.length === 0) throw new Error(`launch URL exchange returned ${String(r.status)} with no cookie`)
      this.cookie = cookies.join('; ')
      await this.api('hello', { api: [1] })
      this.st = 'ready'
      if (this.latestMcpSync !== undefined) {
        await this.forwardMcpSync(this.latestMcpSync).catch((err) => {
          this.o.log?.('warn', 'dsh host mcp.sync replay failed', { error: err instanceof Error ? err.message : String(err) })
        })
      }
    } catch (e) {
      const msg = redactToken(`${e instanceof Error ? e.message : String(e)}${this.stderrTail.trim() ? `\n${this.stderrTail.trim().slice(-1500)}` : ''}`)
      this.st = 'failed'
      this.base = undefined
      this.cookie = ''
      await this.killNow()
      throw new Error(msg)
    }
  }

  /** `POST /api/bot`. Throws on transport error or `{ok:false}`. */
  async api(endpoint: string, payload: Record<string, unknown> = {}): Promise<unknown> {
    if (/^(phone-|folder-pick)/.test(endpoint)) throw new Error(`endpoint ${endpoint} is native-dialog only and never called`)
    if (this.base === undefined) throw new Error('DSH host is not started')
    const res = await fetch(`${this.base}/api/bot`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: this.cookie }, body: JSON.stringify({ endpoint, payload }) })
    const j = ApiReply.safeParse(await res.json().catch(() => ({})))
    if (!res.ok || !j.success || !j.data.ok) throw Object.assign(new Error(`dsh api ${endpoint} failed (${String(res.status)})`), { status: res.status, detail: j.success ? j.data.error : undefined })
    return j.data.value
  }

  onFeed(cb: (e: FeedEvent) => void): () => void { this.feedListeners.add(cb); return () => { this.feedListeners.delete(cb) } }

  /** Consume `GET /api/bot/feed` (SSE). On disconnect: backoff, reconnect, re-`hello` (a synthetic `resync` event tells consumers to re-read state). */
  startFeed(): void {
    if (this.feedAbort !== undefined && !this.feedAbort.signal.aborted) return
    const ac = new AbortController()
    this.feedAbort = ac
    void (async () => {
      let attempt = 0
      while (!ac.signal.aborted && this.st === 'ready') {
        try {
          const res = await fetch(`${this.base ?? ''}/api/bot/feed`, { headers: { cookie: this.cookie }, signal: ac.signal })
          if (!res.ok || res.body === null) throw new Error(`feed ${String(res.status)}`)
          if (attempt > 0) { const hello = await this.api('hello', { api: [1] }).catch(() => undefined); this.dispatch({ event: 'resync', data: hello }) }
          attempt = 0
          let buf = ''
          let pendingCr = false
          const dec = new TextDecoder()
          for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
            let piece = dec.decode(chunk, { stream: true })
            if (pendingCr) {
              pendingCr = false
              if (piece.startsWith('\n')) piece = piece.slice(1)
            }
            if (piece.endsWith('\r')) {
              pendingCr = true
              piece = `${piece.slice(0, -1)}\n`
            }
            buf += piece.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
            let i: number
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, i); buf = buf.slice(i + 2)
              let ev: string | undefined
              const dataLines: string[] = []
              for (const line of block.split('\n')) {
                if (line === '' || line.startsWith(':')) continue
                const colon = line.indexOf(':')
                const field = colon === -1 ? line : line.slice(0, colon)
                let value = colon === -1 ? '' : line.slice(colon + 1)
                if (value.startsWith(' ')) value = value.slice(1)
                if (field === 'event') ev = value
                else if (field === 'data') dataLines.push(value)
              }
              if (ev === undefined) continue
              const raw = dataLines.length > 0 ? dataLines.join('\n') : undefined
              let data: unknown = raw
              try { data = raw === undefined ? undefined : JSON.parse(raw) } catch { /* keep raw */ }
              this.dispatch({ event: ev, data })
            }
          }
        } catch { /* reconnect below */ }
        if (ac.signal.aborted) break
        attempt++
        const delay = Math.min(10_000, 250 * 2 ** Math.min(attempt, 6))
        await new Promise<void>((resolve) => {
          if (ac.signal.aborted) { resolve(); return }
          const onAbort = (): void => { clearTimeout(t); resolve() }
          const t = setTimeout(() => { ac.signal.removeEventListener('abort', onAbort); resolve() }, delay)
          t.unref?.()
          ac.signal.addEventListener('abort', onAbort, { once: true })
        })
      }
    })()
  }

  private dispatch(e: FeedEvent): void { for (const l of [...this.feedListeners]) { try { l(e) } catch { /* listener errors are theirs */ } } }

  /** Clean shutdown: IPC `shutdown`, wait, then SIGTERM, then SIGKILL. */
  async stop(): Promise<void> {
    const child = this.child
    if (child === undefined) {
      this.feedAbort?.abort()
      this.st = 'stopped'
      this.base = undefined
      this.cookie = ''
      return
    }
    this.st = 'stopping'
    this.feedAbort?.abort()
    if (child.connected) { try { child.send({ type: 'shutdown' }) } catch { /* gone */ } }
    const grace = this.o.stopGraceMs ?? 10_000
    const exited = this.exitWaiter ?? Promise.resolve()
    const within = (ms: number): Promise<boolean> => new Promise((r) => { const t = setTimeout(() => { r(false) }, ms); t.unref?.(); void exited.then(() => { clearTimeout(t); r(true) }) })
    if (!(await within(grace))) { child.kill('SIGTERM'); if (!(await within(5_000))) { child.kill('SIGKILL'); await within(2_000) } }
    this.child = undefined; this.st = 'stopped'; this.base = undefined; this.cookie = ''
  }

  private async killNow(): Promise<void> {
    const c = this.child
    this.child = undefined
    if (c !== undefined && c.exitCode === null) { c.kill('SIGKILL'); await (this.exitWaiter ?? Promise.resolve()) }
  }

  /** Cache and forward the latest `node.mcp.sync` payload to the DSH child when ready; safe no-op if stopped. */
  async sendMcpSync(payload: NodeMcpSyncParams): Promise<void> {
    this.latestMcpSync = payload
    if (this.st !== 'ready' || this.child === undefined || !this.child.connected) return
    await this.forwardMcpSync(payload)
  }

  getLatestMcpSync(): NodeMcpSyncParams | undefined {
    return this.latestMcpSync
  }

  private forwardMcpSync(payload: NodeMcpSyncParams, timeoutMs = 15_000): Promise<unknown> {
    const child = this.child
    if (child === undefined || !child.connected) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const id = randomUUID()
      const timer = setTimeout(() => {
        this.ipcPending.delete(id)
        reject(new Error('DSH mcp.sync IPC timed out'))
      }, timeoutMs)
      timer.unref?.()
      this.ipcPending.set(id, { resolve, reject, timer })
      try {
        child.send({ type: 'request', id, method: 'mcp.sync', params: payload }, (err) => {
          if (!err) return
          const p = this.ipcPending.get(id)
          if (p) {
            clearTimeout(p.timer)
            this.ipcPending.delete(id)
            reject(err)
          }
        })
      } catch (err) {
        clearTimeout(timer)
        this.ipcPending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  /** Health probe for the desktop manager: authenticated `hello` round trip. */
  async health(): Promise<{ ok: boolean; state: DshState }> {
    if (this.st !== 'ready') return { ok: false, state: this.st }
    try { await this.api('hello', { api: [1] }); return { ok: true, state: this.st } } catch { return { ok: false, state: this.st } }
  }
}
