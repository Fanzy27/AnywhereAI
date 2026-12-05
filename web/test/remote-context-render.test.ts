/**
 * Frontend context-usage rendering tests for remote-box / SSH-relay and imported sessions:
 *  - Verifies protocol `usage` events from Claude SSH & imported Codex rollouts fold into TranscriptFolder.usage.
 *  - Verifies Composer + ModelPopover render the Context usage indicator even when:
 *    1) live session has only estimated usage (`real: false`, e.g. pre-fix imported remote-box sessions),
 *    2) live agent has empty catalog and empty modelName (e.g. remote-box Antigravity before sign-in),
 *    3) live Claude SSH / Codex session emits real usage (`1.0M` / `258K` context windows).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'remote-box-context-render-test')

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
  if (!g.matchMedia) g.matchMedia = (q: string) => ({ matches: typeof q === 'string' && q.includes('min-width'), addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  if (!g.navigator) g.navigator = { language: 'zh-CN', languages: ['zh-CN'] }
  if (!g.window) {
    g.window = {
      innerWidth: 1440,
      innerHeight: 900,
      localStorage: g.localStorage, matchMedia: g.matchMedia, navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/' },
      addEventListener: () => {}, removeEventListener: () => {},
      setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
    }
  }
  if (!g.document) g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'inline-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webRoot, loader: 'tsx' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*'],
      logLevel: 'silent',
      jsx: 'automatic',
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
              const namespaces = ['chat', 'common', 'live', 'projects', 'todoLaunch', 'settings']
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
    return await import(pathToFileURL(outFile).href) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('protocol usage events fold into TranscriptFolder.usage and Composer/ModelPopover render context for all remote-box states', async () => {
  const mod = await loadInlineTsx<{
    run(): {
      codexUsage: { used: number; window?: number } | undefined
      claudeUsage: { used: number; window?: number } | undefined
      emptyModelHtml: string
      estimatedComposerHtml: string
      realComposerHtml: string
    }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { createAgentEventProjector } from '../packages/protocol/src/web-bridge.ts'
    import { foldEvents } from './src/lib/agentEvents.ts'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'
    import { ModelPopover } from './src/features/chat/ModelPopover.tsx'
    import { Composer } from './src/features/chat/Composer.tsx'

    function foldSessionEvents(raw: any[]) {
      const proj = createAgentEventProjector()
      const all: any[] = []
      for (const e of raw) {
        const mapped = proj.push(e) as any[]
        if (mapped.length) all.push(...mapped)
      }
      return foldEvents(all)
    }

    export function run() {
      // 1) Codex imported rollout event -> TranscriptFolder.usage
      const codexTr = foldSessionEvents([
        { seq: 1, sessionId: 'dev:codex:c1', receivedAt: 1000, kind: 'user_message', input: 'hello', evidence: 'observed', agentPath: [] },
        { seq: 2, sessionId: 'dev:codex:c1', receivedAt: 2000, kind: 'usage', usage: { tokens: { input: 118500, output: 1500 }, context: { tokens: 120000, contextWindow: 258400, percent: 46.4 } }, agentPath: [] },
      ])

      // 2) Claude SSH stream-json events -> TranscriptFolder.usage
      const claudeTr = foldSessionEvents([
        { seq: 1, sessionId: 'ses_cc_remote', receivedAt: 1000, kind: 'user_message', input: 'check', evidence: 'acknowledged', agentPath: [] },
        { seq: 2, sessionId: 'ses_cc_remote', receivedAt: 2000, kind: 'usage', usage: { context: { tokens: 61500, contextWindow: 1000000, percent: 6.2 } }, agentPath: [] },
      ])

      // 3) ModelPopover with empty modelName & empty models (remote-box antigravity without sign-in) MUST NOT return null
      const emptyModelHtml = renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <ModelPopover
              modelId=""
              modelName=""
              models={[]}
              efforts={[]}
              usage={{ used: 12400, window: 200000, estimated: true }}
            />
          </I18nProvider>
        </StoreProvider>
      )

      // 4) Composer in live mode (runtime set) with estimated usage (real: false) and empty model MUST still render ModelPopover with context summary
      const baseProps = {
        name: 'Antigravity',
        cli: true,
        draft: { text: '', attachments: [] },
        onDraft: () => {},
        prefs: { model: '', effort: 'medium' as const, permission: 'write' as const, plan: false },
        onPrefs: () => {},
        busy: false,
        canSteer: false,
        disabled: false,
        notes: [],
        onSend: () => {},
        onStop: () => {},
        onCommand: () => {},
      }
      const estimatedComposerHtml = renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <Composer
              {...baseProps}
              runtime={{ model: '', permission: '可写', hint: '当前会话模型' }}
              catalog={{ agentId: 'antigravity', models: [], canSwitch: false, source: 'static' }}
              usage={{ used: 12400, window: 200000, real: false }}
            />
          </I18nProvider>
        </StoreProvider>
      )

      // 5) Composer in live mode with Claude SSH real 1M usage
      const realComposerHtml = renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <Composer
              {...baseProps}
              name="Claude Code"
              runtime={{ model: 'claude-opus-4-6[1m]', permission: '可写', hint: '当前会话模型' }}
              catalog={{ agentId: 'claude', models: [{ id: 'claude-opus-4-6[1m]', name: 'Opus 4.6 (1M)' }], model: 'claude-opus-4-6[1m]', canSwitch: true, source: 'runtime' }}
              usage={{ used: 61500, window: 1000000, real: true }}
            />
          </I18nProvider>
        </StoreProvider>
      )

      return {
        codexUsage: codexTr.usage,
        claudeUsage: claudeTr.usage,
        emptyModelHtml,
        estimatedComposerHtml,
        realComposerHtml,
      }
    }
  `)

  const res = mod.run()
  assert.deepEqual(res.codexUsage, { used: 120_000, window: 258_400 })
  assert.deepEqual(res.claudeUsage, { used: 61_500, window: 1_000_000 })

  // Remote-box Antigravity with empty model & empty models still renders interactive trigger pill with context usage
  assert.ok(res.emptyModelHtml.includes('cx-mp-trigger'), 'ModelPopover must not return null when hasUsage is true')
  assert.ok(res.emptyModelHtml.includes('~12.4K / 200K'), `expected estimated context summary, got: ${res.emptyModelHtml}`)
  assert.ok(!res.emptyModelHtml.includes('disabled=""'), 'trigger button must stay interactive so user can inspect Context submenu')

  // Live Composer with estimated usage (real: false) no longer drops desktopUsage
  assert.ok(res.estimatedComposerHtml.includes('cx-mp-trigger'), 'Composer must render ModelPopover on remote-box imported session')
  assert.ok(res.estimatedComposerHtml.includes('~12.4K / 200K'), `expected ~12.4K / 200K in Composer trigger, got: ${res.estimatedComposerHtml}`)

  // Live Composer with Claude SSH real usage renders interactive ModelPopover trigger
  assert.ok(res.realComposerHtml.includes('cx-mp-trigger'))
  assert.ok(res.realComposerHtml.includes('Opus 4.6 (1M)'))
  assert.ok(!res.realComposerHtml.includes('is-static'), 'trigger must be interactive when real usage is present')
})
