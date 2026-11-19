/**
 * Desktop-facing manager: lazy-starts the device node + optional DSH host from resolved locations, exposes a tiny typed API
 * the Electron main process maps to `aa.device.*` / `aa.storage.*` IPC. No Electron import here. Own work.
 */
import { join } from 'node:path'
import { hostname } from 'node:os'
import { mkdirSync } from 'node:fs'
import { z } from 'zod'
import type { DeviceInfo } from '@anywhereai/protocol'
import { DeviceNode, type DeviceNodeOptions } from './node.ts'
import { createStorageService, type StorageService } from './storage.ts'
import { fileTokenStore } from './link/token-store.ts'
import { createClaudeAdapter } from './adapters/claude.ts'
import { createCodexAdapter } from './adapters/codex.ts'
import { DshHost, type DshHostOptions } from './dsh/host.ts'
import { readJsonFile, writeFileAtomic } from './fsutil.ts'
import { readLocationsFile } from './locations/store.ts'

export const PairInputSchema = z.object({ code: z.string().min(8).max(512), hubUrl: z.string().url().max(2048).optional() })
const HubFile = z.object({ hubUrl: z.string() })
const isWs = (u: string): boolean => /^wss?:\/\//.test(u)

export interface ManagerOptions {
  userDataDir: string
  programDir?: string
  appVersion: string
  platform: NodeJS.Platform
  homeDir?: string
  env?: Readonly<Record<string, string | undefined>>
  /** Explicit discovery roots (opt-in, never default). */
  discovery?: DeviceNodeOptions['discovery']
  /** DSH install (optional capability). Absent = capability not advertised. */
  dsh?: Omit<DshHostOptions, 'dataDir' | 'workspaceDir'>
  /** Overrides for tests. */
  agents?: DeviceNodeOptions['agents']
  log?: DeviceNodeOptions['log']
}

export interface DeviceStatus { state: string; paired: boolean; deviceId?: string; hubUrl?: string; dsh: { available: boolean; state: string }; node: boolean }

export function createDeviceManager(o: ManagerOptions) {
  const storage: StorageService = createStorageService({ userDataDir: o.userDataDir, ...(o.homeDir ? { homeDir: o.homeDir } : {}), ...(o.programDir ? { programDir: o.programDir } : {}), ...(o.env ? { env: o.env } : {}) })
  let node: DeviceNode | undefined
  let dsh: DshHost | undefined
  const stateDir = (): string => { const d = join(storage.resolve().home.path, 'node'); mkdirSync(d, { recursive: true }); return d }
  const tokenFile = (): string => join(stateDir(), 'device-token.json')
  const hubFile = (): string => join(stateDir(), 'hub.json')
  const hubUrl = (): string | undefined => o.env?.AA_HUB_URL ?? HubFile.safeParse(readJsonFile(hubFile())).data?.hubUrl

  function build(url: string): DeviceNode {
    const locations = storage.resolve()
    const device: Omit<DeviceInfo, 'id'> = { name: hostname().slice(0, 100), platform: o.platform === 'darwin' ? 'macos' : o.platform === 'win32' ? 'windows' : 'linux', os: { name: o.platform }, app: { name: 'AnywhereAI', version: o.appVersion } }
    const agents = o.agents ?? [
      { id: 'claude', name: 'Claude Code', adapter: createClaudeAdapter({ command: 'claude' }) },
      { id: 'codex', name: 'Codex', adapter: createCodexAdapter({ command: 'codex' }) },
    ]
    return new DeviceNode({
      hubUrl: url, stateDir: stateDir(), locations, homeDir: o.homeDir ?? process.env.HOME ?? '', store: fileTokenStore(tokenFile()), device, agents,
      ...(o.discovery ? { discovery: o.discovery } : {}), capabilities: o.dsh ? ['dsh-host'] : [], ...(o.log ? { log: o.log } : {}),
    })
  }

  return {
    storage,
    status(): DeviceStatus {
      const creds = fileTokenStore(tokenFile()).load()
      return { state: node?.link.state() ?? 'stopped', paired: creds !== undefined, ...(creds ? { deviceId: creds.deviceId } : {}), ...(hubUrl() ? { hubUrl: hubUrl() } : {}), dsh: { available: o.dsh !== undefined, state: dsh?.state() ?? 'stopped' }, node: node !== undefined } as DeviceStatus
    },
    /** Pair with a one-time code. Hub URL must be ws:// or wss://. */
    async pair(input: unknown): Promise<{ deviceId: string }> {
      const p = PairInputSchema.parse(input)
      const url = p.hubUrl ?? hubUrl()
      if (url === undefined || !isWs(url)) throw new Error('a ws:// or wss:// hub URL is required')
      const n = node ?? build(url)
      const r = await n.link.pair(p.code)
      writeFileAtomic(hubFile(), JSON.stringify({ hubUrl: url }))
      node = n
      return { deviceId: r.deviceId }
    },
    /** Lazy start: only when asked (and paired). */
    async start(): Promise<DeviceStatus> {
      const url = hubUrl()
      if (url === undefined || !isWs(url)) throw new Error('not configured: pair with a hub first')
      node ??= build(url)
      await node.start()
      return this.status()
    },
    async stop(): Promise<DeviceStatus> { await node?.stop(); node = undefined; await dsh?.stop(); dsh = undefined; return this.status() },
    async dshStart(): Promise<DeviceStatus> {
      if (o.dsh === undefined) throw new Error('DSH host is not installed in this build')
      const l = storage.resolve()
      dsh ??= new DshHost({ ...o.dsh, dataDir: l.home.path, workspaceDir: l.workspace.path })
      await dsh.start()
      return this.status()
    },
    async dshStop(): Promise<DeviceStatus> { await dsh?.stop(); return this.status() },
    async health(): Promise<{ node: string; dsh: boolean | null }> { return { node: node?.link.state() ?? 'stopped', dsh: dsh ? (await dsh.health()).ok : null } },
    /** Pause node + DSH around a data move (data-locations §4), then restart if it was running. */
    async moveStorage(input: unknown): Promise<unknown> {
      const wasRunning = node !== undefined, hadDsh = dsh?.state() === 'ready'
      await this.stop()
      try { return await storage.move(input) } finally { if (wasRunning) await this.start().catch(() => undefined); if (hadDsh) await this.dshStart().catch(() => undefined) }
    },
    locationsFile: () => readLocationsFile(o.userDataDir),
  }
}
export type DeviceManager = ReturnType<typeof createDeviceManager>
