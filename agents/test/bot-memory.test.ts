import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AnywhereBridge,
  BotMemoryInjector,
  MEMORY_SOURCE_KIND,
  StaticChiefLocator,
  boundBotMemory,
  resolveConfig,
  type AgentLike,
  type BridgeHost,
  type HubClient,
} from '../src/index.ts'

const { DshProjector } = await import(new URL('../runtime/projector.mjs', import.meta.url).href) as {
  DshProjector: new (emit: (ev: unknown) => void) => { event(ev: unknown): void }
}
const { platformContract, PLATFORM_PROMPT_VERSION } = await import(new URL('../runtime/platform-prompt.mjs', import.meta.url).href) as {
  platformContract: (vault: string, role?: string) => string
  PLATFORM_PROMPT_VERSION: string
}

test('boundBotMemory keeps short text and truncates cleanly on line boundary', () => {
  assert.equal(boundBotMemory('  line1\r\nline2  ', 50), 'line1\nline2')
  const long = Array.from({ length: 40 }, (_, i) => `- memory item #${i + 1} with details`).join('\n')
  const cut = boundBotMemory(long, 180)
  assert.ok(cut.length <= 180)
  assert.ok(cut.includes('[long-term memory truncated'))
})

test('BotMemoryInjector: injects on first sight and change, skips unchanged/304/empty, re-injects after forget()', async () => {
  let body = '== 长期记忆 ==\n- 偏好结论前置'
  let etag = '"v1"'
  const seenEtags: Array<string | undefined> = []
  const hub: Partial<HubClient> = {
    async fetchBotMemory(_botId, _sig, ifNoneMatch) {
      seenEtags.push(ifNoneMatch)
      if (ifNoneMatch === etag) return { kind: 'not-modified' }
      return { kind: 'ok', text: body, etag }
    },
  }
  const inj = new BotMemoryInjector(hub as HubClient, 2400)

  const d1 = await inj.next('ses-1', 'chief')
  assert.equal(d1.kind, 'inject')
  if (d1.kind === 'inject') assert.ok(d1.text.includes('偏好结论前置'))

  const d2 = await inj.next('ses-1', 'chief')
  assert.deepEqual(d2, { kind: 'skip', reason: 'not-modified' })
  assert.equal(seenEtags[1], '"v1"')

  // Content changed -> re-injects
  body = '== 长期记忆 ==\n- 偏好结论前置\n- KT 指 KTransformers'
  etag = '"v2"'
  const d3 = await inj.next('ses-1', 'chief')
  assert.equal(d3.kind, 'inject')
  if (d3.kind === 'inject') assert.ok(d3.text.includes('KTransformers'))

  // Compaction -> forget(sessionId) forces fresh re-injection without ETag
  inj.forget('ses-1')
  const d4 = await inj.next('ses-1', 'chief')
  assert.equal(d4.kind, 'inject')
  assert.equal(seenEtags[3], undefined)

  // Empty response skips silently
  body = ''
  etag = '"v3"'
  const d5 = await inj.next('ses-1', 'chief')
  assert.deepEqual(d5, { kind: 'skip', reason: 'empty' })
})

test('AnywhereBridge injects anywhere-memory for Chief, Project Bot, and Custom Subordinate Bot; skips workers; reloads after compaction', async () => {
  const memoryByBot: Record<string, { text: string; etag: string }> = {
    chief: { text: '== 长期记忆 ==\n- 总管全局记忆', etag: '"c1"' },
    'bot-proj': { text: '== 长期记忆 ==\n- 项目管家记忆', etag: '"p1"' },
    'bot-custom': { text: '== 长期记忆 ==\n- 专项Bot记忆', etag: '"s1"' },
  }
  const calls: string[] = []
  const hub: HubClient = {
    async fetchBoard() { return { kind: 'ok', text: '== Chief board ==', etag: '"b1"' } },
    async fetchVaultOverview() { return { kind: 'ok', text: '== Vault overview ==', etag: '"v1"' } },
    async fetchProjectBots() {
      return [{
        projectId: 'prj_1',
        name: 'Alpha',
        slug: 'alpha',
        deviceId: 'dev_1',
        rootPath: '/repo/alpha',
        docPath: 'projects/alpha',
        botAgentId: 'bot-proj',
      }]
    },
    async fetchProjectBoard() { return { kind: 'ok', text: '== Project board ==', etag: '"pb1"' } },
    async fetchBotMemory(botId, _sig, etag) {
      calls.push(`${botId}:${etag ?? ''}`)
      const rec = memoryByBot[botId]
      if (!rec) return { kind: 'unavailable', reason: 'unknown' }
      if (etag === rec.etag) return { kind: 'not-modified' }
      return { kind: 'ok', text: rec.text, etag: rec.etag }
    },
    async nextWake() { return {} },
    async ackWake() {},
    async dailyRun() { return {} },
    async userTimezone() { return 'Asia/Shanghai' },
    async openEvents() { throw new Error('unused') },
  }

  const host: BridgeHost = {
    makeMessage: (text, kind) => ({ kind, text }),
    async mountMcp() {},
    async agentOf() { return undefined },
  }

  const locator = new StaticChiefLocator(['ses-chief'], {
    botSessions: {
      'bot-proj': ['ses-proj'],
      'bot-custom': ['ses-custom'],
      'bot-worker': ['ses-worker'],
    },
    projectBotAgentIds: ['bot-proj'],
    workerBotAgentIds: ['bot-worker'],
  })

  const config = resolveConfig({
    hubUrl: 'http://127.0.0.1:9999',
    token: 'tok',
    mountMcp: false,
    wakeOnEvents: false,
    injectTime: false,
  })!
  const bridge = new AnywhereBridge({ config, host, locator, hub })
  const sig = new AbortController().signal
  const mkAgent = (id: string): AgentLike => ({ id, followup() {} })

  // 1. Chief gets memory on turn 1, skips on turn 2, reloads after compaction/end
  const c1 = (await bridge.onPreStep({ agent: mkAgent('ses-chief'), turn: 1, step: 1, signal: sig })) as Array<{ kind: string; text: string }>
  assert.ok(c1.some((m) => m.kind === MEMORY_SOURCE_KIND && m.text.includes('总管全局记忆')))

  const c2 = (await bridge.onPreStep({ agent: mkAgent('ses-chief'), turn: 2, step: 1, signal: sig })) as Array<{ kind: string; text: string }>
  assert.ok(!c2.some((m) => m.kind === MEMORY_SOURCE_KIND), 'unchanged memory skips on turn 2 (KV cache safe)')

  bridge.onSessionEvent('ses-chief', { type: 'compaction/end' })
  const c3 = (await bridge.onPreStep({ agent: mkAgent('ses-chief'), turn: 3, step: 1, signal: sig })) as Array<{ kind: string; text: string }>
  assert.ok(c3.some((m) => m.kind === MEMORY_SOURCE_KIND && m.text.includes('总管全局记忆')), 'compaction/end triggers automatic memory reload')

  // 2. Project Bot gets its own scoped memory on step 1
  const p1 = (await bridge.onPreStep({ agent: mkAgent('ses-proj'), turn: 1, step: 1, signal: sig })) as Array<{ kind: string; text: string }>
  assert.ok(p1.some((m) => m.kind === MEMORY_SOURCE_KIND && m.text.includes('项目管家记忆')))

  // 3. Custom Subordinate Bot gets its own scoped memory on step 1
  const s1 = (await bridge.onPreStep({ agent: mkAgent('ses-custom'), turn: 1, step: 1, signal: sig })) as Array<{ kind: string; text: string }>
  assert.ok(s1.some((m) => m.kind === MEMORY_SOURCE_KIND && m.text.includes('专项Bot记忆')))

  // 4. Built-in background worker receives NO bridge memory injection
  const w1 = (await bridge.onPreStep({ agent: mkAgent('ses-worker'), turn: 1, step: 1, signal: sig })) as Array<{ kind: string; text: string }>
  assert.equal(w1.length, 0)
  assert.ok(!calls.some((c) => c.startsWith('bot-worker:')))
})

test('projector hides anywhere-memory snapshot messages and platformContract carries proactive write & daily journal cap', () => {
  const emitted: unknown[] = []
  const proj = new DshProjector((ev: unknown) => emitted.push(ev))
  proj.event({
    type: 'user/message',
    seq: 1,
    data: {
      id: 'm1',
      source: { kind: 'anywhere-memory', form: 'snapshot' },
      content: [{ type: 'text', text: '== 长期记忆 ==\n- 隐藏快照' }],
    },
  })
  assert.equal(emitted.length, 0, 'anywhere-memory snapshot must stay hidden from user transcript')

  assert.equal(PLATFORM_PROMPT_VERSION, '2026-12-05.1')
  const chief = platformContract('/srv/vault', 'chief')
  assert.ok(chief.includes('anywhere-memory'))
  assert.ok(chief.includes('[until: YYYY-MM-DD]'))
  assert.ok(chief.includes('<!-- pin -->'))

  const reporter = platformContract('/srv/vault', 'reporter')
  assert.ok(reporter.includes('800–1,500 字'))
  assert.ok(reporter.includes('2,000 字'))
})
