import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

async function loadBundle() {
  const out = await build({
    stdin: {
      contents: `
        export * as tokenUsage from './src/lib/api/tokenUsage.ts'
        export * as botRules from './src/lib/api/builtinBotRules.ts'
        export { phoneLargeTitle } from './src/shell/phone.ts'
        export { buildCommandItems } from './src/features/command/commandModel.ts'
        export { isMonitorAgent, isReporterAgent } from './src/features/chat/botUi.ts'
        export { default as zhSettings } from './src/i18n/zh/settings.ts'
        export { default as enSettings } from './src/i18n/en/settings.ts'
      `,
      resolveDir: webRoot,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<{
    tokenUsage: typeof import('../src/lib/api/tokenUsage.ts')
    botRules: typeof import('../src/lib/api/builtinBotRules.ts')
    phoneLargeTitle: typeof import('../src/shell/phone.ts').phoneLargeTitle
    buildCommandItems: typeof import('../src/features/command/commandModel.ts').buildCommandItems
    isMonitorAgent: typeof import('../src/features/chat/botUi.ts').isMonitorAgent
    isReporterAgent: typeof import('../src/features/chat/botUi.ts').isReporterAgent
    zhSettings: Record<string, string>
    enSettings: Record<string, string>
  }>
}

test('tokenUsage helpers format counts, compute shares/cache hits, and build consistent demo reports', async () => {
  const { tokenUsage } = await loadBundle()

  assert.equal(tokenUsage.formatTokenCount(0), '0')
  assert.equal(tokenUsage.formatTokenCount(850), '850')
  assert.equal(tokenUsage.formatTokenCount(12_400), '12.4k')
  assert.equal(tokenUsage.formatTokenCount(234_500), '235k')
  assert.equal(tokenUsage.formatTokenCount(1_250_000), '1.25M')
  assert.equal(tokenUsage.formatTokenCount(12_400_000), '12.4M')
  assert.equal(tokenUsage.formatExactTokens(123456), '123,456')

  assert.equal(tokenUsage.sharePercent(300, 1000), 30)
  assert.equal(tokenUsage.sharePercent(0, 0), 0)
  assert.equal(tokenUsage.cacheHitPercent({ input: 1000, cacheRead: 650 }), 65)
  assert.equal(tokenUsage.niceAxisMax(0), 1000)
  assert.ok(tokenUsage.niceAxisMax(180_000) >= 180_000)
  assert.equal(tokenUsage.shortDateLabel('2026-12-04'), '12-04')

  for (const days of [7, 14, 30, 90] as const) {
    const demo = tokenUsage.buildDemoTokenUsage(days)
    assert.equal(demo.days, days)
    assert.equal(demo.daily.length, days)
    assert.equal(demo.today.date, demo.daily[days - 1]!.date)
    assert.equal(
      demo.totals.system.total + demo.totals.workAgents.total,
      demo.totals.total.total,
    )
    for (const day of demo.daily) {
      assert.equal(day.system.total + day.workAgents.total, day.total.total)
    }
    assert.equal(tokenUsage.valueForScope(demo.totals, 'system').total, demo.totals.system.total)
    assert.equal(tokenUsage.valueForScope(demo.totals, 'work_agent').total, demo.totals.workAgents.total)
    assert.equal(tokenUsage.valueForScope(demo.totals, 'all').total, demo.totals.total.total)
  }
})

test('builtinBotRules active state helper and built-in bot detectors behave accurately', async () => {
  const { botRules, isMonitorAgent, isReporterAgent } = await loadBundle()

  assert.equal(botRules.isBuiltinBotRuleActive(null), false)
  assert.equal(botRules.isBuiltinBotRuleActive(botRules.defaultBuiltinBotRule('monitor')), false)
  assert.equal(
    botRules.isBuiltinBotRuleActive({ botKey: 'monitor', enabled: true, prompt: '   ', updatedAt: 1, updatedBy: 'u' }),
    false,
  )
  assert.equal(
    botRules.isBuiltinBotRuleActive({ botKey: 'monitor', enabled: false, prompt: 'keep invoices', updatedAt: 1, updatedBy: 'u' }),
    false,
  )
  assert.equal(
    botRules.isBuiltinBotRuleActive({ botKey: 'reporter', enabled: true, prompt: 'bullet points', updatedAt: 1, updatedBy: 'u' }),
    true,
  )

  assert.equal(isMonitorAgent({ id: 'ag_monitor', kind: 'server-bot', name: '信息源Bot' }), true)
  assert.equal(isReporterAgent({ id: 'ag_reporter', kind: 'server-bot', name: '简报Bot' }), true)
  assert.equal(isMonitorAgent({ id: 'ag_custom', kind: 'server-bot', name: '财务助手' }), false)
})

test('settings tokens route integrates with phone large title and Cmd+K command palette', async () => {
  const { phoneLargeTitle, buildCommandItems, zhSettings } = await loadBundle()

  assert.equal(phoneLargeTitle('settings', 'tokens'), 'settings.sec.tokens')

  const t = (key: string, vars?: Record<string, string | number>) => {
    const raw = zhSettings[key] ?? key
    if (!vars) return raw
    return raw.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? `{${k}}`))
  }
  for (const query of ['token', '消耗', 'usage']) {
    const res = buildCommandItems({
      query,
      t,
      lang: 'zh',
      agents: [],
      sessions: [],
      docs: [],
      documentBodies: {},
      todos: [],
      events: [],
      sources: [],
      live: true,
      resolvedTheme: 'light',
    })
    const hit = res.items.find((i) => i.id === 'nav:settings:tokens')
    assert.ok(hit, `expected nav:settings:tokens for query "${query}"`)
    assert.deepEqual(hit.exec, { kind: 'nav', page: 'settings', param: 'tokens' })
  }
})
