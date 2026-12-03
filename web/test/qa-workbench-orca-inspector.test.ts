/**
 * Adversarial regression tests for Areas 3 & 4:
 * - Orca Chat: ProcessGroup React key hygiene, read-tool outputTruncated banner, real tool params, subagent completion isolation
 * - Right Inspector Workbench: FilesTab nested filter hierarchy / exact A-M badge / concurrency guards,
 *   ChangesTab binary & large diff protection, SubagentsTab switcher isolation, TerminalTab exit/poll/visible sync,
 *   BrowserTab & browserTabs URL sanitization & unmount cleanup, MermaidViewer svgUrl reset.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'qa-workbench-orca-insp-test')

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
      requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    }
  }
  if (!g.document) g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-qa-orca-insp.tsx' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*', '@xterm/xterm', '@xterm/addon-fit', 'mermaid'],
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
              const namespaces = ['browser', 'chat', 'common', 'live', 'projects', 'settings', 'todoLaunch', 'workbench']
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
            b.onResolve({ filter: /^pdfjs-dist$/ }, (args) => ({ path: args.path, namespace: 'stub-pdfjs' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-pdfjs' }, () => ({ contents: 'export const GlobalWorkerOptions = {}; export const getDocument = () => ({ promise: Promise.reject(new Error("stub")) });', loader: 'js' }))
            b.onResolve({ filter: /RichFilePreview$/ }, (args) => ({ path: args.path, namespace: 'stub-rich' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-rich' }, () => ({ contents: 'export function RichFilePreview() { return null }', loader: 'js' }))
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

test('OrcaToolRun: ProcessGroup emits zero React key warnings, renders real tool params, and shows outputTruncated banner on read tools', async () => {
  const mod = await loadInlineTsx<{
    renderProcessAndRead: () => { processHtml: string; readHtml: string; bashHtml: string; warnings: string[] }
  }>(`
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { StoreProvider } from './src/lib/store'
    import { ProcessGroup, ToolDetails } from './src/features/orca-chat/OrcaToolRun'
    import type { ThoughtNode, ToolNode } from './src/lib/agentEvents'

    export function renderProcessAndRead() {
      const warnings: string[] = []
      const origErr = console.error
      console.error = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
      try {
        const thought: ThoughtNode = { k: 'thought', id: 'th_1', text: 'Inspecting workspace', at: 100, streaming: false, turn: 1 }
        const readTool: ToolNode = {
          k: 'tool',
          id: 't_read',
          name: 'Read',
          kind: 'read',
          status: 'done',
          title: 'src/index.ts',
          input: { file_path: 'src/index.ts', offset: 1, limit: 200 },
          output: 'const answer = 42\\nexport default answer',
          outputTruncated: true,
          outputBytes: 262144,
          at: 110,
          turn: 1,
        }
        const bashTool: ToolNode = {
          k: 'tool',
          id: 't_bash',
          name: 'Bash',
          kind: 'run',
          status: 'running',
          title: 'npm test',
          input: { command: 'npm test -- --grep smoke', timeout: 30000 },
          output: 'ok 1',
          at: 120,
          turn: 1,
        }
        const processHtml = renderToStaticMarkup(
          <I18nProvider lang="en">
            <StoreProvider>
              <ProcessGroup nodes={[thought]} live={false} />
            </StoreProvider>
          </I18nProvider>
        )
        const readHtml = renderToStaticMarkup(
          <I18nProvider lang="en">
            <StoreProvider>
              <ToolDetails n={readTool} />
            </StoreProvider>
          </I18nProvider>
        )
        const bashHtml = renderToStaticMarkup(
          <I18nProvider lang="en">
            <StoreProvider>
              <ToolDetails n={bashTool} />
            </StoreProvider>
          </I18nProvider>
        )
        return { processHtml, readHtml, bashHtml, warnings }
      } finally {
        console.error = origErr
      }
    }
  `)

  const { readHtml, bashHtml, warnings } = mod.renderProcessAndRead()
  assert.equal(
    warnings.filter((w) => /unique "key" prop/i.test(w)).length,
    0,
    `ProcessGroup must emit zero React key warnings, got: ${warnings.join('; ')}`,
  )
  assert.match(readHtml, /Output bounded for stability/, 'read tool with outputTruncated=true must display truncation banner')
  assert.match(readHtml, /256 KiB total/, 'read tool truncation banner must show byte size')
  assert.match(bashHtml, /npm test -- --grep smoke/, 'tool row must render real input parameters rather than empty {}')
})

test('OrcaTranscript: nested subagent completion NEVER marks root turn done', async () => {
  const mod = await loadInlineTsx<{
    checkFold: () => { state: string; rootTurnEnded: number | undefined; agentDone: string | undefined }
  }>(`
    import { foldEvents } from './src/lib/agentEvents'

    export function checkFold() {
      const tr = foldEvents([
        { t: 'user', id: 'u1', text: 'Run research', at: 100, seq: 1 },
        { t: 'turn.start', turn: 1, at: 101, seq: 2 },
        { t: 'tool.start', callId: 'sub_1', name: 'Agent', kind: 'other', title: 'Researcher', at: 102, seq: 3 },
        { t: 'turn.start', turn: 1, agentPath: ['sub_1'], at: 103, seq: 4 },
        { t: 'text.delta', id: 'sm_1', text: 'Subagent finished', agentPath: ['sub_1'], at: 104, seq: 5 },
        { t: 'turn.end', turn: 1, reason: 'done', agentPath: ['sub_1'], at: 105, seq: 6 },
        { t: 'tool.update', callId: 'sub_1', status: 'done', output: 'Findings ready', at: 106, seq: 7 },
      ])
      const agentNode = tr.nodes.find((n) => n.k === 'agent')
      return {
        state: tr.state,
        rootTurnEnded: tr.turns[1]?.endedAt,
        agentDone: agentNode?.k === 'agent' ? agentNode.status : undefined,
      }
    }
  `)

  const res = mod.checkFold()
  assert.equal(res.agentDone, 'done')
  assert.equal(res.state, 'running', 'subagent turn.end must NEVER end root turn')
  assert.equal(res.rootTurnEnded, undefined, 'root turn endedAt must stay undefined until root turn.end arrives')
})

test('FilesTab: nested filter preserves ancestor folder hierarchy and A/M badge never falsely matches basename or directories', async () => {
  const mod = await loadInlineTsx<{
    buildFileTreeRows?: (opts: {
      dirCache: Record<string, { entries: { name: string; kind: 'file' | 'dir' }[]; error: string | null; loading: boolean }>
      expandedDirs: ReadonlySet<string>
      rootPath: string
      showDotfiles: boolean
      query: string
    }) => { path: string; name: string; kind: 'file' | 'dir'; depth: number; isExpanded: boolean }[]
    resolveFileRowChangeStatus?: (
      changeByPath: ReadonlyMap<string, 'A' | 'M'>,
      rootPath: string,
      row: { path: string; name: string; kind: 'file' | 'dir' },
    ) => 'A' | 'M' | undefined
  }>(`
    export { buildFileTreeRows, resolveFileRowChangeStatus } from './src/features/inspector/FilesTab'
  `)

  assert.equal(typeof mod.buildFileTreeRows, 'function', 'buildFileTreeRows must be exported from FilesTab')
  assert.equal(typeof mod.resolveFileRowChangeStatus, 'function', 'resolveFileRowChangeStatus must be exported from FilesTab')

  // 1. Deeply nested match (`src/features/deep/target.ts`) preserves intermediate ancestor folders (`src` -> `features` -> `deep` -> `target.ts`)
  const rows = mod.buildFileTreeRows!({
    rootPath: '/repo',
    showDotfiles: false,
    query: 'target',
    expandedDirs: new Set(),
    dirCache: {
      '/repo': { entries: [{ name: 'src', kind: 'dir' }, { name: '.hidden', kind: 'dir' }, { name: 'README.md', kind: 'file' }], error: null, loading: false },
      '/repo/src': { entries: [{ name: 'features', kind: 'dir' }, { name: 'other.ts', kind: 'file' }], error: null, loading: false },
      '/repo/src/features': { entries: [{ name: 'deep', kind: 'dir' }], error: null, loading: false },
      '/repo/src/features/deep': { entries: [{ name: 'target.ts', kind: 'file' }, { name: 'miss.ts', kind: 'file' }], error: null, loading: false },
      '/repo/.hidden': { entries: [{ name: 'target-secret.ts', kind: 'file' }], error: null, loading: false },
    },
  })
  assert.deepEqual(
    rows.map((r) => [r.path, r.depth, r.kind, r.isExpanded]),
    [
      ['/repo/src', 0, 'dir', true],
      ['/repo/src/features', 1, 'dir', true],
      ['/repo/src/features/deep', 2, 'dir', true],
      ['/repo/src/features/deep/target.ts', 3, 'file', false],
    ],
    'nested filter must preserve every ancestor folder in order with accurate depths and respect showDotfiles=false',
  )

  // 2. Exact A/M status matching: root `index.ts` must NOT tag `src/index.ts` or directory `index.ts`
  const changes = new Map<string, 'A' | 'M'>([
    ['./index.ts', 'M'],
    ['src/new.ts', 'A'],
  ])
  assert.equal(mod.resolveFileRowChangeStatus!(changes, '/repo', { path: '/repo/index.ts', name: 'index.ts', kind: 'file' }), 'M')
  assert.equal(mod.resolveFileRowChangeStatus!(changes, '/repo', { path: '/repo/src/index.ts', name: 'index.ts', kind: 'file' }), undefined, 'must NOT falsely match basename across subdirectories')
  assert.equal(mod.resolveFileRowChangeStatus!(changes, '/repo', { path: '/repo/src/new.ts', name: 'new.ts', kind: 'file' }), 'A')
  assert.equal(mod.resolveFileRowChangeStatus!(changes, '/repo', { path: '/repo/index.ts', name: 'index.ts', kind: 'dir' }), undefined, 'directories must never receive file A/M badge')
})

test('ChangesTab: classifies and safely guards binary diffs and huge diffs without freezing DiffBlock', async () => {
  const mod = await loadInlineTsx<{
    classifyDiffEntries?: (path: string, diffs: { oldText?: string | null; newText?: string | null }[]) => { isBinary: boolean; isLarge: boolean; totalChars: number }
    renderGuarded: () => { binaryHtml: string; largeHtml: string }
  }>(`
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import * as ChangesMod from './src/features/inspector/ChangesTab'

    export const classifyDiffEntries = (ChangesMod as Record<string, unknown>).classifyDiffEntries

    const makeStore = (changes: unknown[]) => ({
      cacheKey: 'hub:ses_chg',
      changes,
      activeDiffPath: null,
      openFile: () => {},
    })

    export function renderGuarded() {
      const binaryHtml = renderToStaticMarkup(
        <I18nProvider lang="en">
          <ChangesMod.ChangesTab store={makeStore([{
            path: 'assets/logo.png',
            isNew: true,
            added: 1,
            removed: 0,
            diffs: [{ path: 'assets/logo.png', oldText: null, newText: 'PNG\\u0000\\u0001\\u0002binary' }],
          }]) as never} />
        </I18nProvider>
      )
      const huge = 'const x = 1;\\n'.repeat(25_000)
      const largeHtml = renderToStaticMarkup(
        <I18nProvider lang="en">
          <ChangesMod.ChangesTab store={makeStore([{
            path: 'dist/bundle.js',
            isNew: false,
            added: 25000,
            removed: 0,
            diffs: [{ path: 'dist/bundle.js', oldText: '', newText: huge }],
          }]) as never} />
        </I18nProvider>
      )
      return { binaryHtml, largeHtml }
    }
  `)

  assert.equal(typeof mod.classifyDiffEntries, 'function', 'classifyDiffEntries must be exported from ChangesTab')
  assert.equal(mod.classifyDiffEntries!('bin.png', [{ oldText: null, newText: 'abc\u0000def' }]).isBinary, true)
  assert.equal(mod.classifyDiffEntries!('app.wasm', [{ oldText: '', newText: 'wasm' }]).isBinary, true)
  assert.equal(mod.classifyDiffEntries!('huge.js', [{ oldText: '', newText: 'a\n'.repeat(120_000) }]).isLarge, true)
  assert.equal(mod.classifyDiffEntries!('small.ts', [{ oldText: 'a\n', newText: 'b\n' }]).isLarge, false)

  const { binaryHtml, largeHtml } = mod.renderGuarded()
  assert.match(binaryHtml, /data-diff-guard="binary"/, 'binary diff must render safe binary guard instead of DiffBlock')
  assert.match(largeHtml, /data-diff-guard="large"/, 'huge diff must render safe large-diff guard instead of freezing DiffBlock')
})

test('browserTabs & BrowserTab: sanitizeBrowserUrl blocks dangerous schemes and credentials, accepts http(s) and bare hosts', async () => {
  const bt = await import('../src/features/inspector/browserTabs.ts') as typeof import('../src/features/inspector/browserTabs.ts') & {
    sanitizeBrowserUrl?: (raw: string) => string | null
  }
  assert.equal(typeof bt.sanitizeBrowserUrl, 'function', 'sanitizeBrowserUrl must be exported from browserTabs.ts')

  // Dangerous schemes & credentials MUST be rejected
  for (const bad of [
    '',
    '   ',
    'javascript:alert(1)',
    'JAVASCRIPT:void(0)',
    'file:///etc/passwd',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'chrome://settings',
    'https://user:pass@example.com/secret',
    'http://admin@internal.example.com/',
    'https://example.com/has space',
  ]) {
    assert.equal(bt.sanitizeBrowserUrl!(bad), null, `must reject unsafe URL: ${bad}`)
  }

  // Safe http(s) and bare hostnames succeed
  assert.equal(bt.sanitizeBrowserUrl!('https://example.com'), 'https://example.com')
  assert.equal(bt.sanitizeBrowserUrl!('http://127.0.0.1:8080/health'), 'http://127.0.0.1:8080/health')
  assert.equal(bt.sanitizeBrowserUrl!('docs.example.org/guide'), 'https://docs.example.org/guide')

  // openBrowserUrlTab refuses unsafe URLs without mutating tabs
  const st0 = bt.createInitialBrowserTabs('ses_sec')
  const blocked = bt.openBrowserUrlTab(st0, 'ses_sec', 'javascript:alert(1)')
  assert.strictEqual(blocked.state, st0, 'openBrowserUrlTab must ignore unsafe schemes')
  assert.equal((blocked as { invalidUrl?: boolean }).invalidUrl, true)

  // createInitialBrowserTabs sanitizes unsafe initialUrl to empty string
  const stBadInit = bt.createInitialBrowserTabs('ses_sec2', 'file:///etc/passwd')
  assert.equal(stBadInit.tabs[0]?.initialUrl, '')
})

test('Inspector concurrency, lifecycle & cleanup source invariants (FilesTab, SubagentsTab, TerminalTab, BrowserTab, MermaidViewer)', () => {
  const filesSrc = readFileSync(new URL('../src/features/inspector/FilesTab.tsx', import.meta.url), 'utf8')
  const subSrc = readFileSync(new URL('../src/features/inspector/SubagentsTab.tsx', import.meta.url), 'utf8')
  const termSrc = readFileSync(new URL('../src/features/inspector/TerminalTab.tsx', import.meta.url), 'utf8')
  const browserSrc = readFileSync(new URL('../src/features/inspector/BrowserTab.tsx', import.meta.url), 'utf8')
  const mmdSrc = readFileSync(new URL('../src/features/inspector/viewers/MermaidViewer.tsx', import.meta.url), 'utf8')

  // FilesTab: separate rootSeqRef + dirSeqRef + sessionGenRef, no loadDir inside setExpandedDirs updater
  assert.match(filesSrc, /sessionGenRef/, 'FilesTab must guard async listDirectory writes with sessionGenRef')
  assert.match(filesSrc, /rootSeqRef/, 'FilesTab must track root path resolution independently of subdir loads')
  assert.match(filesSrc, /dirSeqRef/, 'FilesTab must track per-dir request sequences')

  // SubagentsTab: key={selected.id} isolates Transcript & SubagentComposer state across dropdown switches + IME guard
  assert.match(subSrc, /<SubagentDetail\s+key=\{selected\.id\}/, 'SubagentDetail must be keyed by selected.id')
  assert.match(subSrc, /e\.keyCode === 229/, 'SubagentComposer must guard WebKit/Safari IME keyCode === 229')

  // TerminalTab: fail() stops polling, exited state skips resize fail, visible flip triggers resizeRef, resourceId resets
  assert.match(termSrc, /clearTimeout\(polling\)/, 'TerminalTab remote fail must stop polling loop')
  assert.match(termSrc, /resizeRef/, 'TerminalTab must sync PTY dimensions when visible flips false -> true')
  assert.match(termSrc, /setResourceId\(null\)/, 'TerminalTab must clear stale resourceId on reopen/retry')

  // BrowserTab: closes orphaned view if cancelled while bridge.open in flight, validates via sanitizeBrowserUrl
  assert.match(browserSrc, /if\s*\(\s*cancelled\s*\)\s*\{\s*if\s*\(\s*result\.ok\s*\)\s*void bridge\.close\(/, 'BrowserTab must close native view if unmounted during bridge.open')
  assert.match(browserSrc, /sanitizeBrowserUrl\(/, 'BrowserTab must sanitize URLs before navigate / openExternal')

  // MermaidViewer: clears stale svgUrl before starting new render
  assert.match(mmdSrc, /setSvgUrl\(null\)/, 'MermaidViewer must reset stale svgUrl at start of render effect')
})
