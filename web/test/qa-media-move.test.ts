import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import {
  classifyImageSource,
  findHtmlLocalImgRefs,
  hardenHtmlForSandbox,
  inlineHtmlImgDataUrls,
  parseObsidianImageSpec,
  parseStandaloneImageLine,
  rewriteHtmlExternalLinks,
} from '../src/pages/docs/docMedia.ts'
import { filterAllTodos, DEFAULT_ALL_TODOS_FILTER } from '../src/pages/docs/allTodosModel.ts'
import type { TodoItem } from '../src/data/types.ts'

async function loadTs<T>(relPath: string): Promise<T> {
  const res = await build({
    entryPoints: [new URL(relPath, import.meta.url).pathname],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import(`data:text/javascript;base64,${Buffer.from(res.outputFiles[0]!.text).toString('base64')}`) as Promise<T>
}

test('docMedia: blocks encoded path traversal (%2e%2e and %2f) in classifyImageSource', () => {
  assert.equal(classifyImageSource('./%2e%2e/%2e%2e/etc/passwd', 'notes/doc').kind, 'invalid')
  assert.equal(classifyImageSource('./..%2f..%2fetc%2fpasswd', 'notes/doc').kind, 'invalid')
  assert.equal(classifyImageSource('notes/%2e%2e/%2e%2e/etc/passwd', 'notes/doc').kind, 'invalid')
  assert.equal(classifyImageSource('/api/v1/docs/assets/%2e%2e/secret.png', 'notes/doc').kind, 'invalid')
  assert.equal(classifyImageSource('assets/a%00b.png', 'notes/doc').kind, 'invalid')

  // Legitimate Chinese, spaces, and URL-encoded filenames resolve cleanly
  assert.deepEqual(
    classifyImageSource('./assets/系统%20截图.png', 'notes/doc'),
    { kind: 'vault', path: 'notes/assets/系统 截图.png', fromDoc: 'notes/doc' },
  )
  assert.deepEqual(
    classifyImageSource('../shared/架构图 1.png', 'notes/sub/doc'),
    { kind: 'vault', path: 'notes/shared/架构图 1.png', fromDoc: 'notes/sub/doc' },
  )
})

test('docMedia: parses Markdown images with parentheses in filename/title and Obsidian table escaped pipes', () => {
  assert.deepEqual(
    parseStandaloneImageLine('![Screenshot](assets/shot (1).png)'),
    { src: 'assets/shot (1).png', alt: 'Screenshot', wikilink: false },
  )
  assert.deepEqual(
    parseStandaloneImageLine('![Diagram](<assets/shot (1).png> "图 (v2)")'),
    { src: 'assets/shot (1).png', alt: 'Diagram', title: '图 (v2)', wikilink: false },
  )
  assert.deepEqual(
    parseStandaloneImageLine('![Alt|400x250](assets/pic.png "Title (2026)")'),
    { src: 'assets/pic.png', alt: 'Alt', title: 'Title (2026)', width: 400, height: 250, wikilink: false },
  )
  assert.deepEqual(
    parseObsidianImageSpec('notes/assets/pic.png\\|300x200'),
    { target: 'notes/assets/pic.png', width: 300, height: 200 },
  )
  assert.deepEqual(
    parseObsidianImageSpec('notes/assets/pic.png\\|说明\\|480'),
    { target: 'notes/assets/pic.png', alias: '说明', width: 480 },
  )
  assert.deepEqual(
    parseStandaloneImageLine('![[notes/assets/pic.png\\|300x200]]'),
    { src: 'notes/assets/pic.png', alt: '', width: 300, height: 200, wikilink: true },
  )
})

test('docMedia: HTML attribute rewriting ignores data-* attrs, handles unquoted src, entities, srcset, CSS url(), and safe data URIs', () => {
  // data-src must NOT hijack src
  const lazyHtml = '<img data-src="notes/assets/lazy.png" src="notes/assets/real.png" alt="ok">'
  assert.deepEqual(findHtmlLocalImgRefs(lazyHtml, 'notes/page.html'), ['notes/assets/real.png'])
  const inlinedLazy = inlineHtmlImgDataUrls(lazyHtml, new Map([['notes/assets/real.png', 'data:image/png;base64,AAAA']]))
  assert.ok(inlinedLazy.includes('data-src="notes/assets/lazy.png"'), 'data-src must remain untouched')
  assert.ok(inlinedLazy.includes('src="data:image/png;base64,AAAA"'), 'real src must be inlined')

  // data-href / data-target / data-rel must NOT confuse rewriteHtmlExternalLinks
  const linkHtml = '<a data-target="x" data-rel="y" href="https://example.com">Ext</a><a data-href="https://evil.com" href="#toc">TOC</a>'
  const rewritten = rewriteHtmlExternalLinks(linkHtml)
  assert.ok(rewritten.includes('<a data-target="x" data-rel="y" href="https://example.com" target="_blank" rel="noopener noreferrer">Ext</a>'))
  assert.ok(rewritten.includes('<a data-href="https://evil.com" href="#toc">TOC</a>'))

  // Unquoted src, HTML entities in src, srcset, and CSS url()
  const richHtml = [
    '<style>.hero { background-image: url("./assets/bg.png"); }</style>',
    '<div style="background: url(notes/assets/tile.webp)">',
    '<img src=notes/assets/unquoted.png srcset="./assets/a.png 1x, ./assets/a@2x.png 2x">',
    '<img src="notes/assets/r&amp;d.png">',
    '</div>',
  ].join('\n')
  const refs = findHtmlLocalImgRefs(richHtml, 'notes/page.html')
  assert.deepEqual(
    refs.sort(),
    ['./assets/a.png', './assets/a@2x.png', './assets/bg.png', 'notes/assets/r&d.png', 'notes/assets/tile.webp', 'notes/assets/unquoted.png'].sort(),
  )
  const repl = new Map([
    ['./assets/bg.png', 'data:image/png;base64,BG'],
    ['notes/assets/tile.webp', 'data:image/webp;base64,TILE'],
    ['notes/assets/unquoted.png', 'data:image/png;base64,UNQ'],
    ['./assets/a.png', 'data:image/png;base64,A1'],
    ['./assets/a@2x.png', 'data:image/png;base64,A2'],
    ['notes/assets/r&d.png', 'data:image/png;base64,RD'],
  ])
  const out = inlineHtmlImgDataUrls(richHtml, repl)
  assert.ok(out.includes('url("data:image/png;base64,BG")'))
  assert.ok(out.includes("style=\"background: url('data:image/webp;base64,TILE')\""))
  assert.ok(out.includes('src="data:image/png;base64,UNQ"'))
  assert.ok(out.includes('srcset="data:image/png;base64,A1 1x, data:image/png;base64,A2 2x"'))
  assert.ok(out.includes('src="data:image/png;base64,RD"'))

  // Unsafe replacement value must be refused (never break out of quotes or inject non-image URI)
  const evilInlined = inlineHtmlImgDataUrls(
    '<img src="notes/assets/a.png">',
    new Map([['notes/assets/a.png', 'javascript:alert(1)" onerror="alert(2)']]),
  )
  assert.equal(evilInlined, '<img src="notes/assets/a.png">')
})

test('docMedia: hardenHtmlForSandbox ignores commented <head> and strips whitespace-padded meta refresh/CSP', () => {
  const tricky = '<!-- <head> --><html><head><meta http-equiv=" refresh " content="0;url=https://evil.com"><meta http-equiv=" Content-Security-Policy " content="default-src *"></head><body><p>Hi</p></body></html>'
  const hardened = hardenHtmlForSandbox(tricky)
  assert.ok(hardened.startsWith('<!-- <head> -->'), 'must not inject CSP inside leading comment')
  assert.ok(!/http-equiv\s*=\s*["']\s*refresh\s*["']/i.test(hardened), 'whitespace-padded meta refresh must be stripped')
  assert.ok(!hardened.includes('default-src *'), 'author CSP meta must be stripped')
  // CSP meta must appear AFTER the real <head> tag
  const realHeadIdx = hardened.indexOf('<html><head>')
  const cspIdx = hardened.indexOf('Content-Security-Policy')
  assert.ok(realHeadIdx >= 0 && cspIdx > realHeadIdx, 'CSP meta must be injected into real <head>')
})

test('boardModel: strips HTML/CSS for HTML docs and skips fenced code blocks in snippets & todo counts', async () => {
  const BM = await loadTs<typeof import('../src/pages/docs/boardModel.ts')>('../src/pages/docs/boardModel.ts')
  const htmlDoc = '<!DOCTYPE html><html><head><title>Plan</title><style>.secret { color: red; }</style></head><body><h1>Plan</h1><p>Key takeaway</p><pre>- [ ] not a todo</pre><script>var x=1</script></body></html>'
  const mdDoc = [
    '---',
    'type: note',
    'created: 2026-12-01',
    '---',
    '# Guide',
    '',
    'Real intro line.',
    '',
    '```markdown',
    '- [ ] fake task inside backtick fence',
    'CODE_SHOULD_NOT_BE_IN_SNIPPET',
    '```',
    '',
    '~~~md',
    '- [ ] fake task inside tilde fence',
    'TILDE_SHOULD_NOT_BE_IN_SNIPPET',
    '~~~',
    '',
    '- [ ] real open task',
  ].join('\n')

  assert.equal(BM.openTodoCount(mdDoc), 1)
  const snip = BM.cardSnippet(mdDoc)
  assert.ok(snip.includes('Real intro line'))
  assert.ok(!snip.includes('CODE_SHOULD_NOT_BE_IN_SNIPPET'))
  assert.ok(!snip.includes('TILDE_SHOULD_NOT_BE_IN_SNIPPET'))

  const cards = BM.buildBoardCards(
    [
      { node: { id: 'h1', path: 'notes/plan.html', title: 'Plan', type: 'html', zone: 'open' }, trail: [{ id: 'notes', title: 'Notes', path: 'notes', type: 'folder', zone: 'open' }] },
      { node: { id: 'm1', path: 'notes/guide', title: 'Guide', type: 'note', zone: 'open' }, trail: [{ id: 'notes', title: 'Notes', path: 'notes', type: 'folder', zone: 'open' }] },
    ],
    (f) => (f.node.path === 'notes/plan.html' ? htmlDoc : mdDoc),
    () => ({ by: 'human', ago: 5 }),
  )
  const htmlCard = cards.find((c) => c.path === 'notes/plan.html')!
  assert.equal(htmlCard.openTodos, 0)
  assert.ok(htmlCard.snippet.includes('Key takeaway'))
  assert.ok(!htmlCard.snippet.includes('<!DOCTYPE'))
  assert.ok(!htmlCard.snippet.includes('.secret'))
  assert.ok(!htmlCard.snippet.includes('var x=1'))
})

test('allTodosModel: 3-level sub-project aggregation filters accurately across L1, L2, and L3', () => {
  const todos: TodoItem[] = [
    { id: 't1', text: 'Root task', project: 'Alpha', projectPath: 'projects/alpha', done: false, by: 'human', due: '2026-12-30' },
    { id: 't2', text: 'Sub L2 task', project: 'Sub', projectPath: 'projects/alpha/sub', projectAncestors: ['projects/alpha'], done: false, by: 'human', due: '2027-01-02' },
    { id: 't3', text: 'Sub L3 task', project: 'Leaf', projectPath: 'projects/alpha/sub/leaf', projectAncestors: ['projects/alpha/sub', 'projects/alpha'], done: false, by: 'agent', due: '2027-01-04' },
    { id: 't4', text: 'Other project', project: 'Beta', projectPath: 'projects/beta', done: false, by: 'human' },
  ]
  assert.deepEqual(
    filterAllTodos(todos, { ...DEFAULT_ALL_TODOS_FILTER, project: 'projects/alpha' }, '2026-12-30').map((t) => t.id),
    ['t1', 't2', 't3'],
  )
  assert.deepEqual(
    filterAllTodos(todos, { ...DEFAULT_ALL_TODOS_FILTER, project: 'projects/alpha/sub' }, '2026-12-30').map((t) => t.id),
    ['t2', 't3'],
  )
  assert.deepEqual(
    filterAllTodos(todos, { ...DEFAULT_ALL_TODOS_FILTER, project: 'projects/alpha/sub/leaf' }, '2026-12-30').map((t) => t.id),
    ['t3'],
  )
  // Week filter crosses year boundary cleanly (2026-12-30 + 7d = 2027-01-06)
  assert.deepEqual(
    filterAllTodos(todos, { ...DEFAULT_ALL_TODOS_FILTER, due: 'week' }, '2026-12-30').map((t) => t.id),
    ['t1', 't2', 't3'],
  )
})

test('docAssets: Bearer-auth blob LRU cache evicts entries >120 and calls URL.revokeObjectURL without leaks', async () => {
  const origFetch = globalThis.fetch
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  const origStorage = (globalThis as { localStorage?: unknown }).localStorage
  const origWindow = (globalThis as { window?: unknown }).window
  const store = new Map<string, string>()
  ;(globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v) },
    removeItem: (k: string) => { store.delete(k) },
  }
  ;(globalThis as { window?: unknown }).window = {
    dispatchEvent: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  }

  // Bundle docAssets + hub together so setHub() shares module state with fetchDocAssetBlobUrl()
  const bundled = await build({
    stdin: {
      contents: `export * from './src/lib/api/docAssets.ts'; export { setHub, clearHub } from './src/lib/api/hub.ts';`,
      resolveDir: new URL('..', import.meta.url).pathname,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  const mod = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0]!.text).toString('base64')}`) as {
    fetchDocAssetBlobUrl: (p: string, fromDoc?: string, client?: unknown) => Promise<string>
    clearDocAssetCache: () => void
    invalidateDocAssetUrl: (p: string) => void
    setHub: (h: { url: string; token: string }) => void
    clearHub: () => void
  }

  let seq = 0
  const created = new Set<string>()
  const revoked: string[] = []
  const seenAuthHeaders: string[] = []

  URL.createObjectURL = () => {
    const u = `blob:mock-${++seq}`
    created.add(u)
    return u
  }
  URL.revokeObjectURL = (u: string) => {
    revoked.push(u)
    created.delete(u)
  }
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? ''
    seenAuthHeaders.push(auth)
    const rawUrl = typeof url === 'string' ? url : url instanceof URL ? url.href : (url as Request)?.url ?? ''
    const m = /\/api\/v1\/docs\/assets\/([^?]+)/.exec(rawUrl)
    const assetPath = m ? decodeURIComponent(m[1]!) : 'assets/pic.png'
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
      status: 200,
      headers: { 'content-type': 'image/png', 'x-doc-asset-path': encodeURIComponent(assetPath) },
    })
  }) as typeof fetch

  mod.setHub({ url: 'http://127.0.0.1:19529', token: 'tok_secret_lru' })
  mod.clearDocAssetCache()

  const fakeClient = {
    connection: () => ({ url: 'http://127.0.0.1:19529', token: 'tok_secret_lru' }),
    urlOf: (p: string, q?: Record<string, string | undefined>) => {
      const qs = q?.from ? `?from=${encodeURIComponent(q.from)}` : ''
      return `http://127.0.0.1:19529${p}${qs}`
    },
  }

  try {
    // Load 125 distinct assets -> 5 oldest entries must be evicted and revoked (LRU cap = 120)
    const urls: string[] = []
    for (let i = 0; i < 125; i++) {
      const u = await mod.fetchDocAssetBlobUrl(`assets/img-${i}.png`, 'notes/doc', fakeClient)
      assert.ok(!u.includes('tok_secret_lru'), 'Bearer token must NEVER appear in blob URL')
      urls.push(u)
    }
    assert.equal(seenAuthHeaders[0], 'Bearer tok_secret_lru')
    assert.equal(revoked.length, 5, '5 oldest blob URLs should be revoked on LRU overflow')
    assert.deepEqual(revoked, urls.slice(0, 5))

    // Invalidate one specific asset revokes its blob URL immediately
    mod.invalidateDocAssetUrl('assets/img-124.png')
    assert.ok(revoked.includes(urls[124]))

    // Clear cache revokes all remaining live blob URLs -> zero leaks
    mod.clearDocAssetCache()
    assert.equal(created.size, 0, 'all created blob URLs must be revoked after clearDocAssetCache()')
  } finally {
    mod.clearDocAssetCache()
    mod.clearHub()
    globalThis.fetch = origFetch
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
    if (origStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage
    else (globalThis as { localStorage?: unknown }).localStorage = origStorage
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = origWindow
  }
})
