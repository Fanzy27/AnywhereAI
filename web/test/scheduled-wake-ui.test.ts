import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'scheduled-wake-ui-test')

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
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-sched-wake-ui.tsx' },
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
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: resolve(args.resolveDir, args.path.replace(/\?raw$/, '')), namespace: 'raw-md' }))
            b.onLoad({ filter: /.*/, namespace: 'raw-md' }, (args) => ({ contents: `export default ${JSON.stringify(readFileSync(args.path, 'utf8'))}`, loader: 'js' }))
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

test('Web schedule formatting, watcher status tones, QueueDock badges for custom_rule/watcher, and built-in scheduled-wake skill registration', async () => {
  const mod = await loadInlineTsx<{
    checkSummaries: (lang: 'zh' | 'en') => Record<string, string>
    renderQueue: (lang: 'zh' | 'en') => string
    checkSkill: () => { ids: string[]; matchedId: string | null; rest: string; zhHasWatcher: boolean; enHasWatcher: boolean }
  }>(`
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider, useT } from './src/lib/i18n'
    import { formatScheduleConditionSummary, watcherStatusTone } from './src/pages/settings/Notifications'
    import { QueueDock } from './src/features/chat/docks'
    import { SKILLS, matchSkill } from './src/lib/skills'
    import type { QueuedMsg } from './src/features/chat/useChatRuns'

    export function checkSummaries(lang: 'zh' | 'en') {
      const out: Record<string, string> = {}
      function Probe() {
        const t = useT()
        out.every15m = formatScheduleConditionSummary({ everyMinutes: 15, repeat: 'interval' }, t)
        out.every2h = formatScheduleConditionSummary({ everyMinutes: 120, repeat: 'interval' }, t)
        out.daily = formatScheduleConditionSummary({ time: '09:30', repeat: 'daily' }, t)
        out.cron = formatScheduleConditionSummary({ cron: '*/10 * * * *' }, t)
        out.toneWoke = String(watcherStatusTone('woke'))
        out.toneBlocked = String(watcherStatusTone('policy_blocked'))
        out.tonePaused = String(watcherStatusTone('paused_auto'))
        return null
      }
      renderToStaticMarkup(<I18nProvider lang={lang}><Probe /></I18nProvider>)
      return out
    }

    export function renderQueue(lang: 'zh' | 'en') {
      const items: QueuedMsg[] = [
        { id: 'q-sched', text: '每2小时喝水提醒', origin: { kind: 'automation', source: 'wake:custom_rule' } },
        { id: 'q-watch', text: '上海→东京机票跌破 ¥1800', origin: { kind: 'automation', source: 'wake:watcher_triggered' } },
        { id: 'q-user', text: '顺便看下酒店价格', origin: { kind: 'user' }, cancellable: true },
      ]
      return renderToStaticMarkup(
        <I18nProvider lang={lang}>
          <QueueDock items={items} canSteer={true} supportsDirectSteer={false} onEdit={() => {}} onRemove={() => {}} onSteer={() => {}} />
        </I18nProvider>
      )
    }

    export function checkSkill() {
      const m = matchSkill('/scheduled-wake 帮我每2小时提醒喝水')
      const sk = SKILLS.find((s) => s.id === 'scheduled-wake')
      return {
        ids: SKILLS.map((s) => s.id),
        matchedId: m?.skill.id ?? null,
        rest: m?.rest ?? '',
        zhHasWatcher: Boolean(sk?.body.zh.includes('watcher')),
        enHasWatcher: Boolean(sk?.body.en.includes('watcher')),
      }
    }
  `)

  const zh = mod.checkSummaries('zh')
  assert.equal(zh.every15m, '每隔 15 分钟')
  assert.equal(zh.every2h, '每隔 2 小时')
  assert.equal(zh.daily, '每天 09:30')
  assert.equal(zh.cron, 'Cron */10 * * * *')
  assert.equal(zh.toneWoke, 'ok')
  assert.equal(zh.toneBlocked, 'danger')
  assert.equal(zh.tonePaused, 'danger')

  const en = mod.checkSummaries('en')
  assert.equal(en.every15m, 'Every 15 min')
  assert.equal(en.every2h, 'Every 2 hr')
  assert.equal(en.daily, 'Daily at 09:30')

  const qZh = mod.renderQueue('zh')
  assert.match(qZh, /data-queue-item="q-sched"[\s\S]*?>提醒<[\s\S]*?每2小时喝水提醒/)
  assert.match(qZh, /data-queue-item="q-watch"[\s\S]*?>监控<[\s\S]*?上海→东京机票跌破/)
  const qRows = [...qZh.matchAll(/<li[^>]*data-queue-item="([^"]+)"[^>]*>[\s\S]*?<\/li>/g)]
  assert.match(qRows[0]![0], /data-queue-action="remove"/)
  assert.match(qRows[0]![0], /data-queue-action="interrupt"/)
  assert.doesNotMatch(qRows[0]![0], /data-queue-action="edit"/)
  assert.match(qRows[1]![0], /data-queue-action="remove"/)
  assert.match(qRows[1]![0], /data-queue-action="interrupt"/)
  assert.doesNotMatch(qRows[1]![0], /data-queue-action="edit"/)
  assert.match(qRows[2]![0], /data-queue-action="remove"/)
  assert.match(qRows[2]![0], /data-queue-action="edit"/)
  assert.match(qRows[2]![0], /data-queue-action="interrupt"/)

  const qEn = mod.renderQueue('en')
  assert.match(qEn, />Reminder</)
  assert.match(qEn, />Watch</)

  const sk = mod.checkSkill()
  assert.ok(sk.ids.includes('scheduled-wake'))
  assert.equal(sk.matchedId, 'scheduled-wake')
  assert.equal(sk.rest, '帮我每2小时提醒喝水')
  assert.equal(sk.zhHasWatcher, true)
  assert.equal(sk.enHasWatcher, true)
})
