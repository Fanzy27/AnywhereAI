/**
 * Regression tests for Todo visual decluttering (2+1 information budget) and site-wide anti-docs-jump routing.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(__dirname, '..')
const srcDir = resolve(webDir, 'src')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'ux-todo-anti-jump-test')
const readSrc = (rel: string) => readFileSync(resolve(srcDir, rel), 'utf8')

async function bundle(code: string) {
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'mod-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents: code, resolveDir: webDir, loader: 'ts' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      logLevel: 'silent',
      external: ['react', 'react-dom', 'lucide-react'],
    })
    return await import(pathToFileURL(outFile).href)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

const bundlePromise = bundle(`
  export * as rowModel from './src/features/todo-launch/todoRowModel.ts'
  export * as preview from './src/features/docs/docQuickPreview.ts'
  export * as board from './src/pages/today/todoBoardModel.ts'
`)

const LABELS = {
  todayText: '今天',
  overdueText: (n: number) => `逾期 ${n} 天`,
}

test('buildTodoRowView enforces 2+1 budget: deduplicates project, omits empty due, and clears done urgency', async () => {
  const { rowModel } = await bundlePromise
  const openHigh = rowModel.buildTodoRowView({
    todo: {
      id: 't1',
      text: 'iOS 上架合规检查：抬升 Xcode SDK 与最低系统版本并补充隐私清单说明文档',
      done: false,
      by: 'agent',
      project: 'AnywhereAI',
      due: '2026-12-08',
      priority: 'high',
      detailDoc: 'projects/anywhere/ios-compliance',
      links: ['projects/anywhere/checklist'],
    },
    today: '2026-12-10',
    lang: 'zh',
    splitSubtitle: true,
    labels: LABELS,
  })
  assert.equal(openHigh.title, 'iOS 上架合规检查')
  assert.equal(openHigh.subtitle, '抬升 Xcode SDK 与最低系统版本并补充隐私清单说明文档')
  assert.equal(openHigh.projectLabel, 'AnywhereAI')
  assert.equal(openHigh.priority, 'high')
  assert.equal(openHigh.overdue, true)
  assert.equal(openHigh.due?.tone, 'overdue')
  assert.equal(openHigh.due?.label, '逾期 2 天')

  // Scoped project context hides redundant project label
  const scoped = rowModel.buildTodoRowView({
    todo: { id: 't2', text: '无截止日期任务', done: false, by: 'human', project: 'AnywhereAI' },
    today: '2026-12-10',
    lang: 'zh',
    hideProject: true,
    labels: LABELS,
  })
  assert.equal(scoped.projectLabel, undefined)
  assert.equal(scoped.due, null)
  assert.equal(scoped.overdue, false)
  assert.equal(scoped.priority, undefined)

  // Done todo clears overdue & priority ring
  const doneView = rowModel.buildTodoRowView({
    todo: { id: 't3', text: '已完成任务', done: true, by: 'human', due: '2026-12-01', priority: 'high' },
    today: '2026-12-10',
    lang: 'zh',
    labels: LABELS,
  })
  assert.equal(doneView.overdue, false)
  assert.equal(doneView.priority, undefined)
  assert.equal(doneView.due?.tone, 'normal')
})

test('docQuickPreview store supports open, stack navigation, dedupe, pop, and close', async () => {
  const { preview } = await bundlePromise
  preview.closeDocQuickPreview()
  let notifications = 0
  const unsub = preview.subscribeDocQuickPreview(() => { notifications += 1 })
  try {
    assert.deepEqual(preview.getDocQuickPreviewState().stack, [])

    preview.openDocQuickPreview({ path: '/projects/alpha/index.md', title: 'Alpha' })
    assert.equal(preview.getDocQuickPreviewState().stack.length, 1)
    assert.equal(preview.getDocQuickPreviewState().stack[0]?.path, 'projects/alpha/index')

    // Re-opening same path dedupes without duplicating history
    preview.openDocQuickPreview({ path: 'projects/alpha/index', title: 'Alpha Duplicate' })
    assert.equal(preview.getDocQuickPreviewState().stack.length, 1)

    // Navigating to a linked doc pushes onto stack
    preview.openDocQuickPreview({ path: 'projects/alpha/spec', title: 'Spec' })
    assert.equal(preview.getDocQuickPreviewState().stack.length, 2)
    assert.equal(preview.getDocQuickPreviewState().stack[1]?.path, 'projects/alpha/spec')

    // Popping returns to parent doc
    preview.popDocQuickPreview()
    assert.equal(preview.getDocQuickPreviewState().stack.length, 1)
    assert.equal(preview.getDocQuickPreviewState().stack[0]?.path, 'projects/alpha/index')

    // Close clears stack
    preview.closeDocQuickPreview()
    assert.deepEqual(preview.getDocQuickPreviewState().stack, [])
    assert.ok(notifications >= 4)
  } finally {
    unsub()
    preview.closeDocQuickPreview()
  }
})

test('TodoBoard defaults to list mode so landing from Today Todo view-all is scannable', async () => {
  const { board } = await bundlePromise
  assert.equal(board.DEFAULT_TODO_BOARD_FILTER.mode, 'list')
  const emptyStorage = { getItem: () => null, setItem: () => {} }
  assert.equal(board.loadTodoBoardFilter(emptyStorage).mode, 'list')
})

test('anti-jump invariants hold across Today, Calendar, Notifications, Chat, and App root', () => {
  const appSrc = readSrc('App.tsx')
  assert.ok(appSrc.includes('DocQuickPreviewHost'), 'App mounts global DocQuickPreviewHost')

  const widgetsSrc = readSrc('widgets/index.tsx')
  assert.equal(widgetsSrc.includes("go('docs', 'inbox/tasks')"), false, 'Today widgets must not jump to docs/inbox/tasks')
  assert.ok(widgetsSrc.includes('openDocQuickPreview'), 'Today doc/project note shortcuts use DocQuickPreview')

  const calSrc = readSrc('pages/calendar/index.tsx')
  assert.equal(calSrc.includes("onDayClick={view === 'week' && !phone ? openDaily"), false, 'Calendar week day header must switch to Day View rather than jumping to Docs')
  assert.ok(calSrc.includes('calendar.openTodayJournal'), 'Calendar day view provides explicit journal button')

  const notifSrc = readSrc('features/notifications/TopBarNotifications.tsx')
  assert.ok(notifSrc.includes('openDocQuickPreview'), 'Notification doc links open in lightweight quick preview')

  const chatRowSrc = readSrc('features/orca-chat/OrcaMessageRow.tsx')
  assert.equal(chatRowSrc.includes("go('docs',"), false, 'Chat message doc links open in lightweight quick preview instead of leaving Chat')

  const ctxBarSrc = readSrc('features/chat/ProjectContextBar.tsx')
  assert.equal(ctxBarSrc.includes("go('docs',"), false, 'ProjectContextBar note pill opens quick preview instead of leaving Chat')

  const phoneCss = readSrc('styles/phone.css')
  assert.equal(phoneCss.includes('margin: 0 -13px -12px -13px'), false, 'Phone CSS must not use legacy negative-margin checkbox hacks')
})

test('layout stability invariants prevent horizontal jitter on todo toggle and vertical jitter on chat tables', () => {
  const todoRowCss = readSrc('features/todo-launch/todo-row.css')
  assert.doesNotMatch(todoRowCss, /\.tr-title\.is-done\s*\{[^}]*font-weight:/, 'toggling done must not change font-weight and shift glyph widths horizontally')
  assert.match(todoRowCss, /\.tr-right\s*\{[^}]*min-width:\s*92px/, 'desktop .tr-right reserves stable width so hiding Start on done never reflows title horizontally')

  const uiCss = readSrc('styles/ui.css')
  assert.doesNotMatch(uiCss, /\.check\.is-prio-(?:high|medium)\s*\{[^}]*border-width:/, 'priority rings must keep uniform border-width to avoid subpixel shift on check')

  const swipeSrc = readSrc('ui/SwipeActionRow.tsx')
  assert.ok(swipeSrc.includes('[role="checkbox"]'), 'SwipeActionRow ignores touchstart on checkboxes so phone taps never nudge row horizontally')

  const todayCss = readSrc('pages/today/today.css')
  assert.match(todayCss, /\.wb-focus-scroll\s*\{[^}]*scrollbar-gutter:\s*stable/, 'Today scroll container reserves stable scrollbar gutter')

  const docsCss = readSrc('pages/docs/docs.css')
  assert.match(docsCss, /\.docs-center\s*\{[^}]*scrollbar-gutter:\s*stable/, 'Docs scroll container reserves stable scrollbar gutter')

  const orcaCss = readSrc('features/orca-chat/orca-chat.css')
  assert.ok(
    orcaCss.includes('.page.chat .cx-assistant-body .md-table-wide:hover')
      && orcaCss.includes('padding-bottom: 0 !important'),
    'Chat wide tables lock padding-bottom across rest/hover/focus to eliminate upstream 5px vertical jitter',
  )

  const extCss = readSrc('features/extraction/extraction.css')
  assert.ok(
    extCss.includes('.ext-acc-md .md-table-wide:hover') && extCss.includes('padding-bottom: 0 !important'),
    'Acceptance wide tables lock padding-bottom across rest/hover/focus',
  )

  const dshCss = readSrc('features/chat/dsh-theme.css')
  assert.ok(
    dshCss.includes('.md-table-wide:hover') && dshCss.includes('padding-bottom: 0 !important'),
    'Global dsh-theme locks .md-table-wide hover/focus padding-bottom against vertical bounce',
  )

  const chatCss = readSrc('pages/chat/chat.css')
  assert.match(chatCss, /\.chat-sessions-scroll\s*\{[^}]*scrollbar-gutter:\s*stable/, 'Chat project/session sidebar reserves stable scrollbar gutter on collapse')
  assert.ok(chatCss.includes('.chat-proj-row-wrap:hover .chat-proj-dir-tag'), 'Plain-directory tag stays hidden during hover actions on collapse')

  assert.match(docsCss, /\.docs-side-tree\s*\{[^}]*scrollbar-gutter:\s*stable/, 'Docs sidebar tree reserves stable scrollbar gutter on folder collapse')

  const wbCss = readSrc('features/inspector/workbench.css')
  assert.match(wbCss, /\.orca-fe-scroll\s*\{[^}]*scrollbar-gutter:\s*stable/, 'Inspector file tree reserves stable scrollbar gutter on folder collapse')
  assert.match(wbCss, /\.aa-botinfo\s*\{[^}]*scrollbar-gutter:\s*stable/, 'Inspector bot/project info reserves stable scrollbar gutter on memory collapse')

  const settingsCss = readSrc('pages/settings/settings.css')
  assert.match(settingsCss, /\.settings-nav\s*\{[^}]*scrollbar-gutter:\s*stable/, 'Settings nav reserves stable scrollbar gutter')
})
