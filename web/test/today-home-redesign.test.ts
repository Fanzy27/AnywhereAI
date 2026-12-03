import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PACKS } from '../../packages/docs/src/presets/index.ts'
import { parseWorkbench, defaultWorkbenchText, defaultMobileWorkbenchText } from '../../packages/docs/src/workbenchDoc.ts'
import { HOME_CAPS, HOME_RETIRED_WIDGETS, buildWeekStrip, clampHomeLimit, classifyHomeCards, isGenericWeekDueQuery, truncateLines } from '../src/pages/today/todayModel.ts'
import zhToday from '../src/i18n/zh/today.ts'
import enToday from '../src/i18n/en/today.ts'

test('all 4 starter packs (zh/en) and default workbench docs exclude agents and weekly_digest', () => {
  for (const pack of PACKS) {
    for (const lang of ['zh', 'en'] as const) {
      const parsed = parseWorkbench(pack.home[lang])
      assert.deepEqual(parsed.errors, [], `${pack.id}/${lang} has no workbench errors`)
      const widgetIds = [...parsed.layout.main, ...parsed.layout.side]
        .flatMap((c) => c.blocks)
        .filter((b) => b.kind === 'widget')
        .map((b) => b.id)
      assert.equal(widgetIds.includes('agents'), false, `${pack.id}/${lang} excludes agents`)
      assert.equal(widgetIds.includes('weekly_digest'), false, `${pack.id}/${lang} excludes weekly_digest`)
      assert.equal(widgetIds.includes('calendar'), false, `${pack.id}/${lang} excludes calendar`)
    }
  }
  for (const lang of ['zh', 'en'] as const) {
    for (const text of [defaultWorkbenchText(lang), defaultMobileWorkbenchText(lang)]) {
      const parsed = parseWorkbench(text)
      assert.deepEqual(parsed.errors, [])
      const ids = [...parsed.layout.main, ...parsed.layout.side]
        .flatMap((c) => c.blocks)
        .filter((b) => b.kind === 'widget')
        .map((b) => b.id)
      assert.equal(ids.includes('agents'), false)
      assert.equal(ids.includes('weekly_digest'), false)
    }
  }
})

test('classifyHomeCards strips retired widgets and redundant generic week-due queries from legacy system/home docs', () => {
  const legacyDoc = [
    '---',
    'type: workbench',
    'created: 2026-11-18',
    '---',
    '# Home',
    '## main',
    '### 今日日程',
    '```widget',
    'schedule {days: 2}',
    '```',
    '### 待办',
    '```widget',
    'todos {limit: 10}',
    '```',
    '### 本周截止',
    '```query',
    'tasks due=week',
    '```',
    '### 课题待办',
    '```query',
    'tasks project=first-paper due=week',
    '```',
    '### 项目推进',
    '```widget',
    'projects {limit: 6}',
    '```',
    '## side',
    '### 需要你',
    '```widget',
    'inbox',
    '```',
    '### Agent 状态',
    '```widget',
    'agents',
    '```',
    '### 本周沉淀与信源',
    '```widget',
    'weekly_digest',
    '```',
    '### 日历',
    '```widget',
    'calendar',
    '```',
  ].join('\n')

  const parsed = parseWorkbench(legacyDoc)
  assert.deepEqual(parsed.errors, [], 'legacy doc still parses with zero validation errors')
  const classified = classifyHomeCards(parsed.layout, 'zh', '其他')
  assert.ok(classified.scheduleCard, 'schedule card extracted')
  assert.ok(classified.todosCard, 'todos card extracted')
  assert.equal(classified.hasInboxCard, true, 'inbox card detected')
  assert.equal(classified.errorCards.length, 0)
  // Retired widgets & redundant generic `tasks due=week` are omitted; custom project query + projects remain
  assert.deepEqual(
    classified.secondaryTabs.map((t) => t.label),
    ['课题待办', '项目推进'],
  )
  assert.equal(HOME_RETIRED_WIDGETS.has('agents'), true)
  assert.equal(HOME_RETIRED_WIDGETS.has('weekly_digest'), true)
  assert.equal(HOME_RETIRED_WIDGETS.has('calendar'), true)
})

test('isGenericWeekDueQuery only matches generic due=week queries, preserving project-scoped queries', () => {
  assert.equal(isGenericWeekDueQuery('tasks due=week'), true)
  assert.equal(isGenericWeekDueQuery('tasks done=false due=week'), true)
  assert.equal(isGenericWeekDueQuery('tasks project=论文A due=week'), false)
  assert.equal(isGenericWeekDueQuery('tasks by=agent due=week'), false)
  assert.equal(isGenericWeekDueQuery('tasks due=today'), false)
})

test('clampHomeLimit and truncateLines enforce strict desktop & phone item caps', () => {
  assert.equal(clampHomeLimit(10, HOME_CAPS.desktop.todos), 5)
  assert.equal(clampHomeLimit(10, HOME_CAPS.phone.todos), 4)
  assert.equal(clampHomeLimit(2, HOME_CAPS.desktop.todos), 2)
  assert.equal(clampHomeLimit(6, HOME_CAPS.desktop.secondary), 3)
  assert.equal(clampHomeLimit(6, HOME_CAPS.phone.secondary), 3)
  assert.equal(HOME_CAPS.phone.schedule, 3)
  assert.equal(HOME_CAPS.desktop.schedule, 4)

  const tenLines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n')
  const desk = truncateLines(tenLines, HOME_CAPS.desktop.embedLines)
  assert.equal(desk.truncated, true)
  assert.equal(desk.text.split('\n').length, HOME_CAPS.desktop.embedLines)

  const mob = truncateLines(tenLines, HOME_CAPS.phone.embedLines)
  assert.equal(mob.truncated, true)
  assert.equal(mob.text.split('\n').length, HOME_CAPS.phone.embedLines)

  const short = truncateLines('a\nb', HOME_CAPS.phone.embedLines)
  assert.equal(short.truncated, false)
  assert.equal(short.text, 'a\nb')
})

test('buildWeekStrip builds a 7-day Mon-Sun week anchored on today with event indicators', () => {
  // 2026-12-04 is a Friday
  const anchor = new Date(2026, 11, 4, 10, 0, 0)
  const days = buildWeekStrip(anchor, new Set(['2026-12-01', '2026-12-04']), 'zh')
  assert.equal(days.length, 7)
  assert.equal(days[0].iso, '2026-11-30')
  assert.equal(days[0].weekday, '一')
  assert.equal(days[4].iso, '2026-12-04')
  assert.equal(days[4].isToday, true)
  assert.equal(days[4].hasEvents, true)
  assert.equal(days[1].hasEvents, true)
  assert.equal(days[2].hasEvents, false)
  assert.equal(days[6].iso, '2026-12-06')
  assert.equal(days[6].weekday, '日')
})

test('today page source uses desktop Scheme A focus stream and phone Scheme C segmented control with caps', () => {
  const src = readFileSync(new URL('../src/pages/today/index.tsx', import.meta.url), 'utf8')
  assert.ok(src.includes('wb-focus-shell'), 'desktop single-column focus shell')
  assert.ok(src.includes('wb-tabs-bar'), 'desktop bottom tabbed workspace')
  assert.ok(src.includes('wb-phone-seg'), 'phone segmented control')
  assert.ok(src.includes('HOME_CAPS.phone') && src.includes('HOME_CAPS.desktop'), 'enforces hard caps')
  assert.equal(src.includes("id: 'calendar' as const"), false, 'does not force-append calendar card')
})

test('today zh/en i18n keys remain symmetric', () => {
  const zhKeys = Object.keys(zhToday).sort()
  const enKeys = Object.keys(enToday).sort()
  assert.deepEqual(zhKeys, enKeys)
})
