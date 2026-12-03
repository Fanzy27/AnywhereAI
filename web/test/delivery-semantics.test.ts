import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'delivery-semantics-test')

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    loader: { '.md': 'text', '.css': 'empty' },
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const loadInlineTsx = async <T = Record<string, unknown>>(contents: string): Promise<T> => {
  const g = globalThis as Record<string, unknown>
  if (!g.localStorage) {
    const map = new Map<string, string>()
    g.localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, String(v)) },
      removeItem: (k: string) => { map.delete(k) },
      clear: () => { map.clear() },
      get length() { return map.size },
      key: (i: number) => [...map.keys()][i] ?? null,
    }
  }
  if (!g.matchMedia) g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  if (!g.navigator) g.navigator = { language: 'zh-CN', languages: ['zh-CN'] }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage, matchMedia: g.matchMedia, navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/' },
      addEventListener: () => {}, removeEventListener: () => {},
      setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
    }
  }
  if (!g.document) g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-delivery.tsx' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*'],
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"', loader: 'js' }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'live', 'projects', 'settings', 'todoLaunch']
              const block = (lang: 'zh' | 'en', varName: string) =>
                namespaces.map((ns) => `import ${lang}_${ns} from '../i18n/${lang}/${ns}.ts'`).join('\n')
                + `\nconst ${varName}: Record<string, Record<string, string>> = {\n`
                + namespaces.map((ns) => `  '../i18n/${lang}/${ns}.ts': ${lang}_${ns},`).join('\n')
                + '\n}'
              src = block('zh', 'zhFiles') + '\n' + block('en', 'enFiles') + '\n' + src
              src = src.replace(/const zhFiles = import\.meta\.glob[^\n]+/, '// inlined')
              src = src.replace(/const enFiles = import\.meta\.glob[^\n]+/, '// inlined')
              return { contents: src, loader: 'tsx' }
            })
            b.onLoad({ filter: /web[\\/]src[\\/].*\.(ts|tsx)$/ }, (args) => {
              const src = readFileSync(args.path, 'utf8')
              if (!src.includes('useSyncExternalStore')) return undefined
              const patched = src.replace(
                /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
                "import {$1useSyncExternalStore as __acOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __acOrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return await import(pathToFileURL(outfile).href) as T
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('mapAgent maps server delivery capabilities and derives fallback for Antigravity (steer=false) vs Claude/Codex (steer=true)', async () => {
  const mappers = await loadTs<{
    mapAgent: (a: Record<string, unknown>) => {
      id: string
      steer?: boolean
      askModes?: string[]
      delivery?: { modes: string[]; interrupt: boolean; queue: boolean; ask: boolean; askModes: string[]; stopAndSend: boolean }
    }
  }>('../src/lib/api/mappers.ts')

  const agy = mappers.mapAgent({
    id: 'antigravity',
    name: 'Antigravity',
    deviceId: 'dev_mac',
    deviceName: 'MacBook',
    deviceOnline: true,
    kind: 'cli',
    state: 'ready',
    engine: { runtime: 'antigravity', model: 'gemini-3-pro' },
    capabilities: { steer: false, fork: 'none', ask: [], queue: { supported: true, durable: false } },
  })
  assert.equal(agy.steer, false)
  assert.deepEqual(agy.delivery?.modes, ['queue', 'ask'])
  assert.equal(agy.delivery?.interrupt, false)
  assert.equal(agy.delivery?.stopAndSend, true)
  assert.deepEqual(agy.askModes, ['digest'])

  const codex = mappers.mapAgent({
    id: 'codex',
    name: 'Codex',
    deviceId: 'dev_mac',
    deviceName: 'MacBook',
    deviceOnline: true,
    kind: 'cli',
    state: 'ready',
    engine: { runtime: 'codex', model: 'gpt-5-codex' },
    capabilities: { steer: true, fork: 'native', ask: ['fork', 'snapshot'], queue: { supported: true, durable: false } },
  })
  assert.equal(codex.steer, true)
  assert.deepEqual(codex.delivery?.modes, ['interrupt', 'queue', 'ask'])
  assert.equal(codex.delivery?.interrupt, true)
  assert.equal(codex.delivery?.stopAndSend, false)
  assert.deepEqual(codex.askModes, ['fork', 'snapshot', 'digest'])
})

test('errText maps E_INTERRUPT_UNSUPPORTED cleanly in zh and en', async () => {
  const errors = await loadTs<{ errText: (t: (k: string) => string, code: string) => string }>('../src/features/live/errors.ts')
  const zhLive = await loadTs<{ default: Record<string, string> }>('../src/i18n/zh/live.ts')
  const enLive = await loadTs<{ default: Record<string, string> }>('../src/i18n/en/live.ts')

  const zhMsg = errors.errText((k) => zhLive.default[k] ?? k, 'E_INTERRUPT_UNSUPPORTED')
  const enMsg = errors.errText((k) => enLive.default[k] ?? k, 'E_INTERRUPT_UNSUPPORTED')
  assert.match(zhMsg, /不支持运行中打断/)
  assert.match(enMsg, /does not support mid-turn interrupt/i)
})

test('errText maps fork runtime error reasons cleanly in zh and en without misreporting unsupported', async () => {
  const errors = await loadTs<{ errText: (t: (k: string) => string, code: string, details?: unknown, message?: string) => string }>('../src/features/live/errors.ts')
  const zhLive = await loadTs<{ default: Record<string, string> }>('../src/i18n/zh/live.ts')
  const enLive = await loadTs<{ default: Record<string, string> }>('../src/i18n/en/live.ts')
  const tz = (k: string) => zhLive.default[k] ?? k
  const te = (k: string) => enLive.default[k] ?? k

  assert.match(errors.errText(tz, 'E_CONFLICT', { reason: 'fork_busy' }), /正在执行当前回合/)
  assert.match(errors.errText(te, 'E_CONFLICT', { reason: 'fork_busy' }), /still finishing the current turn/i)
  assert.match(errors.errText(tz, 'E_NO_ENGINE_REF', { reason: 'fork_not_persisted' }), /还没有可分叉的对话记录/)
  assert.match(errors.errText(te, 'E_NO_ENGINE_REF', { reason: 'fork_no_engine_ref' }), /No persisted conversation to fork/i)
  assert.match(errors.errText(tz, 'E_CONFLICT', { reason: 'fork_transcript_empty' }), /暂无法分叉/)
  assert.match(errors.errText(te, 'E_CONFLICT', { reason: 'fork_transcript_empty' }), /cannot be forked yet/i)
})

test('Composer SSR keeps busy composer clean without the legacy delivery-mode bar and defaults busy submit to queue', async () => {
  const mod = await loadInlineTsx<{
    renderBusyComposer: (opts: { agentLabel: string; canSteer: boolean; text?: string }) => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { StoreProvider } from './src/lib/store'
    import { Composer } from './src/features/chat/Composer'

    export function renderBusyComposer({ agentLabel, canSteer, text = 'remind now' }: { agentLabel: string; canSteer: boolean; text?: string }) {
      return renderToStaticMarkup(
        <StoreProvider>
          <Composer
            name={agentLabel}
            agentLabel={agentLabel}
            cli
            sessionId="ses_test_delivery"
            draft={{ text, attachments: [] }}
            onDraft={() => {}}
            prefs={{ model: 'm1', effort: 'medium', permission: 'full', plan: false }}
            onPrefs={() => {}}
            busy
            canSteer={canSteer}
            disabled={false}
            notes={[]}
            onSend={() => {}}
            onStop={() => {}}
            onCommand={() => {}}
          />
        </StoreProvider>
      )
    }
  `)

  for (const html of [
    mod.renderBusyComposer({ agentLabel: 'Antigravity', canSteer: false }),
    mod.renderBusyComposer({ agentLabel: 'Claude Code', canSteer: true }),
  ]) {
    assert.doesNotMatch(html, /data-delivery-bar="true"/)
    assert.doesNotMatch(html, /cx-delivery-bar/)
    assert.doesNotMatch(html, /data-interrupt-unsupported="true"/)
    assert.match(html, /aria-label="(?:Add to queue|加入队列)"/)
  }

  const emptyBusyHtml = mod.renderBusyComposer({ agentLabel: 'Claude Code', canSteer: true, text: '' })
  assert.doesNotMatch(emptyBusyHtml, /data-delivery-bar="true"/)
  assert.match(emptyBusyHtml, /is-stop/)
})

test('QueueDock SSR renders Cursor-style Queued Messages card with header, count, subtitle, collapse toggle, and interrupt/edit/remove actions', async () => {
  const mod = await loadInlineTsx<{ renderQueueDock: (supportsDirectSteer: boolean) => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { StoreProvider } from './src/lib/store'
    import { QueueDock } from './src/features/chat/docks'

    export function renderQueueDock(supportsDirectSteer: boolean) {
      return renderToStaticMarkup(
        <StoreProvider>
          <QueueDock
            items={[{ id: 'q_1', text: '你好' }, { id: 'q_2', text: '顺便跑一下测试' }]}
            canSteer
            supportsDirectSteer={supportsDirectSteer}
            onEdit={() => {}}
            onRemove={() => {}}
            onSteer={() => {}}
          />
        </StoreProvider>
      )
    }
  `)

  const html = mod.renderQueueDock(false)
  assert.match(html, /data-queue-card="true"/)
  assert.match(html, /class="cx-queue-title"/)
  assert.match(html, /class="cx-queue-count"[^>]*>2<\/span>/)
  assert.match(html, /class="cx-queue-sub/)
  assert.match(html, /aria-expanded="true"/)
  assert.match(html, /你好/)
  assert.match(html, /data-queue-action="interrupt"/, 'explicit interrupt button must be available for steer=false queued items via stop-and-send')
  assert.match(html, /data-queue-action="edit"/)
  assert.match(html, /data-queue-action="remove"/)
})

test('mapAgent exposes askLive accurately across live (Claude/Codex/DSH) vs digest-only (Antigravity/Cursor) executors', async () => {
  const mappers = await loadTs<{
    mapAgent: (a: Record<string, unknown>) => {
      delivery?: { askLive?: boolean; askModes: string[]; interrupt: boolean }
    }
  }>('../src/lib/api/mappers.ts')

  const agy = mappers.mapAgent({
    id: 'antigravity', name: 'Antigravity', deviceId: 'dev_1', kind: 'cli', state: 'ready',
    engine: { runtime: 'antigravity' },
    capabilities: { steer: false, fork: 'none', ask: [], queue: { supported: true, durable: false } },
  })
  assert.equal(agy.delivery?.askLive, false)

  const cursor = mappers.mapAgent({
    id: 'cursor', name: 'Cursor', deviceId: 'dev_1', kind: 'cli', state: 'ready',
    engine: { runtime: 'cursor' },
    capabilities: { steer: false, fork: 'none', ask: [], queue: { supported: true, durable: false } },
  })
  assert.equal(cursor.delivery?.askLive, false)

  const claude = mappers.mapAgent({
    id: 'claude', name: 'Claude Code', deviceId: 'dev_1', kind: 'cli', state: 'ready',
    engine: { runtime: 'claude' },
    capabilities: { steer: true, fork: 'native', ask: ['snapshot'], queue: { supported: true, durable: false } },
  })
  assert.equal(claude.delivery?.askLive, true)

  const dsh = mappers.mapAgent({
    id: 'dsh', name: 'DSH', deviceId: 'dev_1', kind: 'device-bot', state: 'ready',
    engine: { runtime: 'dsh' },
    capabilities: { steer: false, fork: 'native', ask: ['snapshot', 'digest'], queue: { supported: true, durable: false } },
  })
  assert.equal(dsh.delivery?.askLive, true)
})

test('agent_ask receipt renders unmistakable degradation warning for Antigravity/Cursor digest-only responses and clean live badge for Claude/Codex', async () => {
  const mod = await loadInlineTsx<{
    renderAskReceipt: (node: Record<string, unknown>, lang?: 'zh' | 'en') => { parsed: unknown; html: string }
    settingsStrings: { zh: Record<string, string>; en: Record<string, string> }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { parseProjectToolReceipt } from './src/features/orca-chat/projectReceiptParser'
    import { ProjectReceiptRow, ProjectTranscriptContext } from './src/features/orca-chat/projectReceipts'
    import zhSettings from './src/i18n/zh/settings'
    import enSettings from './src/i18n/en/settings'

    export const settingsStrings = { zh: zhSettings, en: enSettings }

    export function renderAskReceipt(node: any, lang: 'zh' | 'en' = 'zh') {
      const parsed = parseProjectToolReceipt(node, { isProjectBotSession: false, isAnywhereSession: true })
      const env = {
        projects: [],
        sessions: [
          { id: 'ses_agy', title: '反重力调研', agentId: 'dev1:antigravity', state: 'running', lastAt: '2026-12-02T00:00:00Z' },
          { id: 'ses_cl', title: 'Claude 重构', agentId: 'dev1:claude', state: 'running', lastAt: '2026-12-02T00:00:00Z' },
        ],
        agents: [
          { id: 'dev1:antigravity', name: 'Antigravity', deviceId: 'dev1', deviceName: 'MacBook', kind: 'cli', state: 'idle' },
          { id: 'dev1:claude', name: 'Claude Code', deviceId: 'dev1', deviceName: 'MacBook', kind: 'cli', state: 'idle' },
        ],
        devices: [{ id: 'dev1', name: 'MacBook', state: 'online' }],
        isAnywhereSession: true,
      }
      const html = parsed
        ? renderToStaticMarkup(
            <I18nProvider lang={lang}>
              <ProjectTranscriptContext.Provider value={env as any}>
                <ProjectReceiptRow n={node} parsed={parsed} />
              </ProjectTranscriptContext.Provider>
            </I18nProvider>,
          )
        : ''
      return { parsed, html }
    }
  `)

  const degradedAgy = mod.renderAskReceipt({
    id: 't_ask_agy',
    k: 'tool',
    name: 'mcp__anywhere__agent_ask',
    status: 'done',
    input: JSON.stringify({ session: 'ses_agy', question: '进度如何？' }),
    output: JSON.stringify({
      ok: true,
      session_id: 'ses_agy',
      agent_id: 'antigravity',
      mode_used: 'digest',
      requested_mode: 'auto',
      available_modes: ['digest'],
      model_asked: false,
      degraded: true,
      degradation_reason: 'agent_unsupported',
      degradation_notice: '该执行器不支持真旁路问答（仅支持只读摘要），未向任何模型提问，以下仅展示历史已完成轮次摘要（不含进行中工作）。',
      answer: null,
    }),
  }, 'zh')

  assert.ok(degradedAgy.parsed, 'agent_ask must parse into a dedicated uncollapsed receipt')
  assert.match(degradedAgy.html, /data-receipt-kind="agent_ask"/)
  assert.match(degradedAgy.html, /data-model-asked="false"/)
  assert.match(degradedAgy.html, /data-degraded="true"/)
  assert.match(degradedAgy.html, /旁路提问已降级（仅查摘要，未问模型）/)
  assert.match(degradedAgy.html, /该执行器不支持真旁路问答/)
  assert.match(degradedAgy.html, /data-testid="agent-ask-degradation-notice"/)

  const liveClaude = mod.renderAskReceipt({
    id: 't_ask_cl',
    k: 'tool',
    name: 'mcp__anywhere__agent_ask',
    status: 'done',
    input: JSON.stringify({ session: 'ses_cl', question: '你在改哪个文件？' }),
    output: JSON.stringify({
      ok: true,
      session_id: 'ses_cl',
      agent_id: 'claude',
      mode_used: 'snapshot',
      requested_mode: 'auto',
      available_modes: ['snapshot', 'digest'],
      model_asked: true,
      degraded: false,
      degradation_reason: null,
      degradation_notice: null,
      answer: '我正在改 claude.ts',
    }),
  }, 'zh')

  assert.match(liveClaude.html, /data-model-asked="true"/)
  assert.match(liveClaude.html, /data-degraded="false"/)
  assert.match(liveClaude.html, /原生快照已作答/)
  assert.doesNotMatch(liveClaude.html, /未问模型/)

  // Settings copy discloses live side-ask cloud call billing & digest-only limitation in both zh and en
  assert.match(mod.settingsStrings.zh['settings.agents.delivery.fullLive']!, /会多产生一次模型调用/)
  assert.match(mod.settingsStrings.zh['settings.agents.delivery.noInterruptDigestOnly']!, /不支持.*真旁路问答/)
  assert.match(mod.settingsStrings.zh['settings.agents.delivery.costNote']!, /云端模型调用/)
  assert.match(mod.settingsStrings.en['settings.agents.delivery.fullLive']!, /extra model call/i)
  assert.match(mod.settingsStrings.en['settings.agents.delivery.noInterruptDigestOnly']!, /live side-ask/i)
  assert.match(mod.settingsStrings.en['settings.agents.delivery.costNote']!, /additional cloud LLM call/i)
})
