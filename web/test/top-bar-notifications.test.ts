import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildDemoReminderFeed,
  buildLiveReminderFeed,
  categoryOfNotification,
  computeArrivalBatch,
  isReportNotificationKind,
  notificationTargetHash,
  parseHashTarget,
  pruneTimestampMap,
  resolveNotificationTarget,
  type ReminderFeedItem,
  type ReminderSource,
} from '../src/features/notifications/reminderCenterModel.ts'
import type { TFn } from '../src/lib/i18n.tsx'

const t: TFn = (key, vars) => {
  if (!vars) return key
  let out = key
  for (const [k, v] of Object.entries(vars)) out += `:${k}=${v}`
  return out
}

test('resolveNotificationTarget maps server notification kinds and refs to exact in-app routes', () => {
  assert.deepEqual(resolveNotificationTarget({ id: 1, kind: 'task_review', ref: 'tsk_1' }), { page: 'inbox', param: 'rev:1' })
  assert.deepEqual(resolveNotificationTarget({ id: 2, kind: 'reminder_due', ref: 'doc:projects/demo' }), { page: 'docs', param: 'projects/demo' })
  assert.deepEqual(resolveNotificationTarget({ id: 3, kind: 'reminder_due', ref: 'ses_abc' }), { page: 'chat', param: 'ses_abc' })
  assert.deepEqual(resolveNotificationTarget({ id: 4, kind: 'reminder_due', ref: null }), { page: 'today' })
  assert.deepEqual(resolveNotificationTarget({ id: 5, kind: 'calendar_soon', ref: null }), { page: 'calendar' })
  assert.deepEqual(resolveNotificationTarget({ id: 6, kind: 'approval_waiting', ref: 'ses_9' }), { page: 'chat', param: 'ses_9' })
  assert.deepEqual(resolveNotificationTarget({ id: 7, kind: 'approval_waiting', ref: null }), { page: 'inbox' })
  assert.deepEqual(resolveNotificationTarget({ id: 8, kind: 'morning_brief', ref: '#/docs/journal/2026/12/2026-12-02' }), {
    page: 'docs',
    param: 'journal/2026/12/2026-12-02',
  })
  assert.deepEqual(resolveNotificationTarget({ id: 9, kind: 'quiet_digest', ref: null }), { page: 'settings', param: 'notifications' })
  assert.equal(parseHashTarget('https://evil.example/x'), null)
  assert.equal(parseHashTarget('#/unknown/page'), null)
})

test('categoryOfNotification classifies reminder, calendar, approval, blocker, acceptance, and general notices', () => {
  assert.equal(categoryOfNotification('reminder_due'), 'reminder')
  assert.equal(categoryOfNotification('todo_due'), 'reminder')
  assert.equal(categoryOfNotification('calendar_soon'), 'calendar')
  assert.equal(categoryOfNotification('task_review'), 'acceptance')
  assert.equal(categoryOfNotification('approval_waiting'), 'approval')
  assert.equal(categoryOfNotification('agent_stuck'), 'blocker')
  assert.equal(categoryOfNotification('morning_brief'), 'notice')
})

test('buildLiveReminderFeed merges all sources, tracks unread state, and sorts unread newest first', () => {
  const feed = buildLiveReminderFeed({
    notifications: [
      { id: 10, kind: 'reminder_due', title: '提交周报', body: '今天 18:00 前', ref: 'doc:projects/alpha', priority: 80, createdAt: 1000, readAt: null },
      { id: 11, kind: 'morning_brief', title: '早间简报', body: '今日 3 项待办', ref: null, priority: 50, createdAt: 900, readAt: 950 },
    ],
    triggeredReminders: [
      { id: 'rem_1', title: '喝水休息', body: '起身活动 5 分钟', dueAt: 1500, status: 'fired', triggeredAt: 1500, sessionId: 'ses_water' },
    ],
    liveInbox: [
      { sessionId: 'ses_1', agentId: 'claude', requestId: 'rq_1', kind: 'approval', action: 'Run npm test', askedAt: 1200, title: '修复单测' },
    ],
    extraction: {
      candidates: [
        { id: 'c_doc', sourceId: 'src_1', kind: 'doc_patch', title: '更新架构文档', confidence: 0.9, evidence: [{ sourceId: 'src_1', externalId: 'e1', quote: '新增模块说明' }], payload: {}, status: 'pending', createdAt: 800 },
        { id: 'c_task', sourceId: 'src_1', kind: 'task', title: '隐藏任务候选', confidence: 0.9, evidence: [], payload: {}, status: 'pending', createdAt: 2000 },
      ],
      proposals: [
        { id: 'p_1', title: '执行发布脚本', goal: '部署到测试环境', doneWhen: [], target: { mode: 'new' }, message: '', sideEffects: [], risk: 'high', contentHash: 'h', status: 'pending', createdAt: 1100, updatedAt: 1100 },
      ],
      acceptances: [
        {
          id: 'a_1',
          cardKind: 'acceptance',
          status: 'pending',
          title: '登录页改版',
          summary: '已完成',
          ownerName: 'Anywhere',
          replies: [{ id: 'rep_9', by: 'agent', text: '已补充暗色模式截图', createdAt: 1600 }],
          createdAt: 1000,
          updatedAt: 1600,
        },
      ],
      confirmations: [],
    },
    calendarConflicts: [
      {
        id: 'cf_1',
        accountId: 'acc_1',
        provider: 'feishu',
        connectionName: '飞书日历',
        eventId: 'ev_1',
        docPath: 'calendar/2026-12',
        local: { title: '评审会', start: '2026-12-02T14:00:00Z', end: '2026-12-02T15:00:00Z' },
        remote: { title: '评审会（改期）', start: '2026-12-02T15:00:00Z', end: '2026-12-02T16:00:00Z' },
        status: 'pending',
        createdAt: 1300,
      },
    ],
    localNotices: [],
    readMap: { 'inbox:ses_1:rq_1': 1250 },
    t,
  })

  // Task candidates wait on Anywhere (not the user) and must be excluded.
  assert.equal(feed.some((x) => x.id === 'ext:cand:c_task'), false)

  // Unread items come before read items, sorted newest first.
  const unreadIds = feed.filter((x) => !x.read).map((x) => x.id)
  const readIds = feed.filter((x) => x.read).map((x) => x.id)
  assert.deepEqual(unreadIds, [
    'ext:acc:a_1:rep:rep_9',
    'rem:rem_1',
    'calsync:cf_1',
    'ext:prop:p_1',
    'notif:10',
    'ext:cand:c_doc',
  ])
  assert.deepEqual(readIds, ['inbox:ses_1:rq_1', 'notif:11'])

  // Check exact deep links.
  assert.deepEqual(feed.find((x) => x.id === 'rem:rem_1')?.target, { page: 'chat', param: 'ses_water' })
  assert.deepEqual(feed.find((x) => x.id === 'notif:10')?.target, { page: 'docs', param: 'projects/alpha' })
  assert.deepEqual(feed.find((x) => x.id === 'ext:acc:a_1:rep:rep_9')?.target, { page: 'inbox', param: 'a_1' })
  assert.deepEqual(feed.find((x) => x.id === 'inbox:ses_1:rq_1')?.target, { page: 'inbox', param: 'ses_1:rq_1' })
})

test('computeArrivalBatch stays quiet on stale cold-boot items and pops immediately on newly arriving reminders', () => {
  const now = 1_700_000_000_000
  const staleItem: ReminderFeedItem = {
    id: 'notif:1',
    source: 'notification',
    category: 'reminder',
    title: '旧提醒',
    body: '昨天生成的',
    createdAt: now - 3600_000,
    urgent: true,
    read: false,
    target: { page: 'today' },
  }
  const freshItem: ReminderFeedItem = {
    id: 'notif:2',
    source: 'notification',
    category: 'reminder',
    title: '刚到的提醒',
    body: '10 分钟后开会',
    createdAt: now - 2_000,
    urgent: true,
    read: false,
    target: { page: 'calendar' },
  }

  // Cold boot (not yet seeded): old unread item is absorbed silently; no popup blast.
  const boot = computeArrivalBatch({
    items: [staleItem],
    knownIds: new Set(),
    announcedMap: {},
    seededSources: new Set(),
    now,
    mountTime: now,
  })
  assert.equal(boot.arrivals.length, 0)
  assert.equal(boot.nextKnownIds.has('notif:1'), true)

  // After source is seeded: a new unread item arriving triggers the arrival box immediately!
  const seeded = new Set<ReminderSource>(['notification'])
  const arrived = computeArrivalBatch({
    items: [freshItem, staleItem],
    knownIds: boot.nextKnownIds,
    announcedMap: boot.nextAnnouncedMap,
    seededSources: seeded,
    now: now + 5_000,
    mountTime: now,
  })
  assert.deepEqual(arrived.arrivals.map((x) => x.id), ['notif:2'])
  assert.equal(arrived.announcedChanged, true)
  assert.ok(arrived.nextAnnouncedMap['notif:2'])

  // Re-evaluating with same items does not re-trigger the popup.
  const repeat = computeArrivalBatch({
    items: [freshItem, staleItem],
    knownIds: arrived.nextKnownIds,
    announcedMap: arrived.nextAnnouncedMap,
    seededSources: seeded,
    now: now + 8_000,
    mountTime: now,
  })
  assert.equal(repeat.arrivals.length, 0)

  // Reloading while `notif:2` is still unread does not re-pop because it is already in `announcedMap`.
  const reload = computeArrivalBatch({
    items: [freshItem, staleItem],
    knownIds: new Set(),
    announcedMap: arrived.nextAnnouncedMap,
    seededSources: new Set(),
    now: now + 10_000,
    mountTime: now + 10_000,
  })
  assert.equal(reload.arrivals.length, 0)
})

test('buildDemoReminderFeed and pruneTimestampMap handle demo items and bounded read retention', () => {
  const now = Date.parse('2026-12-02T10:00:00Z')
  const demo = buildDemoReminderFeed({
    demoInbox: [
      {
        id: 'in_1',
        kind: 'question',
        urgency: 'blocking',
        title: '确认实验参数',
        why: 'Agent 需要你二选一',
        impact: [],
        external: false,
        reversible: true,
        confidence: 'likely',
        source: { source: 'Claude Code', at: '2026-12-02T09:00:00Z', quote: '请确认 batch size' },
        createdAt: '2026-12-02T09:00:00Z',
        agentId: 'ag_1',
      },
    ],
    localNotices: [
      { id: 'test_1', title: '测试通知', body: '这是一条测试通知', createdAt: now, target: { page: 'settings', param: 'notifications' } },
    ],
    readMap: {},
    t,
  })
  assert.equal(demo.length, 2)
  assert.equal(demo[0]?.id, 'local:test_1')
  assert.equal(demo[1]?.id, 'demo:in_1')
  assert.equal(demo[1]?.meta, 'Claude Code')
  assert.deepEqual(demo[1]?.target, { page: 'inbox', param: 'in_1' })

  const pruned = pruneTimestampMap(
    {
      old: now - 10 * 24 * 60 * 60 * 1000,
      keep1: now - 1000,
      keep2: now - 2000,
      keep3: now - 500,
    },
    now,
    7 * 24 * 60 * 60 * 1000,
    2,
  )
  assert.deepEqual(Object.keys(pruned), ['keep3', 'keep1'])
})

test('daily report notifications resolve exact doc/chat click targets, mark urgent, and catch up once on next-morning app open', () => {
  assert.equal(isReportNotificationKind('report_handoff'), true)
  assert.equal(isReportNotificationKind('daily_digest'), true)
  assert.equal(isReportNotificationKind('morning_brief'), true)
  assert.equal(isReportNotificationKind('reminder_due'), false)

  // Doc-backed daily report opens the exact journal document; chat-only brief falls back to Chief session instead of Settings.
  assert.deepEqual(
    resolveNotificationTarget({ id: 201, kind: 'report_handoff', ref: 'doc:journal/2026/12/2026-12-01' }),
    { page: 'docs', param: 'journal/2026/12/2026-12-01' },
  )
  assert.equal(
    notificationTargetHash({ id: 201, kind: 'report_handoff', ref: 'doc:journal/2026/12/2026-12-01' }),
    '#/docs/journal/2026/12/2026-12-01',
  )
  assert.deepEqual(
    resolveNotificationTarget({ id: 202, kind: 'report_handoff', ref: 'se_chief' }),
    { page: 'chat', param: 'se_chief' },
  )
  assert.equal(
    notificationTargetHash({ id: 202, kind: 'morning_brief', ref: null }),
    '#/chat/se_chief',
  )

  // Simulate last night 23:03 report opened next morning at 09:03 (10 hours later, cold boot before source is seeded):
  const lastNight = Date.parse('2026-12-01T15:03:00Z') // 23:03 CST
  const nextMorning = Date.parse('2026-12-02T01:03:00Z') // 09:03 CST
  const feed = buildLiveReminderFeed({
    notifications: [
      {
        id: 301,
        kind: 'report_handoff',
        title: '每日日报 · 2026-12-01',
        body: '完成日报提醒链路修复与验收',
        ref: 'doc:journal/2026/12/2026-12-01',
        priority: 68,
        createdAt: lastNight,
        readAt: null,
      },
    ],
    triggeredReminders: [],
    liveInbox: [],
    extraction: { candidates: [], proposals: [], acceptances: [], confirmations: [] },
    calendarConflicts: [],
    localNotices: [],
    readMap: {},
    t,
  })

  assert.equal(feed.length, 1)
  assert.equal(feed[0]?.urgent, true, 'daily report notification should receive urgent visual emphasis')
  assert.deepEqual(feed[0]?.target, { page: 'docs', param: 'journal/2026/12/2026-12-01' })

  // Cold boot next morning: unannounced unread report within 24h surfaces ONCE in the arrival notification box!
  const catchup = computeArrivalBatch({
    items: feed,
    knownIds: new Set(),
    announcedMap: {},
    seededSources: new Set(),
    now: nextMorning,
    mountTime: nextMorning,
  })
  assert.deepEqual(catchup.arrivals.map((x) => x.id), ['notif:301'])
  assert.equal(catchup.announcedChanged, true)

  // Subsequent reload does NOT re-pop the same report once recorded in announcedMap.
  const afterReload = computeArrivalBatch({
    items: feed,
    knownIds: new Set(),
    announcedMap: catchup.nextAnnouncedMap,
    seededSources: new Set(),
    now: nextMorning + 60_000,
    mountTime: nextMorning + 60_000,
  })
  assert.equal(afterReload.arrivals.length, 0)
})
