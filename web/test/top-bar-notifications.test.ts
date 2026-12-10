import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  buildDemoReminderFeed,
  buildLiveReminderFeed,
  categoryOfNotification,
  computeArrivalBatch,
  isExtractionItemViewedByTargets,
  isNotificationViewedByTargets,
  isPendingItemViewedByTargets,
  isReportNotificationKind,
  matchingUnreadForViewedTarget,
  mergeReadMaps,
  notificationDismissSpec,
  notificationTargetHash,
  parseHashTarget,
  pruneTimestampMap,
  resolveDesktopArrivalCoordination,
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
  assert.deepEqual(resolveNotificationTarget({ id: 12, kind: 'task_review', ref: 'ses_done_1' }), { page: 'chat', param: 'ses_done_1' })
  assert.deepEqual(resolveNotificationTarget({ id: 2, kind: 'reminder_due', ref: 'doc:projects/demo' }), { page: 'docs', param: 'projects/demo' })
  assert.deepEqual(resolveNotificationTarget({ id: 3, kind: 'reminder_due', ref: 'ses_abc' }), { page: 'chat', param: 'ses_abc' })
  assert.deepEqual(resolveNotificationTarget({ id: 4, kind: 'reminder_due', ref: null }), { page: 'today' })
  assert.deepEqual(resolveNotificationTarget({ id: 5, kind: 'calendar_soon', ref: null }), { page: 'calendar' })
  assert.deepEqual(resolveNotificationTarget({ id: 51, kind: 'calendar_soon', ref: 'doc:calendar/2026-12' }), { page: 'calendar' })
  assert.deepEqual(resolveNotificationTarget({ id: 52, kind: 'todo_due', ref: 'doc:inbox/tasks' }), { page: 'today', param: 'board' })
  assert.deepEqual(resolveNotificationTarget({ id: 6, kind: 'approval_waiting', ref: 'ses_9' }), { page: 'chat', param: 'ses_9' })
  assert.deepEqual(resolveNotificationTarget({ id: 7, kind: 'approval_waiting', ref: null }), { page: 'inbox' })
  assert.deepEqual(resolveNotificationTarget({ id: 8, kind: 'morning_brief', ref: '#/docs/journal/2026/12/2026-12-02' }), {
    page: 'docs',
    param: 'journal/2026/12/2026-12-02',
  })
  assert.deepEqual(resolveNotificationTarget({ id: 9, kind: 'quiet_digest', ref: null }), { page: 'chat', param: 'se_chief' })
  assert.deepEqual(resolveNotificationTarget({ id: 13, kind: 'custom_notice', ref: null }), { page: 'today' })
  assert.deepEqual(resolveNotificationTarget({ id: 14, kind: 'calendar_conflict', ref: null }), { page: 'inbox' })
  assert.deepEqual(resolveNotificationTarget({ id: 15, kind: 'project_escalation', ref: null }), { page: 'chat', param: 'se_chief' })
  assert.deepEqual(resolveNotificationTarget({ id: 16, kind: 'watcher_failed', ref: null }), { page: 'settings', param: 'notifications' })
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
        { id: 'c_todo', sourceId: 'src_1', kind: 'todo', title: '今天提交报销单', confidence: 0.9, evidence: [{ sourceId: 'src_1', externalId: 'e2', quote: '今天下班前' }], payload: { target: { path: 'todo.md', section: 'Today', base_revision: 1 }, line: { text: '提交报销单', prio: 'high' }, why: '紧急' }, status: 'pending', createdAt: 850 },
        { id: 'c_todo_norm', sourceId: 'src_1', kind: 'todo', title: '下周整理笔记', confidence: 0.9, evidence: [], payload: { target: { path: 'todo.md', section: 'Backlog', base_revision: 1 }, line: { text: '整理笔记', prio: 'low', due: '2099-12-31' }, why: '常规' }, status: 'pending', createdAt: 820 },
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

  // Task candidates (L4) and doc_patch candidates (L3 Inbox-only) must be excluded from Bell notifications.
  assert.equal(feed.some((x) => x.id === 'ext:cand:c_task'), false)
  assert.equal(feed.some((x) => x.id === 'ext:cand:c_doc'), false)

  // Todo candidates DO enter notifications: high-priority is marked urgent (L1), normal is non-urgent (L2).
  assert.equal(feed.find((x) => x.id === 'ext:cand:c_todo')?.urgent, true)
  assert.equal(feed.find((x) => x.id === 'ext:cand:c_todo_norm')?.urgent, false)

  // Unread items come before read items, sorted newest first.
  const unreadIds = feed.filter((x) => !x.read).map((x) => x.id)
  const readIds = feed.filter((x) => x.read).map((x) => x.id)
  assert.deepEqual(unreadIds, [
    'ext:acc:a_1:rep:rep_9',
    'rem:rem_1',
    'calsync:cf_1',
    'ext:prop:p_1',
    'notif:10',
    'ext:cand:c_todo',
    'ext:cand:c_todo_norm',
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

test('matchingUnreadForViewedTarget marks notifications read on viewing Chat, Inbox, or Docs without affecting unrelated items', () => {
  const feed = buildLiveReminderFeed({
    notifications: [
      { id: 1, kind: 'task_review', title: '任务已完成', body: '已结束', ref: 'ses_exec_1', priority: 75, createdAt: 1000, readAt: null },
      { id: 2, kind: 'approval_waiting', title: '等待审批', body: '请确认', ref: 'ses_exec_1', priority: 80, createdAt: 1100, readAt: null },
      { id: 3, kind: 'morning_brief', title: '早间简报', body: '今日重点', ref: 'se_chief', priority: 65, createdAt: 1200, readAt: null },
      { id: 4, kind: 'report_handoff', title: '每日日报', body: '点击查看', ref: 'doc:journal/2026/12/2026-12-02', priority: 68, createdAt: 1300, readAt: null },
      { id: 5, kind: 'acceptance_stale', title: '超时未回应', body: '已超时', ref: '#/inbox/acc_stale', priority: 85, createdAt: 1400, readAt: null },
      { id: 6, kind: 'approval_waiting', title: '停止会话确认', body: '请确认停止', ref: 'conf_1', priority: 85, createdAt: 1500, readAt: null },
      { id: 7, kind: 'calendar_conflict', title: '日历冲突', body: '存在冲突', ref: 'doc:calendar/2026-12', priority: 70, createdAt: 1600, readAt: null },
      { id: 8, kind: 'task_review', title: '旧版待验收', body: '点击验收', ref: 'tsk_legacy', priority: 75, createdAt: 1700, readAt: null },
    ],
    triggeredReminders: [
      { id: 'rem_s1', title: '检查构建', body: '跑一下构建', dueAt: 1800, status: 'fired', triggeredAt: 1800, sessionId: 'ses_exec_1' },
    ],
    liveInbox: [
      { sessionId: 'ses_exec_1', agentId: 'claude', requestId: 'rq_1', kind: 'approval', action: 'Run tests', askedAt: 1900, title: '修测试' },
      { sessionId: 'ses_other', agentId: 'codex', requestId: 'rq_2', kind: 'question', action: 'Pick option', askedAt: 1950, title: '其他会话' },
    ],
    extraction: {
      candidates: [
        { id: 'cand_1', sourceId: 'src_1', kind: 'todo', title: '整理待办', confidence: 0.9, evidence: [], payload: {}, status: 'pending', createdAt: 2000 },
      ],
      proposals: [
        { id: 'prop_1', title: '发布版本', goal: '发布', doneWhen: [], target: { mode: 'new' }, message: '', sideEffects: [], risk: 'medium', contentHash: 'h', status: 'pending', createdAt: 2100, updatedAt: 2100 },
      ],
      acceptances: [
        { id: 'acc_exec', cardKind: 'acceptance', status: 'pending', title: '执行会话交付', summary: '已完成', sessionId: 'ses_exec_1', createdAt: 2200, updatedAt: 2200 },
        { id: 'acc_chief', cardKind: 'acceptance', status: 'pending', title: '总管卡片', summary: '待看', sessionId: 'ses_chief_real', createdAt: 2300, updatedAt: 2300 },
      ],
      confirmations: [
        { id: 'conf_1', sessionId: 'ses_exec_1', action: 'agent_stop', reason: 'stuck', dropQueue: false, requestedBy: 'chief', status: 'pending', createdAt: 2400, sessionTitle: '修测试', agentId: 'claude', privacy: 'normal' },
      ],
    },
    calendarConflicts: [
      {
        id: 'cf_1',
        accountId: 'acc_cal',
        provider: 'feishu',
        connectionName: '飞书日历',
        eventId: 'ev_1',
        docPath: 'calendar/2026-12',
        local: { title: '周会', start: '2026-12-03T10:00:00Z', end: '2026-12-03T11:00:00Z' },
        remote: { title: '周会改期', start: '2026-12-03T11:00:00Z', end: '2026-12-03T12:00:00Z' },
        status: 'pending',
        createdAt: 2500,
      },
    ],
    localNotices: [],
    readMap: {},
    t,
  })

  // 1. Viewing execution session `ses_exec_1` clears all notifications for that session (not other sessions or Chief).
  const execMatched = matchingUnreadForViewedTarget(feed, { kind: 'session', sessionId: 'ses_exec_1' })
  assert.deepEqual(
    execMatched.map((x) => x.id).sort(),
    ['ext:acc:acc_exec', 'ext:conf:conf_1', 'inbox:ses_exec_1:rq_1', 'notif:1', 'notif:2', 'rem:rem_s1'],
  )

  // 2. Viewing Chief session clears `se_chief` notices, but does NOT clear unrelated Chief-session acceptances.
  const chiefMatched = matchingUnreadForViewedTarget(feed, { kind: 'session', sessionId: 'ses_chief_real', isChief: true })
  assert.deepEqual(chiefMatched.map((x) => x.id), ['notif:3'])

  // 3. Viewing a pending approval card in Inbox clears BOTH `inbox:ses_exec_1:rq_1` and its `approval_waiting` notice.
  const approvalMatched = matchingUnreadForViewedTarget(feed, {
    kind: 'inbox',
    entries: [{ type: 'pending', sessionId: 'ses_exec_1', requestId: 'rq_1' }],
  })
  assert.deepEqual(approvalMatched.map((x) => x.id).sort(), ['inbox:ses_exec_1:rq_1', 'notif:2'])

  // 4. Viewing an acceptance card (including stale) / proposal / candidate / confirmation / calsync / review in Inbox.
  assert.deepEqual(
    matchingUnreadForViewedTarget(feed, { kind: 'inbox', entries: [{ type: 'acceptance', id: 'acc_stale' }] }).map((x) => x.id),
    ['notif:5'],
  )
  assert.deepEqual(
    matchingUnreadForViewedTarget(feed, { kind: 'inbox', entries: [{ type: 'acceptance', id: 'acc_chief' }] }).map((x) => x.id),
    ['ext:acc:acc_chief'],
  )
  assert.deepEqual(
    matchingUnreadForViewedTarget(feed, { kind: 'inbox', entries: [{ type: 'proposal', id: 'prop_1' }] }).map((x) => x.id),
    ['ext:prop:prop_1'],
  )
  assert.deepEqual(
    matchingUnreadForViewedTarget(feed, { kind: 'inbox', entries: [{ type: 'candidate', id: 'cand_1' }] }).map((x) => x.id),
    ['ext:cand:cand_1'],
  )
  // Duplicate user_notifications for confirmations and calendar conflicts are merged onto one Bell row
  // while preserving `notificationId` so reading clears both server records and OS tags.
  assert.equal(feed.some((x) => x.id === 'notif:6'), false)
  assert.equal(feed.some((x) => x.id === 'notif:7'), false)
  const confItem = feed.find((x) => x.id === 'ext:conf:conf_1')
  const calItem = feed.find((x) => x.id === 'calsync:cf_1')
  assert.equal(confItem?.notificationId, 6)
  assert.equal(calItem?.notificationId, 7)

  const confMatched = matchingUnreadForViewedTarget(feed, { kind: 'inbox', entries: [{ type: 'confirmation', id: 'conf_1' }] })
  assert.deepEqual(confMatched.map((x) => x.id), ['ext:conf:conf_1'])
  assert.ok(notificationDismissSpec(confMatched).keys.includes('notif:6'))

  const calMatched = matchingUnreadForViewedTarget(feed, { kind: 'inbox', entries: [{ type: 'calsync', id: 'cf_1', docPath: 'calendar/2026-12' }] })
  assert.deepEqual(calMatched.map((x) => x.id), ['calsync:cf_1'])
  assert.ok(notificationDismissSpec(calMatched).keys.includes('notif:7'))

  assert.deepEqual(
    matchingUnreadForViewedTarget(feed, { kind: 'inbox', entries: [{ type: 'review', notificationId: 8 }] }).map((x) => x.id),
    ['notif:8'],
  )

  // 5. Viewing a Doc clears report/doc notifications regardless of `.md` suffix.
  const docMatched = matchingUnreadForViewedTarget(feed, { kind: 'doc', docPath: 'journal/2026/12/2026-12-02.md' })
  assert.deepEqual(docMatched.map((x) => x.id), ['notif:4'])

  // 6. Dismiss spec emits all local & Web Push tags + route hashes so OS notifications disappear too.
  const spec = notificationDismissSpec(execMatched)
  assert.ok(spec.keys.includes('inbox:ses_exec_1:rq_1'))
  assert.ok(spec.keys.includes('req:rq_1'))
  assert.ok(spec.keys.includes('acc:acc_exec'))
  assert.ok(spec.keys.includes('notif:1'))
  assert.ok(spec.hashes.includes('#/chat/ses_exec_1'))
  assert.ok(spec.hashes.includes('#/inbox/acc_exec'))
})

test('Today/Calendar viewed targets auto-read relevant notices and foreground viewing suppresses OS pushes', () => {
  const feed = buildLiveReminderFeed({
    notifications: [
      { id: 41, kind: 'todo_due', title: '待办到期', body: '提交预算', ref: null, priority: 70, createdAt: 1000, readAt: null },
      { id: 42, kind: 'reminder_due', title: '一般提醒', body: '喝水', ref: null, priority: 80, createdAt: 1100, readAt: null },
      { id: 43, kind: 'reminder_due', title: '文档提醒', body: '检查方案', ref: 'doc:projects/p1', priority: 80, createdAt: 1150, readAt: null },
      { id: 44, kind: 'calendar_soon', title: '15 分钟后开会', body: '产品评审', ref: null, priority: 85, createdAt: 1200, readAt: null },
    ],
    triggeredReminders: [
      { id: 'rem_today', title: '未关联会话的提醒', body: '站起来走走', dueAt: 1300, status: 'fired', triggeredAt: 1300 },
    ],
    liveInbox: [],
    extraction: { candidates: [], proposals: [], acceptances: [], confirmations: [] },
    calendarConflicts: [],
    localNotices: [],
    readMap: {},
    t,
  })

  assert.deepEqual(
    matchingUnreadForViewedTarget(feed, { kind: 'today' }).map((x) => x.id).sort(),
    ['notif:41', 'notif:42', 'rem:rem_today'],
  )
  assert.deepEqual(
    matchingUnreadForViewedTarget(feed, { kind: 'calendar' }).map((x) => x.id),
    ['notif:44'],
  )

  // Foreground viewing suppression checks before OS notifications fire.
  assert.equal(
    isNotificationViewedByTargets({ id: 44, kind: 'calendar_soon', ref: null }, [{ kind: 'calendar' }]),
    true,
  )
  assert.equal(
    isNotificationViewedByTargets({ id: 44, kind: 'calendar_soon', ref: null }, [{ kind: 'today' }]),
    false,
  )
  assert.equal(
    isNotificationViewedByTargets({ id: 43, kind: 'reminder_due', ref: 'doc:projects/p1' }, [{ kind: 'doc', docPath: 'projects/p1.md' }]),
    true,
  )
  assert.equal(
    isPendingItemViewedByTargets({ sessionId: 'ses_1', requestId: 'rq_1' }, [{ kind: 'session', sessionId: 'ses_1' }]),
    true,
  )
  assert.equal(
    isExtractionItemViewedByTargets({ key: 'ext:acc:a1', kind: 'acceptance', entityId: 'a1' }, [{ kind: 'inbox', entries: [{ type: 'acceptance', id: 'a1' }] }]),
    true,
  )
  assert.equal(
    isExtractionItemViewedByTargets({ key: 'ext:acc:a1', kind: 'acceptance', entityId: 'a1' }, [{ kind: 'today' }]),
    false,
  )
})

test('mergeReadMaps unions local and server read receipts keeping the newest timestamp per key', () => {
  const now = 1_700_000_000_000
  const merged = mergeReadMaps(
    { 'inbox:s1:r1': now - 5_000, 'ext:prop:p1': now - 2_000 },
    { 'inbox:s1:r1': now - 1_000, 'ext:cand:c1': now - 500 },
    now,
  )
  assert.equal(merged['inbox:s1:r1'], now - 1_000)
  assert.equal(merged['ext:prop:p1'], now - 2_000)
  assert.equal(merged['ext:cand:c1'], now - 500)
})

test('resolveDesktopArrivalCoordination keeps top-right bell active on Desktop while preventing double-pop with active menu bar alerts', () => {
  // Web / mobile: no tray bridge -> always show in-app arrival card, never dismiss for tray.
  assert.deepEqual(
    resolveDesktopArrivalCoordination({ hasBridge: false, trayStateLoaded: false, trayActive: false }),
    { suppressInAppArrival: false, dismissAfterTrayHandoff: false },
  )

  // Desktop cold boot before getState() resolves -> defer showing arrival card to prevent 1-frame flash, but keep banner until known.
  assert.deepEqual(
    resolveDesktopArrivalCoordination({ hasBridge: true, trayStateLoaded: false, trayActive: false }),
    { suppressInAppArrival: true, dismissAfterTrayHandoff: false },
  )

  // Desktop with OS menu bar alerts active -> menu bar alert owns popup; suppress in-app arrival card & clear after handoff.
  assert.deepEqual(
    resolveDesktopArrivalCoordination({ hasBridge: true, trayStateLoaded: true, trayActive: true }),
    { suppressInAppArrival: true, dismissAfterTrayHandoff: true },
  )

  // Desktop with OS menu bar alerts off or paused by Desktop Pet -> in-app top-right bell shows arrival card.
  assert.deepEqual(
    resolveDesktopArrivalCoordination({ hasBridge: true, trayStateLoaded: true, trayActive: false }),
    { suppressInAppArrival: false, dismissAfterTrayHandoff: false },
  )

  // Regression guard: Shell must never hide TopBarNotifications on Desktop (`window.aaNative`).
  const shellSrc = readFileSync(fileURLToPath(new URL('../src/shell/Shell.tsx', import.meta.url)), 'utf8')
  assert.doesNotMatch(shellSrc, /showNotifications=\{!isDesktopApp\}/, 'Desktop Shell must render the top-right notification bell')
  assert.match(shellSrc, /<TopBarNotifications[\s\S]*?suppressArrival=\{suppressArrival\}/, 'TopStrip must render TopBarNotifications with coordinated suppressArrival')
})
