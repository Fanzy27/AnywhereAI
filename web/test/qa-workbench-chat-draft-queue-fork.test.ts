/**
 * Adversarial regression tests for Area 1:
 * Draft Session, QueueDock, Steer, atomic draft restoration, and True Fork UI.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'qa-workbench-chat-test')

async function loadBundledTs<T = Record<string, unknown>>(rel: string): Promise<T> {
  const out = await build({
    entryPoints: [resolve(here, rel)],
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

async function loadInlineTsx<T = Record<string, unknown>>(contents: string): Promise<T> {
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
  if (!g.navigator) g.navigator = { language: 'en-US', languages: ['en-US'] }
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
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-qa-chat.tsx' },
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
                "import {$1useSyncExternalStore as __qaOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __qaOrigUseSync(sub, snap, srv ?? snap))",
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

test('restoreDraftInRecord atomically restores failed/rejected send text & attachments only when latest draft is empty', async () => {
  const runs = await loadBundledTs<typeof import('../src/features/chat/useChatRuns.ts') & {
    restoreDraftInRecord?: (
      drafts: Record<string, { text: string; attachments: unknown[] }>,
      sid: string,
      fallback: { text: string; attachments: unknown[] },
    ) => Record<string, { text: string; attachments: unknown[] }>
  }>('../src/features/chat/useChatRuns.ts')

  assert.equal(typeof runs.restoreDraftInRecord, 'function', 'restoreDraftInRecord must be exported from useChatRuns.ts')

  const att = { id: 'att_1', name: 'spec.png', kind: 'image', mediaType: 'image/png', size: 1024, ref: 'ref_1' }
  // 1. Empty draft (post-clear) restores both text and attachments
  const restored = runs.restoreDraftInRecord!({ ses_1: { text: '', attachments: [] } }, 'ses_1', {
    text: 'retry me',
    attachments: [att],
  })
  assert.deepEqual(restored.ses_1, { text: 'retry me', attachments: [att] })

  // 2. Missing session key also restores cleanly (pure-attachment send supported)
  const pureAtt = runs.restoreDraftInRecord!({}, 'ses_2', { text: '', attachments: [att] })
  assert.deepEqual(pureAtt.ses_2, { text: '', attachments: [att] })

  // 3. Non-empty newer user draft is NEVER clobbered
  const existing = { ses_1: { text: 'new typing', attachments: [] } }
  const kept = runs.restoreDraftInRecord!(existing, 'ses_1', { text: 'old failed', attachments: [att] })
  assert.strictEqual(kept, existing)

  // 4. Non-empty newer attachment draft is NEVER clobbered
  const existingAtt = { ses_1: { text: '', attachments: [{ id: 'att_new' }] } }
  const keptAtt = runs.restoreDraftInRecord!(existingAtt, 'ses_1', { text: 'old failed', attachments: [] })
  assert.strictEqual(keptAtt, existingAtt)

  // 5. Empty fallback is a no-op
  const emptyBase = { ses_1: { text: '', attachments: [] } }
  assert.strictEqual(runs.restoreDraftInRecord!(emptyBase, 'ses_1', { text: '   ', attachments: [] }), emptyBase)
})

test('AssistantMsg hides fork button on in-progress/monitoring turns while keeping fork enabled on completed turns', async () => {
  const mod = await loadInlineTsx<{
    canForkAssistantMessage?: (opts: { chiefSession: boolean; hasHandler: boolean; turnMeta?: { endedAt?: number } }) => boolean
    renderPair: () => { completedHtml: string; activeHtml: string; chiefHtml: string }
  }>(`
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { StoreProvider } from './src/lib/store'
    import * as RowMod from './src/features/orca-chat/OrcaMessageRow'
    import type { AssistantNode } from './src/lib/agentEvents'

    export const canForkAssistantMessage = (RowMod as Record<string, unknown>).canForkAssistantMessage

    const msg1: AssistantNode = { k: 'assistant', id: 'm1', text: 'Turn 1 complete', at: 1000, streaming: false, turn: 1 }
    const msg2: AssistantNode = { k: 'assistant', id: 'm2', text: 'Turn 2 intermediate update', at: 2000, streaming: false, turn: 2 }
    const noop = () => {}

    export function renderPair() {
      const completedHtml = renderToStaticMarkup(
        <I18nProvider lang="en">
          <StoreProvider>
            <RowMod.AssistantMsg
              n={msg1}
              chiefSession={false}
              canResult={false}
              onResult={noop}
              onForkMessage={noop}
              go={noop as never}
              tail={true}
              turnMeta={{ startedAt: 900, endedAt: 1500, status: 'completed' }}
            />
          </StoreProvider>
        </I18nProvider>
      )
      const activeHtml = renderToStaticMarkup(
        <I18nProvider lang="en">
          <StoreProvider>
            <RowMod.AssistantMsg
              n={msg2}
              chiefSession={false}
              canResult={false}
              onResult={noop}
              onForkMessage={noop}
              go={noop as never}
              tail={true}
              turnMeta={{ startedAt: 1900, status: 'running' }}
            />
          </StoreProvider>
        </I18nProvider>
      )
      const chiefHtml = renderToStaticMarkup(
        <I18nProvider lang="en">
          <StoreProvider>
            <RowMod.AssistantMsg
              n={msg1}
              chiefSession={true}
              canResult={false}
              onResult={noop}
              onForkMessage={noop}
              go={noop as never}
              tail={true}
              turnMeta={{ startedAt: 900, endedAt: 1500, status: 'completed' }}
            />
          </StoreProvider>
        </I18nProvider>
      )
      return { completedHtml, activeHtml, chiefHtml }
    }
  `)

  assert.equal(typeof mod.canForkAssistantMessage, 'function', 'canForkAssistantMessage helper must be exported')
  assert.equal(mod.canForkAssistantMessage!({ chiefSession: false, hasHandler: true, turnMeta: { endedAt: 1500 } }), true)
  assert.equal(mod.canForkAssistantMessage!({ chiefSession: false, hasHandler: true, turnMeta: {} }), false)
  assert.equal(mod.canForkAssistantMessage!({ chiefSession: false, hasHandler: true, turnMeta: undefined }), true)
  assert.equal(mod.canForkAssistantMessage!({ chiefSession: true, hasHandler: true, turnMeta: { endedAt: 1500 } }), false)

  const { completedHtml, activeHtml, chiefHtml } = mod.renderPair()
  assert.match(completedHtml, /aa-icon-fork/, 'completed turn keeps Fork action even if a later turn is running')
  assert.doesNotMatch(activeHtml, /aa-icon-fork/, 'unclosed/active turn must not expose mid-turn Fork action')
  assert.doesNotMatch(chiefHtml, /aa-icon-fork/, 'chief session hides Fork action')
})

test('Chat page handles draft first-message rejection, project-scoped draftRetry, busy queue restore, and fork guards', () => {
  const chatSrc = readFileSync(new URL('../src/pages/chat/index.tsx', import.meta.url), 'utf8')
  const docksSrc = readFileSync(new URL('../src/features/chat/docks.tsx', import.meta.url), 'utf8')

  // 1. startFromDraft handles `{ landed: 'rejected' }` on first message delivery
  assert.match(chatSrc, /startFromDraft[\s\S]*?landed === 'rejected'/, 'startFromDraft must check res.landed === "rejected"')

  // 2. draftRetry stores and matches projectId so retries never leak across projects
  assert.match(chatSrc, /draftRetry\?\.agentId === draftAgent\.id && \(draftRetry\.projectId \?\? undefined\) === \(draftLockedProject\?\.id \?\? undefined\)/, 'retryForDraft must match both agentId and projectId')

  // 3. Conversation.send restores draft even when effectiveWhen === "after_turn" fails/rejects
  assert.doesNotMatch(chatSrc, /const restoreDraftOnFail = \(\) => \{\s*if \(effectiveWhen === 'after_turn'\) return/, 'busy queue send failure must NOT skip draft restoration')
  assert.match(chatSrc, /runs\.restoreDraftIfEmpty\(/, 'Conversation.send / startFromDraft must use atomic restoreDraftIfEmpty')

  // 4. forkSession has in-flight lock and guards integer upToAt + upToSeq + refresh failure resilience
  assert.match(chatSrc, /forkingRef/, 'forkSession must guard against double-click duplicate forks')
  assert.match(chatSrc, /Math\.trunc\(upToAt\)/, 'forkSession must truncate upToAt to an integer')
  assert.match(chatSrc, /safeUpToSeq/, 'forkSession must forward exact upToSeq for middle-node fork')

  // 5. QueueDock guards IME keyCode === 229 and prevents double-commit / cancel-then-blur commit
  assert.match(docksSrc, /e\.keyCode === 229/, 'QueueDock must guard WebKit/Safari IME keyCode === 229')
  assert.match(docksSrc, /onMouseDown=\{\(e\) => e\.preventDefault\(\)\}/, 'QueueDock remove/interrupt actions prevent blur-commit race while editing')
})

test('TranscriptFolder tracks turn endedSeq and AssistantMsg fork button sends the selected historical turn boundary (not latest)', async () => {
  const mod = await loadInlineTsx<{
    fold: () => {
      turn1At: number
      turn1EndedAt: number | undefined
      turn1EndedSeq: number | undefined
      turn2EndedAt: number | undefined
      turn2EndedSeq: number | undefined
    }
  }>(`
    import { foldEvents } from './src/lib/agentEvents'

    export function fold() {
      const tr = foldEvents([
        { t: 'user', id: 'u1', text: 'first', at: 1000, seq: 1 },
        { t: 'turn.start', turn: 1, at: 1000, seq: 2 },
        { t: 'text.delta', id: 'm1', text: 'reply 1', at: 1000, seq: 3 },
        { t: 'turn.end', turn: 1, reason: 'done', at: 1000, seq: 4 },
        { t: 'user', id: 'u2', text: 'second', at: 1000, seq: 5 },
        { t: 'turn.start', turn: 2, at: 1000, seq: 6 },
        { t: 'text.delta', id: 'm2', text: 'reply 2', at: 2000, seq: 7 },
        { t: 'turn.end', turn: 2, reason: 'done', at: 2000, seq: 8 },
      ])
      const a1 = tr.nodes.find((n) => n.k === 'assistant' && n.text === 'reply 1')
      return {
        turn1At: a1 && a1.k === 'assistant' ? a1.at : -1,
        turn1EndedAt: tr.turns[1]?.endedAt,
        turn1EndedSeq: tr.turns[1]?.endedSeq,
        turn2EndedAt: tr.turns[2]?.endedAt,
        turn2EndedSeq: tr.turns[2]?.endedSeq,
      }
    }
  `)
  const res = mod.fold()
  const rowSrc = readFileSync(new URL('../src/features/orca-chat/OrcaMessageRow.tsx', import.meta.url), 'utf8')
  assert.equal(res.turn1At, 1000)
  assert.equal(res.turn1EndedAt, 1000)
  assert.equal(res.turn1EndedSeq, 4, 'Turn 1 must carry its exact durable turn_ended seq (4), distinct from Turn 2 (8)')
  assert.equal(res.turn2EndedAt, 2000)
  assert.equal(res.turn2EndedSeq, 8)
  assert.equal(
    rowSrc.includes('onForkMessage!(turnMeta?.endedAt ?? n.at, turnMeta?.endedSeq ?? n.seq)'),
    true,
    'AssistantMsg fork button must pass selected turn endedAt and endedSeq',
  )
})
