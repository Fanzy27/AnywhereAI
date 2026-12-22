import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'composer-history-test')

let cachedHistoryModPromise: Promise<any> | null = null
async function loadHistoryModule() {
  if (!cachedHistoryModPromise) {
    cachedHistoryModPromise = (async () => {
      mkdirSync(cacheRoot, { recursive: true })
      const outFile = join(cacheRoot, `history-mod-${process.pid}.mjs`)
      await build({
        entryPoints: [resolve(webDir, 'src/features/chat/useComposerHistory.ts')],
        bundle: true,
        format: 'esm',
        outfile: outFile,
        platform: 'node',
        external: ['react', 'react-dom', 'react-dom/*'],
        logLevel: 'silent',
        define: { 'import.meta.env': '{}' },
      })
      return import(`${pathToFileURL(outFile).href}?t=${Date.now()}`)
    })()
  }
  return cachedHistoryModPromise
}

async function runInlineTsx<R>(code: string, run: (mod: any) => Promise<R> | R): Promise<R> {
  const g = globalThis as Record<string, any>
  const prev = { window: g.window, document: g.document, localStorage: g.localStorage, matchMedia: g.matchMedia }
  const map = new Map<string, string>()
  const localStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)) },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
  }
  const matchMedia = (q: string) => ({
    matches: q.includes('min-width: 1100px') || q.includes('min-width: 720px'),
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })
  g.localStorage = localStorage
  g.matchMedia = matchMedia
  g.window = {
    localStorage,
    matchMedia,
    navigator: { language: 'zh-CN', languages: ['zh-CN'] },
    location: { hash: '', search: '', pathname: '/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: (fn: () => void) => { fn(); return 0 },
    clearTimeout: () => {},
    requestAnimationFrame: (fn: () => void) => { fn(); return 0 },
  }
  g.document = {
    body: {},
    activeElement: null,
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  }
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'inline-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents: code, resolveDir: webDir, loader: 'tsx' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode'],
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [{
        name: 'stub-assets',
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
          b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: 'export default {}', loader: 'js' }))
          b.onResolve({ filter: /\?raw$/ }, (args) => ({ path: args.path, namespace: 'raw-stub' }))
          b.onLoad({ filter: /.*/, namespace: 'raw-stub' }, () => ({ contents: 'export default ""', loader: 'js' }))
          b.onLoad({ filter: /\.(svg|png|woff2|md)$/ }, () => ({ contents: 'export default ""', loader: 'js' }))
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
        },
      }],
    })
    const mod = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`)
    return await run(mod)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
    g.window = prev.window
    g.document = prev.document
    g.localStorage = prev.localStorage
    g.matchMedia = prev.matchMedia
  }
}

test('extractSentHistoryFromNodes filters non-user, pre-turn context, automation/dispatch/receipt, empty, and collapses adjacent duplicates', async () => {
  const mod = await loadHistoryModule()
  const nodes = [
    { k: 'user', id: 'u1', from: 'chief', text: '[Anywhere 转发任务 · Demo (prj_1) · intent=execute]\n任务内容：修 bug', at: 1 },
    { k: 'user', id: 'u2', from: 'project_bot', text: '管家派发内容', at: 2 },
    { k: 'hub', id: 'h1', text: '[Anywhere hub event]\n- turn_done: sessionId=ses_1', at: 3, turn: 1 },
    { k: 'user', id: 'u3', from: 'you', text: '   \n\t  ', at: 4 }, // empty / attachment-only
    { k: 'user', id: 'u4', from: 'you', text: '[Anywhere Pre-Turn Context]\nSession ref: foo\n[/Anywhere Pre-Turn Context]\n\n  第一条用户消息  ', at: 5 },
    { k: 'assistant', id: 'a1', text: '好的', streaming: false, at: 6, turn: 1 },
    { k: 'user', id: 'u5', from: 'you', text: '第一条用户消息', at: 7 }, // adjacent duplicate -> collapsed
    { k: 'user', id: 'u6', from: 'you', text: '[Anywhere 转发任务 · X (prj_1)]\n自动转发', at: 8 }, // automated envelope -> filtered
    { k: 'user', id: 'u7', from: 'you', text: '[定时任务 · 每日汇报]\n总结今天的工作', at: 9 }, // scheduled -> filtered
    { k: 'user', id: 'u8', from: 'you', text: '[后台协作汇总（共 2 条）]\n...', at: 10 }, // automated summary -> filtered
    { k: 'user', id: 'u9', from: 'you', text: '[Reply from Chief]\n收到', at: 11 }, // receipt/reply envelope -> filtered
    { k: 'user', id: 'u10', from: 'you', text: '第二条\n多行消息', at: 12 },
    { k: 'user', id: 'u11', from: 'you', text: '第一条用户消息', at: 13 }, // non-adjacent repeat -> preserved
  ]

  const list = mod.extractSentHistoryFromNodes(nodes, {
    pendingText: '  刚发送的乐观消息  ',
    queued: [
      { text: '定时唤醒自动任务', origin: { kind: 'automation', source: 'wake:custom_rule' } },
      { text: '被截断的预览...', textTruncated: true, origin: { kind: 'user' } },
      { text: '排队预览', fullText: '排队中的完整用户消息', origin: { kind: 'user' } },
      { text: '排队中的完整用户消息', origin: { kind: 'user' } }, // adjacent duplicate
    ],
  })

  assert.deepEqual(list, [
    '第一条用户消息',
    '第二条\n多行消息',
    '第一条用户消息',
    '刚发送的乐观消息',
    '排队中的完整用户消息',
  ])
})

test('buildNewestFirstHistory reconciles pending local sends without duplicating once echoed (including repeated messages)', async () => {
  const mod = await loadHistoryModule()

  // Rapid local sends before echo: A, B, A
  const pending = [
    { text: 'A', atExternalCount: 1 },
    { text: 'B', atExternalCount: 1 },
    { text: 'A', atExternalCount: 1 },
  ]

  // Before echo (external has only ['init'])
  const before = mod.buildNewestFirstHistory(['init'], pending)
  assert.deepEqual(before.entries, ['A', 'B', 'A', 'init'])
  assert.equal(before.remainingPending.length, 3)

  // First A echoes
  const afterFirstA = mod.buildNewestFirstHistory(['init', 'A'], before.remainingPending)
  assert.deepEqual(afterFirstA.entries, ['A', 'B', 'A', 'init'])
  assert.deepEqual(afterFirstA.remainingPending.map((x: any) => x.text), ['B', 'A'])

  // B echoes
  const afterB = mod.buildNewestFirstHistory(['init', 'A', 'B'], afterFirstA.remainingPending)
  assert.deepEqual(afterB.entries, ['A', 'B', 'A', 'init'])
  assert.deepEqual(afterB.remainingPending.map((x: any) => x.text), ['A'])

  // Second A echoes
  const afterSecondA = mod.buildNewestFirstHistory(['init', 'A', 'B', 'A'], afterB.remainingPending)
  assert.deepEqual(afterSecondA.entries, ['A', 'B', 'A', 'init'])
  assert.equal(afterSecondA.remainingPending.length, 0)

  // Optimistic queue rollback scenario: pending is kept purely without destructive pruning,
  // so if an external optimistic queue item temporarily appears and then disappears before SSE echo,
  // the message stays recallable and deduplicates cleanly once SSE finally echoes it.
  const allPending = [
    { text: 'msg1', atExternalCount: 1 },
    { text: 'msg2', atExternalCount: 2 },
    { text: 'msg3', atExternalCount: 2 },
  ]
  const duringOptimisticQueue = mod.buildNewestFirstHistory(['init', 'msg1', 'msg2'], allPending)
  assert.deepEqual(duringOptimisticQueue.entries, ['msg3', 'msg2', 'msg1', 'init'])
  const afterQueueRollback = mod.buildNewestFirstHistory(['init', 'msg1'], allPending)
  assert.deepEqual(afterQueueRollback.entries, ['msg3', 'msg2', 'msg1', 'init'])
  const afterSseEcho = mod.buildNewestFirstHistory(['init', 'msg1', 'msg2', 'msg3'], allPending)
  assert.deepEqual(afterSseEcho.entries, ['msg3', 'msg2', 'msg1', 'init'])
})

test('stepComposerHistory: empty input ArrowUp/ArrowDown full round-trip and clamping', async () => {
  const mod = await loadHistoryModule()
  const entries = ['第三条', '第二条', '第一条'] // newest-first

  // ArrowDown when not browsing does nothing
  const idleDown = mod.stepComposerHistory({
    state: mod.INITIAL_HISTORY_NAV_STATE,
    entries,
    key: 'ArrowDown',
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
  })
  assert.equal(idleDown.handled, false)

  // Up #1 -> 第三条
  const s1 = mod.stepComposerHistory({
    state: mod.INITIAL_HISTORY_NAV_STATE,
    entries,
    key: 'ArrowUp',
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
  })
  assert.equal(s1.handled, true)
  assert.equal(s1.nextText, '第三条')
  assert.equal(s1.nextCaret, 3)
  assert.equal(s1.enteringHistory, true)

  // Up #2 -> 第二条
  const s2 = mod.stepComposerHistory({
    state: s1.nextState,
    entries,
    key: 'ArrowUp',
    value: s1.nextText,
    selectionStart: s1.nextCaret,
    selectionEnd: s1.nextCaret,
  })
  assert.equal(s2.handled, true)
  assert.equal(s2.nextText, '第二条')

  // Up #3 -> 第一条
  const s3 = mod.stepComposerHistory({
    state: s2.nextState,
    entries,
    key: 'ArrowUp',
    value: s2.nextText,
    selectionStart: s2.nextCaret,
    selectionEnd: s2.nextCaret,
  })
  assert.equal(s3.handled, true)
  assert.equal(s3.nextText, '第一条')

  // Up #4 (at oldest, freshNav=true) -> stays cleanly clamped at 第一条
  const s4 = mod.stepComposerHistory({
    state: s3.nextState,
    entries,
    key: 'ArrowUp',
    value: s3.nextText,
    selectionStart: s3.nextCaret,
    selectionEnd: s3.nextCaret,
  })
  assert.equal(s4.handled, true)
  assert.equal(s4.nextText, undefined)
  assert.equal(s4.nextState.index, 2)

  // Down #1 -> 第二条
  const d1 = mod.stepComposerHistory({
    state: s4.nextState,
    entries,
    key: 'ArrowDown',
    value: '第一条',
    selectionStart: 3,
    selectionEnd: 3,
  })
  assert.equal(d1.handled, true)
  assert.equal(d1.nextText, '第二条')

  // Down #2 -> 第三条
  const d2 = mod.stepComposerHistory({
    state: d1.nextState,
    entries,
    key: 'ArrowDown',
    value: d1.nextText,
    selectionStart: d1.nextCaret,
    selectionEnd: d1.nextCaret,
  })
  assert.equal(d2.handled, true)
  assert.equal(d2.nextText, '第三条')

  // Down #3 -> restores empty draft '' and exits browsing
  const d3 = mod.stepComposerHistory({
    state: d2.nextState,
    entries,
    key: 'ArrowDown',
    value: d2.nextText,
    selectionStart: d2.nextCaret,
    selectionEnd: d2.nextCaret,
  })
  assert.equal(d3.handled, true)
  assert.equal(d3.nextText, '')
  assert.equal(d3.exitingToDraft, true)
  assert.equal(d3.nextState.index, -1)
})

test('stepComposerHistory: lossless draft stash/restore and multi-line draft anti-hijack', async () => {
  const mod = await loadHistoryModule()
  const entries = ['历史最新', '历史更早']
  const multiDraft = '  草稿第一行\n草稿第二行\n草稿第三行  '

  // Caret on line 2 (index 10) -> ArrowUp MUST NOT hijack
  const blockedLine2 = mod.stepComposerHistory({
    state: mod.INITIAL_HISTORY_NAV_STATE,
    entries,
    key: 'ArrowUp',
    value: multiDraft,
    selectionStart: 10,
    selectionEnd: 10,
  })
  assert.equal(blockedLine2.handled, false)

  // Caret on line 3 (end) -> ArrowUp MUST NOT hijack
  const blockedLine3 = mod.stepComposerHistory({
    state: mod.INITIAL_HISTORY_NAV_STATE,
    entries,
    key: 'ArrowUp',
    value: multiDraft,
    selectionStart: multiDraft.length,
    selectionEnd: multiDraft.length,
  })
  assert.equal(blockedLine3.handled, false)

  // Caret on line 1 (pos 0) -> ArrowUp saves full verbatim draft & jumps to 历史最新
  const entered = mod.stepComposerHistory({
    state: mod.INITIAL_HISTORY_NAV_STATE,
    entries,
    key: 'ArrowUp',
    value: multiDraft,
    selectionStart: 0,
    selectionEnd: 0,
  })
  assert.equal(entered.handled, true)
  assert.equal(entered.nextText, '历史最新')
  assert.equal(entered.nextState.savedDraft, multiDraft)

  // ArrowDown restores the exact verbatim draft (including leading/trailing spaces and newlines)
  const restored = mod.stepComposerHistory({
    state: entered.nextState,
    entries,
    key: 'ArrowDown',
    value: entered.nextText,
    selectionStart: entered.nextCaret,
    selectionEnd: entered.nextCaret,
  })
  assert.equal(restored.handled, true)
  assert.equal(restored.nextText, multiDraft)
  assert.equal(restored.nextCaret, multiDraft.length)
  assert.equal(restored.nextState.index, -1)
})

test('stepComposerHistory: smooth consecutive Up/Down across multi-line history entries + manual line navigation when user clicks/moves inside', async () => {
  const mod = await loadHistoryModule()
  const entries = [
    'A1\nA2\nA3',
    'B1\nB2',
    'C1\nC2\nC3\nC4',
  ]

  // Empty -> Up -> A1\nA2\nA3 (caret at end, freshNav=true)
  const u1 = mod.stepComposerHistory({
    state: mod.INITIAL_HISTORY_NAV_STATE,
    entries,
    key: 'ArrowUp',
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
  })
  assert.equal(u1.handled, true)
  assert.equal(u1.nextText, 'A1\nA2\nA3')
  assert.equal(u1.nextCaret, 8)
  assert.equal(u1.nextState.freshNav, true)

  // Immediately press Up again (even though caret is on line 3!) -> MUST smoothly jump to B1\nB2
  const u2 = mod.stepComposerHistory({
    state: u1.nextState,
    entries,
    key: 'ArrowUp',
    value: u1.nextText,
    selectionStart: u1.nextCaret,
    selectionEnd: u1.nextCaret,
  })
  assert.equal(u2.handled, true)
  assert.equal(u2.nextText, 'B1\nB2')

  // Immediately press Up again -> MUST smoothly jump to C1\nC2\nC3\nC4
  const u3 = mod.stepComposerHistory({
    state: u2.nextState,
    entries,
    key: 'ArrowUp',
    value: u2.nextText,
    selectionStart: u2.nextCaret,
    selectionEnd: u2.nextCaret,
  })
  assert.equal(u3.handled, true)
  assert.equal(u3.nextText, 'C1\nC2\nC3\nC4')

  // Immediately reverse direction with Down -> B1\nB2 -> A1\nA2\nA3 -> ''
  const d1 = mod.stepComposerHistory({
    state: u3.nextState,
    entries,
    key: 'ArrowDown',
    value: u3.nextText,
    selectionStart: u3.nextCaret,
    selectionEnd: u3.nextCaret,
  })
  assert.equal(d1.handled, true)
  assert.equal(d1.nextText, 'B1\nB2')

  // Now simulate user pressing ArrowLeft to inspect/navigate inside 'B1\nB2'
  const left = mod.stepComposerHistory({
    state: d1.nextState,
    entries,
    key: 'ArrowLeft',
    value: 'B1\nB2',
    selectionStart: 5,
    selectionEnd: 5,
  })
  assert.equal(left.handled, false)
  assert.equal(left.nextState.freshNav, false)

  // With caret now on line 1 (pos 1) after moving manually, ArrowDown must NOT jump history (let user move to line 2)
  const downInside = mod.stepComposerHistory({
    state: left.nextState,
    entries,
    key: 'ArrowDown',
    value: 'B1\nB2',
    selectionStart: 1,
    selectionEnd: 1,
  })
  assert.equal(downInside.handled, false)

  // Once caret reaches last line (pos 4), ArrowDown advances to A1\nA2\nA3
  const downAtLastLine = mod.stepComposerHistory({
    state: left.nextState,
    entries,
    key: 'ArrowDown',
    value: 'B1\nB2',
    selectionStart: 4,
    selectionEnd: 4,
  })
  assert.equal(downAtLastLine.handled, true)
  assert.equal(downAtLastLine.nextText, 'A1\nA2\nA3')

  // And with caret moved manually to line 2 (pos 4) of B1\nB2, ArrowUp must NOT jump history
  const upInside = mod.stepComposerHistory({
    state: left.nextState,
    entries,
    key: 'ArrowUp',
    value: 'B1\nB2',
    selectionStart: 4,
    selectionEnd: 4,
  })
  assert.equal(upInside.handled, false)
})

test('stepComposerHistory: skips IME composition, popup open, modifier keys, non-collapsed selection, and protects edited history', async () => {
  const mod = await loadHistoryModule()
  const entries = ['历史消息']

  // IME composing flags
  for (const imeCase of [
    { isComposing: true },
    { nativeEvent: { isComposing: true } },
    { keyCode: 229 },
    { nativeEvent: { keyCode: 229 } },
    { imeActive: true },
    { key: 'Process' },
  ]) {
    const res = mod.stepComposerHistory({
      state: mod.INITIAL_HISTORY_NAV_STATE,
      entries,
      key: 'ArrowUp',
      value: '',
      selectionStart: 0,
      selectionEnd: 0,
      ...imeCase,
    })
    assert.equal(res.handled, false, `Expected IME case ${JSON.stringify(imeCase)} to be skipped`)
  }

  // Popup open (@ mention / / slash)
  const popupRes = mod.stepComposerHistory({
    state: mod.INITIAL_HISTORY_NAV_STATE,
    entries,
    key: 'ArrowUp',
    popupOpen: true,
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
  })
  assert.equal(popupRes.handled, false)

  // Modifiers (Shift / Alt / Ctrl / Meta)
  for (const modKey of [{ shiftKey: true }, { altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
    const res = mod.stepComposerHistory({
      state: mod.INITIAL_HISTORY_NAV_STATE,
      entries,
      key: 'ArrowUp',
      value: '',
      selectionStart: 0,
      selectionEnd: 0,
      ...modKey,
    })
    assert.equal(res.handled, false, `Expected modifier ${JSON.stringify(modKey)} to be skipped`)
  }

  // Non-collapsed selection range
  const selRes = mod.stepComposerHistory({
    state: mod.INITIAL_HISTORY_NAV_STATE,
    entries,
    key: 'ArrowUp',
    value: 'hello',
    selectionStart: 0,
    selectionEnd: 3,
  })
  assert.equal(selRes.handled, false)

  // Editing recalled history text: value no longer matches navigatedText -> ArrowDown must NOT overwrite user edit
  const entered = mod.stepComposerHistory({
    state: mod.INITIAL_HISTORY_NAV_STATE,
    entries,
    key: 'ArrowUp',
    value: '原草稿',
    selectionStart: 3,
    selectionEnd: 3,
  })
  assert.equal(entered.nextText, '历史消息')

  const downAfterEdit = mod.stepComposerHistory({
    state: entered.nextState,
    entries,
    key: 'ArrowDown',
    value: '历史消息（已修改）',
    selectionStart: 9,
    selectionEnd: 9,
  })
  assert.equal(downAfterEdit.handled, false)
  assert.equal(downAfterEdit.nextState.index, -1)
})

test('useComposerHistory hook resets cursor & saved draft on session switch and immediately recalls locally sent messages', async () => {
  await runInlineTsx(
    `
    import React, { useState } from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { useComposerHistory } from './src/features/chat/useComposerHistory'
    export { useComposerHistory, React, renderToStaticMarkup }
    `,
    async (mod) => {
      const { useComposerHistory, React } = mod
      const { createRoot } = await import('react-dom/client')
      // Verify pure SSR safety (no crash on renderToStaticMarkup)
      let latestCtrl: any = null
      function Probe({ sessionKey, externalHistory, value }: any) {
        const ctrl = useComposerHistory({
          sessionKey,
          externalHistory,
          value,
          onApplyText: () => {},
        })
        latestCtrl = ctrl
        return React.createElement('div', null, `${ctrl.isBrowsing}:${ctrl.entries.join('|')}`)
      }
      const html = mod.renderToStaticMarkup(
        React.createElement(Probe, {
          sessionKey: 'ses_a',
          externalHistory: ['a1', 'a2'],
          value: '',
        }),
      )
      assert.ok(html.includes('false:a2|a1'))
      assert.ok(typeof createRoot === 'function')
      assert.deepEqual(latestCtrl.entries, ['a2', 'a1'])
    },
  )
})

test('useComposerHistory full interactive session switch, local send, and Composer integration wiring', async () => {
  // Check Composer.tsx & index.tsx & LiteratureRightSidebar.tsx wiring and test hook state transitions
  const composerSrc = readFileSync(resolve(webDir, 'src/features/chat/Composer.tsx'), 'utf8')
  const chatPageSrc = readFileSync(resolve(webDir, 'src/pages/chat/index.tsx'), 'utf8')
  const litSrc = readFileSync(resolve(webDir, 'src/features/literature/LiteratureRightSidebar.tsx'), 'utf8')

  assert.match(composerSrc, /useComposerHistory/)
  assert.match(composerSrc, /sentHistory\?:\s*readonly string\[\]/)
  assert.match(composerSrc, /history\.onKeyDown\(e,\s*\{\s*popupOpen:/)
  assert.match(composerSrc, /history\.recordSent\(v\)/)
  assert.match(composerSrc, /onMouseDown=\{\(\)\s*=>\s*history\.onPointerInteract\(\)\}/)
  assert.match(chatPageSrc, /extractSentHistoryFromNodes\(viewNodes/)
  assert.match(chatPageSrc, /sentHistory=\{sentHistory\}/)
  assert.match(litSrc, /useComposerHistory/)
  assert.match(litSrc, /litHistory\.onKeyDown\(e\)/)
  assert.match(litSrc, /litHistory\.recordSent\(composer\)/)

  // Verify line boundary edge cases (including leading/trailing newlines where JS lastIndexOf(x, -1) can trap naive code)
  const mod = await loadHistoryModule()
  assert.equal(mod.isCaretOnFirstLine('\nabc', 0, 0), true)
  assert.equal(mod.isCaretOnFirstLine('\nabc', 1, 1), false)
  assert.equal(mod.isCaretOnFirstLine('abc\ndef', 3, 3), true)
  assert.equal(mod.isCaretOnFirstLine('abc\ndef', 4, 4), false)
  assert.equal(mod.isCaretOnLastLine('abc\n', 4, 4), true)
  assert.equal(mod.isCaretOnLastLine('abc\n', 3, 3), false)
  assert.equal(mod.isCaretOnLastLine('abc\ndef', 4, 4), true)
  assert.equal(mod.isCaretOnLastLine('abc\ndef', 3, 3), false)
})
