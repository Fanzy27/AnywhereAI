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

test('Composer SSR renders explicit 3-mode delivery bar & unsupported-interrupt actions for Antigravity vs Claude/Codex', async () => {
  const mod = await loadInlineTsx<{
    renderBusyComposer: (opts: { agentLabel: string; canSteer: boolean; showBlocked?: boolean }) => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { StoreProvider } from './src/lib/store'
    import { Composer } from './src/features/chat/Composer'

    export function renderBusyComposer({ agentLabel, canSteer, showBlocked }: { agentLabel: string; canSteer: boolean; showBlocked?: boolean }) {
      const caps = {
        modes: canSteer ? ['interrupt', 'queue', 'ask'] as const : ['queue', 'ask'] as const,
        interrupt: canSteer,
        queue: true,
        ask: true,
        askModes: canSteer ? ['fork', 'snapshot', 'digest'] as const : ['digest'] as const,
        stopAndSend: !canSteer,
      }
      return renderToStaticMarkup(
        <StoreProvider>
          <Composer
            name={agentLabel}
            agentLabel={agentLabel}
            cli
            sessionId="ses_test_delivery"
            draft={{ text: 'remind now', attachments: [] }}
            onDraft={() => {}}
            prefs={{ model: 'm1', effort: 'medium', permission: 'full', plan: false }}
            onPrefs={() => {}}
            busy
            canSteer={canSteer}
            deliveryCaps={{
              ...caps,
              modes: [...caps.modes],
              askModes: [...caps.askModes],
            }}
            disabled={false}
            notes={[]}
            onSend={() => {}}
            onAsk={() => {}}
            interruptBlockedNotice={showBlocked ? { text: 'remind now', attachments: [] } : null}
            onStop={() => {}}
            onCommand={() => {}}
          />
        </StoreProvider>
      )
    }
  `)

  const agyHtml = mod.renderBusyComposer({ agentLabel: 'Antigravity', canSteer: false, showBlocked: true })
  assert.match(agyHtml, /data-delivery-bar="true"/)
  assert.match(agyHtml, /data-delivery-caps="queue,ask"/)
  assert.match(agyHtml, /data-delivery-mode="interrupt"[^>]*data-supported="false"/)
  assert.match(agyHtml, /data-delivery-mode="queue"[^>]*data-supported="true"/)
  assert.match(agyHtml, /data-delivery-mode="ask"[^>]*data-supported="true"/)
  assert.match(agyHtml, /data-interrupt-unsupported="true"/)
  assert.match(agyHtml, /data-action="stop-and-send"/)
  assert.match(agyHtml, /data-action="use-queue"/)
  assert.match(agyHtml, /data-action="use-ask"/)

  const claudeHtml = mod.renderBusyComposer({ agentLabel: 'Claude Code', canSteer: true })
  assert.match(claudeHtml, /data-delivery-bar="true"/)
  assert.match(claudeHtml, /data-delivery-caps="interrupt,queue,ask"/)
  assert.match(claudeHtml, /data-delivery-mode="interrupt"[^>]*data-supported="true"/)
  assert.match(claudeHtml, /data-active-mode="interrupt"/)
  assert.doesNotMatch(claudeHtml, /data-interrupt-unsupported="true"/)
})
