import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import {
  buildLiveReminderFeed,
  categoryOfNotification,
  resolveNotificationTarget,
} from '../src/features/notifications/reminderCenterModel.ts'
import {
  countMobileInboxFilters,
  groupMobileInboxByProject,
  groupMobileInboxByType,
  sortMobileInboxItems,
  splitActiveAndWaitingMobileItems,
  splitFocusItems,
  type MobileInboxCardItem,
} from '../src/pages/inbox/mobileInboxModel.ts'
import {
  ACCEPTANCE_REPLY_TIMEOUT_DEFAULT_HOURS,
  clampAcceptanceReplyTimeoutHours,
} from '../src/pages/settings/quietHours.ts'
import type { Acceptance, ExtractionInboxData } from '../src/lib/api/extraction.ts'
import type { TFn } from '../src/lib/i18n.tsx'

const here = dirname(fileURLToPath(import.meta.url))

const loadBundled = async <T = Record<string, any>>(rel: string): Promise<T> => {
  const out = await build({
    entryPoints: [resolve(here, rel)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const t: TFn = (key, vars) => {
  if (!vars) return key
  let out = key
  for (const [k, v] of Object.entries(vars)) out += `:${k}=${v}`
  return out
}

const makeAcc = (over: Partial<Acceptance> = {}): Acceptance => ({
  id: 'acc_1',
  cardKind: 'acceptance',
  status: 'pending',
  turnState: 'needs_user',
  title: '优化登录页体验',
  summary: '已完成修改并附截图',
  ownerName: '前端管家',
  projectName: 'AnywhereAI',
  createdAt: 10_000,
  updatedAt: 10_000,
  ...over,
})

const emptyExt = (acceptances: Acceptance[]): ExtractionInboxData => ({
  candidates: [],
  proposals: [],
  acceptances,
  confirmations: [],
})

test('parseAcceptance & turn-state helpers preserve server fields and default safely', async () => {
  const extMod = await loadBundled('../src/lib/api/extraction.ts')
  const parsed = extMod.parseAcceptance({
    id: 'acc_9',
    cardKind: 'blocker',
    blockerKind: 'decision',
    status: 'pending',
    turnState: 'waiting_agent',
    userRepliedAt: 20_000,
    staleNotifiedAt: 34_400_000,
    readAt: 20_000,
    title: '选择发布策略',
    actionNeeded: '请选择灰度或全量',
    createdAt: 10_000,
    updatedAt: 20_000,
  })
  assert.ok(parsed)
  assert.equal(parsed.turnState, 'waiting_agent')
  assert.equal(parsed.userRepliedAt, 20_000)
  assert.equal(parsed.staleNotifiedAt, 34_400_000)
  assert.equal(parsed.readAt, 20_000)
  assert.equal(extMod.isAcceptanceWaitingAgent(parsed), true)
  assert.equal(extMod.isAcceptanceActiveForUser(parsed), false)

  const legacy = extMod.parseAcceptance({
    id: 'acc_legacy',
    status: 'pending',
    title: '旧版卡片',
    summary: '无 turnState 字段',
    createdAt: 1000,
  })
  assert.ok(legacy)
  assert.equal(extMod.acceptanceTurnStateOf(legacy), 'needs_user')
  assert.equal(extMod.isAcceptanceActiveForUser(legacy), true)
})

test('user reply drops inbox badge, Home active items, OS notifications, and Reminder Center unread to 0', async () => {
  const [extMod, mapMod, notifyMod] = await Promise.all([
    loadBundled('../src/lib/api/extraction.ts'),
    loadBundled('../src/lib/api/mappers.ts'),
    loadBundled('../src/lib/pendingNotifyPlan.ts'),
  ])

  const activeCard = makeAcc({ id: 'acc_live', turnState: 'needs_user' })
  const waitingCard = makeAcc({
    id: 'acc_live',
    turnState: 'waiting_agent',
    userRepliedAt: 12_000,
    readAt: 12_000,
    updatedAt: 12_000,
    replies: [{ id: 'rep_u1', by: 'user', action: 'reply', text: '请补一下移动端截图', createdAt: 12_000 }],
  })

  // Before user reply: active count = 1, Home inbox = 1, OS notify = 1, Reminder Center unread = 1
  const extBefore = emptyExt([activeCard])
  assert.equal(extMod.extractionPendingCount(extBefore), 1)
  assert.equal(extMod.activeAcceptancesOf(extBefore).length, 1)
  assert.equal(extMod.waitingAcceptancesOf(extBefore).length, 0)
  assert.equal(mapMod.mapLiveInbox([], extBefore).length, 1)
  assert.equal(notifyMod.newExtractionItems({}, extBefore).length, 1)
  const feedBefore = buildLiveReminderFeed({
    notifications: [],
    triggeredReminders: [],
    liveInbox: [],
    extraction: extBefore,
    calendarConflicts: [],
    localNotices: [],
    readMap: {},
    t,
  })
  assert.equal(feedBefore.filter((x) => !x.read).length, 1)

  // After user reply: waiting_agent -> badge = 0, Home = 0, OS notify = 0, Reminder Center = 0
  const extWaiting = emptyExt([waitingCard])
  assert.equal(extMod.extractionPendingCount(extWaiting), 0)
  assert.equal(extMod.activeAcceptancesOf(extWaiting).length, 0)
  assert.equal(extMod.waitingAcceptancesOf(extWaiting).length, 1)
  assert.equal(mapMod.mapLiveInbox([], extWaiting).length, 0)
  assert.equal(notifyMod.newExtractionItems({}, extWaiting).length, 0)
  const feedWaiting = buildLiveReminderFeed({
    notifications: [],
    triggeredReminders: [],
    liveInbox: [],
    extraction: extWaiting,
    calendarConflicts: [],
    localNotices: [],
    readMap: {},
    t,
  })
  assert.equal(feedWaiting.length, 0)
})

test('assistant update re-activates card with fresh unread reminder once and respects server readAt across devices', async () => {
  const [extMod, notifyMod] = await Promise.all([
    loadBundled('../src/lib/api/extraction.ts'),
    loadBundled('../src/lib/pendingNotifyPlan.ts'),
  ])

  const updatedCard = makeAcc({
    id: 'acc_flow',
    turnState: 'needs_user',
    updatedAt: 30_000,
    replies: [
      { id: 'rep_u1', by: 'user', action: 'reply', text: '请补暗色截图', createdAt: 12_000 },
      { id: 'rep_a1', by: 'agent', action: 'reply', text: '已补暗色截图并修复边距', createdAt: 30_000 },
    ],
  })

  const ext = emptyExt([updatedCard])
  assert.equal(extMod.extractionPendingCount(ext), 1)
  const osFirst = notifyMod.newExtractionItems({ 'ext:acc:acc_flow': 10_000 }, ext)
  assert.equal(osFirst.length, 1)
  assert.equal(osFirst[0]?.key, 'ext:acc:acc_flow:rep:rep_a1')
  assert.equal(notifyMod.newExtractionItems({ 'ext:acc:acc_flow': 10_000, 'ext:acc:acc_flow:rep:rep_a1': 30_001 }, ext).length, 0)

  const feedUnread = buildLiveReminderFeed({
    notifications: [],
    triggeredReminders: [],
    liveInbox: [],
    extraction: ext,
    calendarConflicts: [],
    localNotices: [],
    readMap: {},
    t,
  })
  assert.equal(feedUnread.length, 1)
  assert.equal(feedUnread[0]?.read, false)
  assert.equal(feedUnread[0]?.acceptanceId, 'acc_flow')
  assert.deepEqual(feedUnread[0]?.target, { page: 'inbox', param: 'acc_flow' })

  // Cross-device server readAt sync: Device B with empty localStorage readMap sees item as read & suppresses OS notification!
  const readExt = emptyExt([{ ...updatedCard, readAt: 31_000 }])
  assert.equal(notifyMod.newExtractionItems({}, readExt).length, 0)
  const feedReadSynced = buildLiveReminderFeed({
    notifications: [],
    triggeredReminders: [],
    liveInbox: [],
    extraction: readExt,
    calendarConflicts: [],
    localNotices: [],
    readMap: {},
    t,
  })
  assert.equal(feedReadSynced.length, 1)
  assert.equal(feedReadSynced[0]?.read, true)

  // Another assistant update clears readAt and appends rep_a2 -> immediately unread again!
  const updatedAgain = makeAcc({
    id: 'acc_flow',
    turnState: 'needs_user',
    updatedAt: 50_000,
    replies: [
      ...(updatedCard.replies ?? []),
      { id: 'rep_a2', by: 'agent', action: 'reply', text: '又补了一版测试报告', createdAt: 50_000 },
    ],
  })
  const feedSecondUpdate = buildLiveReminderFeed({
    notifications: [],
    triggeredReminders: [],
    liveInbox: [],
    extraction: emptyExt([updatedAgain]),
    calendarConflicts: [],
    localNotices: [],
    readMap: { 'ext:acc:acc_flow:rep:rep_a1': 31_000 },
    t,
  })
  assert.equal(feedSecondUpdate.length, 1)
  assert.equal(feedSecondUpdate[0]?.id, 'ext:acc:acc_flow:rep:rep_a2')
  assert.equal(feedSecondUpdate[0]?.read, false)
})

test('stale_no_reply re-activates inbox badge and emits single clickable server alert without duplicating ext entry', async () => {
  const [extMod, mapMod, notifyMod] = await Promise.all([
    loadBundled('../src/lib/api/extraction.ts'),
    loadBundled('../src/lib/api/mappers.ts'),
    loadBundled('../src/lib/pendingNotifyPlan.ts'),
  ])

  const staleCard = makeAcc({
    id: 'acc_stale',
    turnState: 'stale_no_reply',
    userRepliedAt: 10_000,
    staleNotifiedAt: 10_000 + 4 * 3_600_000,
    updatedAt: 10_000 + 4 * 3_600_000,
  })
  assert.equal(extMod.isAcceptanceStaleNoReply(staleCard), true)
  assert.equal(extMod.isAcceptanceActiveForUser(staleCard), true)
  assert.equal(extMod.extractionPendingCount(emptyExt([staleCard])), 1)
  const home = mapMod.mapLiveInbox([], emptyExt([staleCard]))
  assert.equal(home.length, 1)
  assert.equal(home[0]?.urgency, 'blocking')
  assert.equal(notifyMod.newExtractionItems({}, emptyExt([staleCard])).length, 0)

  const notif = {
    id: 77,
    kind: 'acceptance_stale',
    title: '等待回应超时：优化登录页体验',
    body: '你回复过的这条已超过 4 小时仍无前端管家回应，请点开查看或再次追问。',
    ref: '#/inbox/acc_stale',
    priority: 85,
    createdAt: 10_000 + 4 * 3_600_000,
    readAt: null,
  }
  assert.equal(categoryOfNotification('acceptance_stale'), 'blocker')
  assert.deepEqual(resolveNotificationTarget(notif), { page: 'inbox', param: 'acc_stale' })

  const feed = buildLiveReminderFeed({
    notifications: [notif],
    triggeredReminders: [],
    liveInbox: [],
    extraction: emptyExt([staleCard]),
    calendarConflicts: [],
    localNotices: [],
    readMap: {},
    t,
  })
  assert.equal(feed.length, 1)
  assert.equal(feed[0]?.id, 'notif:77')
  assert.equal(feed[0]?.urgent, true)
  assert.equal(feed[0]?.read, false)
  assert.deepEqual(feed[0]?.target, { page: 'inbox', param: 'acc_stale' })
})

test('mobileInboxModel separates waiting items from active counts & rails across all 4 layouts', () => {
  const items: MobileInboxCardItem[] = [
    {
      key: 'acc:wait_blk',
      group: 'decisions',
      blocking: false,
      batchEligible: false,
      kindLabel: '阻塞·需输入',
      shortTag: '需输入',
      tone: 'muted',
      icon: 'input',
      title: '等待助理回复的阻塞卡',
      projectId: 'p1',
      projectName: 'Alpha',
      ownerName: 'Alpha 管家',
      sourceDisplay: 'Alpha 管家',
      sortTs: 5000,
      waitingAgent: true,
    },
    {
      key: 'acc:stale_rev',
      group: 'acceptances',
      blocking: true,
      batchEligible: false,
      kindLabel: '交付验收',
      shortTag: '验收',
      tone: 'terra',
      icon: 'checkCircle',
      title: '超过 4 小时未回应的验收卡',
      projectId: 'p1',
      projectName: 'Alpha',
      ownerName: 'Alpha 管家',
      sourceDisplay: 'Alpha 管家',
      sortTs: 4000,
      staleNoReply: true,
    },
    {
      key: 'acc:active_rev',
      group: 'acceptances',
      blocking: false,
      batchEligible: false,
      kindLabel: '交付验收',
      shortTag: '验收',
      tone: 'ok',
      icon: 'checkCircle',
      title: '助理刚刚更新的验收卡',
      projectId: 'p2',
      projectName: 'Beta',
      ownerName: 'Beta 管家',
      sourceDisplay: 'Beta 管家',
      sortTs: 3000,
      hasNewAgentReply: true,
    },
  ]

  const counts = countMobileInboxFilters(items)
  assert.equal(counts.all, 2)
  assert.equal(counts.decisions, 0)
  assert.equal(counts.acceptances, 2)
  assert.equal(counts.blocking, 1)
  assert.equal(counts.waiting, 1)

  const { active, waiting } = splitActiveAndWaitingMobileItems(items)
  assert.deepEqual(active.map((x) => x.key), ['acc:stale_rev', 'acc:active_rev'])
  assert.deepEqual(waiting.map((x) => x.key), ['acc:wait_blk'])
  assert.deepEqual(sortMobileInboxItems(items).map((x) => x.key), ['acc:stale_rev', 'acc:active_rev', 'acc:wait_blk'])

  const focus = splitFocusItems(items)
  assert.deepEqual(focus.urgent.map((x) => x.key), ['acc:stale_rev'])
  assert.deepEqual(focus.rest.map((x) => x.key), ['acc:active_rev'])
  assert.deepEqual(focus.waiting.map((x) => x.key), ['acc:wait_blk'])

  const projGroups = groupMobileInboxByProject(active, '其他', '')
  assert.equal(projGroups.length, 2)
  assert.equal(projGroups[0]?.id, 'p1')
  assert.equal(projGroups[0]?.blockingCount, 1)
  assert.deepEqual(projGroups[0]?.items.map((x) => x.key), ['acc:stale_rev'])
  const typeGroups = groupMobileInboxByType(active, {
    decisions: { name: '阻塞', owner: '' },
    acceptances: { name: '验收', owner: '' },
    proposals: { name: '提案', owner: '' },
    candidates: { name: '候选', owner: '' },
  })
  assert.deepEqual(typeGroups.map((g) => g.id), ['acceptances'])
})

test('clampAcceptanceReplyTimeoutHours enforces 1..24h bounds with 4h default', () => {
  assert.equal(ACCEPTANCE_REPLY_TIMEOUT_DEFAULT_HOURS, 4)
  assert.equal(clampAcceptanceReplyTimeoutHours(undefined), 4)
  assert.equal(clampAcceptanceReplyTimeoutHours(NaN), 4)
  assert.equal(clampAcceptanceReplyTimeoutHours(0), 1)
  assert.equal(clampAcceptanceReplyTimeoutHours(-5), 1)
  assert.equal(clampAcceptanceReplyTimeoutHours(1), 1)
  assert.equal(clampAcceptanceReplyTimeoutHours(6.4), 6)
  assert.equal(clampAcceptanceReplyTimeoutHours(24), 24)
  assert.equal(clampAcceptanceReplyTimeoutHours(48), 24)
})
