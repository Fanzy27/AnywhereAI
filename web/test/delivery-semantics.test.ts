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
