import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'super-agent-queue-ui-test')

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
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-super-queue.tsx' },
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
          },
        },
      ],
    })
    return await import(pathToFileURL(outfile).href) as T
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('QueueDock renders mixed user + automatic messages in FIFO order on Desktop and Mobile; automatic items support cancel & force-send (no edit) and work even when session is idle', async () => {
  const mod = await loadInlineTsx<{
    renderMixed: (lang: 'zh' | 'en', phone: boolean, busy?: boolean) => string
    checkErrorText: (lang: 'zh' | 'en') => string
  }>(`
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider, useT } from './src/lib/i18n'
    import { QueueDock } from './src/features/chat/docks'
    import { errText } from './src/features/live/errors'
    import type { QueuedMsg } from './src/features/chat/useChatRuns'

    const items: QueuedMsg[] = [
      { id: 'q-daily', text: '每日日报 · 2026-12-02：今日推进汇总', origin: { kind: 'automation', source: 'report_handoff:daily_digest' }, cancellable: true },
      { id: 'q-user-1', text: '帮我查一下明天会议', origin: { kind: 'user' }, cancellable: true },
      { id: 'q-rem', text: '下午 3 点架构评审', origin: { kind: 'automation', source: 'wake:reminder_due' }, cancellable: true },
      { id: 'q-rcpt', text: 'Claude 已完成限流补丁', origin: { kind: 'automation', source: 'wake:turn_done' }, cancellable: true },
      { id: 'q-user-2', text: '最后给我一份总结', origin: { kind: 'user' }, cancellable: true },
    ]

    export function renderMixed(lang: 'zh' | 'en', phone: boolean, busy = true): string {
      return renderToStaticMarkup(
        <I18nProvider lang={lang}>
          <div className={phone ? 'page chat chat-phone' : 'page chat'}>
            <QueueDock items={items} canSteer={true} busy={busy} supportsDirectSteer={false} onEdit={() => {}} onRemove={() => {}} onSteer={() => {}} />
          </div>
        </I18nProvider>
      )
    }

    export function checkErrorText(lang: 'zh' | 'en'): string {
      let out = ''
      function Probe() {
        const t = useT()
        out = errText(t, 'E_FORBIDDEN', { code: 'not_cancellable' })
        return null
      }
      renderToStaticMarkup(<I18nProvider lang={lang}><Probe /></I18nProvider>)
      return out
    }
  `)

  for (const phone of [false, true]) {
    const htmlZh = mod.renderMixed('zh', phone, true)
    assert.match(htmlZh, /data-queue-card="true"/, `phone=${phone}: renders QueueDock card`)
    assert.match(htmlZh, />排队消息</, `phone=${phone}: shows queue title`)
    assert.match(htmlZh, />5</, `phone=${phone}: shows total count 5`)

    // Extract each rendered <li> row in order
    const rows = [...htmlZh.matchAll(/<li[^>]*data-queue-item="([^"]+)"[^>]*>[\s\S]*?<\/li>/g)]
    assert.deepEqual(rows.map((m) => m[1]), ['q-daily', 'q-user-1', 'q-rem', 'q-rcpt', 'q-user-2'], `phone=${phone}: strict FIFO display order`)

    // Automatic rows: keep source badges AND expose remove + force-send (no inline edit of truncated previews)
    for (const [idx, expectedBadge] of [[0, '日报'], [2, '提醒'], [3, '回执']] as const) {
      const rowHtml = rows[idx]![0]
      assert.match(rowHtml, /data-queue-cancellable="true"/, `row ${idx} marked cancellable`)
      assert.match(rowHtml, new RegExp(`>${expectedBadge}<`), `row ${idx} shows ${expectedBadge} badge`)
      assert.match(rowHtml, /data-queue-action="remove"/, `row ${idx} exposes cancel/remove button`)
      assert.match(rowHtml, /data-queue-action="interrupt"/, `row ${idx} exposes force-send button`)
      assert.doesNotMatch(rowHtml, /data-queue-action="edit"/, `row ${idx} keeps edit hidden for automatic summaries`)
    }

    // User rows: no auto badge, AND have remove/edit/interrupt buttons
    for (const idx of [1, 4]) {
      const rowHtml = rows[idx]![0]
      assert.match(rowHtml, /data-queue-cancellable="true"/, `row ${idx} marked cancellable`)
      assert.doesNotMatch(rowHtml, /cx-queue-badge/, `user row ${idx} has no auto badge`)
      assert.match(rowHtml, /data-queue-action="remove"/, `user row ${idx} keeps cancel/remove button`)
      assert.match(rowHtml, /data-queue-action="edit"/, `user row ${idx} keeps edit button`)
      assert.match(rowHtml, /data-queue-action="interrupt"/, `user row ${idx} keeps interrupt button`)
    }
  }

  // Idle session with queued items still shows send-now action with non-interrupt wording
  const idleZh = mod.renderMixed('zh', false, false)
  assert.match(idleZh, /aria-label="立即发送"/)
  const idleEn = mod.renderMixed('en', false, false)
  assert.match(idleEn, /aria-label="Send now"/)

  // English labels + structured error translation
  const htmlEn = mod.renderMixed('en', false, true)
  assert.match(htmlEn, />Daily</)
  assert.match(htmlEn, />Reminder</)
  assert.match(htmlEn, />Receipt</)
  assert.match(mod.checkErrorText('zh'), /系统自动排队消息不支持取消或修改/)
  assert.match(mod.checkErrorText('en'), /Automatic queued messages cannot be cancelled or edited/)
})

test('Project Bot QueueDock renders dispatch, receipts, user_turn_report, daily report, reminder, and user messages identically on Desktop & Mobile with cancel & force-send on all items', async () => {
  const mod = await loadInlineTsx<{
    renderProjectBotQueue: (lang: 'zh' | 'en', phone: boolean) => string
  }>(`
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { QueueDock } from './src/features/chat/docks'
    import type { QueuedMsg } from './src/features/chat/useChatRuns'

    const items: QueuedMsg[] = [
      { id: 'pb-disp', text: '[AnywhereAI] 梳理鉴权链路并补单测', origin: { kind: 'automation', source: 'chief' } },
      { id: 'pb-user-1', text: '顺手核一下发布日志格式', origin: { kind: 'user' }, cancellable: true },
      { id: 'pb-rcpt', text: '任务回执（完成）：鉴权单测 12/12 通过', origin: { kind: 'automation', source: 'wake:turn_done' } },
      { id: 'pb-utr', text: '[AnywhereAI] 排查鉴权缓存', origin: { kind: 'automation', source: 'wake:user_turn_report' } },
      { id: 'pb-daily', text: '项目日报 · 2026-12-02：鉴权模块收尾', origin: { kind: 'automation', source: 'report_handoff:daily_digest' } },
      { id: 'pb-rem', text: '确认支付通道证书续期', origin: { kind: 'automation', source: 'wake:reminder_due' } },
      { id: 'pb-stuck', text: '会话「鉴权重构」长时间无活动', origin: { kind: 'automation', source: 'wake:agent_stuck' } },
    ]

    export function renderProjectBotQueue(lang: 'zh' | 'en', phone: boolean): string {
      return renderToStaticMarkup(
        <I18nProvider lang={lang}>
          <div className={phone ? 'page chat chat-phone' : 'page chat'}>
            <QueueDock items={items} canSteer={true} supportsDirectSteer={false} onEdit={() => {}} onRemove={() => {}} onSteer={() => {}} />
          </div>
        </I18nProvider>
      )
    }
  `)

  for (const phone of [false, true]) {
    const html = mod.renderProjectBotQueue('zh', phone)
    assert.match(html, /data-queue-card="true"/)
    assert.match(html, />7</)
    const rows = [...html.matchAll(/<li[^>]*data-queue-item="([^"]+)"[^>]*>[\s\S]*?<\/li>/g)]
    assert.deepEqual(rows.map((m) => m[1]), ['pb-disp', 'pb-user-1', 'pb-rcpt', 'pb-utr', 'pb-daily', 'pb-rem', 'pb-stuck'])

    for (const [idx, badge] of [[0, '管家'], [2, '回执'], [3, '回执'], [4, '日报'], [5, '提醒'], [6, '自动']] as const) {
      const rowHtml = rows[idx]![0]
      assert.match(rowHtml, /data-queue-cancellable="true"/, `phone=${phone} row ${idx}`)
      assert.match(rowHtml, new RegExp(`>${badge}<`), `phone=${phone} row ${idx} badge=${badge}`)
      assert.match(rowHtml, /data-queue-action="remove"/, `phone=${phone} row ${idx} exposes remove`)
      assert.match(rowHtml, /data-queue-action="interrupt"/, `phone=${phone} row ${idx} exposes force-send`)
      assert.doesNotMatch(rowHtml, /data-queue-action="edit"/, `phone=${phone} row ${idx} keeps edit hidden`)
    }

    const userRow = rows[1]![0]
    assert.match(userRow, /data-queue-cancellable="true"/)
    assert.doesNotMatch(userRow, /cx-queue-badge/)
    assert.match(userRow, /data-queue-action="remove"/)
    assert.match(userRow, /data-queue-action="edit"/)
    assert.match(userRow, /data-queue-action="interrupt"/)
  }

  const htmlEn = mod.renderProjectBotQueue('en', false)
  assert.match(htmlEn, />Bot</)
  assert.match(htmlEn, />Receipt</)
  assert.match(htmlEn, />Daily</)
  assert.match(htmlEn, />Reminder</)
  assert.match(htmlEn, />Auto</)
})
