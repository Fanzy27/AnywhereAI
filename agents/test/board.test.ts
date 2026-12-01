import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BoardInjector, boundBoard, formatProjectBoard, PROJECT_UNREACHABLE_NOTICE, ProjectBoardInjector, UNREACHABLE_NOTICE } from '../src/board.ts'
import type { ProjectBoardInput } from '../src/board.ts'
import type { BoardResult, HubClient, ProjectBoardData } from '../src/hub-client.ts'

const hubOf = (answers: BoardResult[], projectAnswers: BoardResult[] = []): HubClient & { etags: Array<string | undefined>; projectIds: string[] } => {
  const etags: Array<string | undefined> = []
  const projectIds: string[] = []
  return {
    etags,
    projectIds,
    async fetchBoard(_signal, etag) { etags.push(etag); return answers.shift() ?? { kind: 'unreachable', reason: 'empty' } },
    async fetchProjectBoard(projectId) { projectIds.push(projectId); return projectAnswers.shift() ?? { kind: 'unreachable', reason: 'empty' } },
    async nextWake() { return {} },
    async ackWake() {},
    async dailyRun() { return {} },
    async userTimezone() { return undefined },
    openEvents() { throw new Error('unused') },
  }
}

test('boundBoard keeps short text, cuts long text on a line with a marker, within the limit', () => {
  assert.equal(boundBoard('a\r\nb\n', 100), 'a\nb')
  const long = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n')
  const cut = boundBoard(long, 2500)
  assert.ok(Array.from(cut).length <= 2500)
  assert.match(cut, /board truncated/)
  assert.ok(!cut.split('\n').some((l) => l.startsWith('line') && !/x{20}$/.test(l.replace(/ \.\.\..*/, ''))), 'no half lines')
  assert.equal(Array.from(boundBoard('中'.repeat(3000), 2500)).length <= 2500, true)
})

test('injects on first sight and on change, skips unchanged', async () => {
  const injector = new BoardInjector(hubOf([{ kind: 'ok', text: 'A' }, { kind: 'ok', text: 'A' }, { kind: 'ok', text: 'B' }]), 2500)
  assert.deepEqual(await injector.next('s1'), { kind: 'inject', text: 'A', reason: 'changed' })
  assert.deepEqual(await injector.next('s1'), { kind: 'skip', reason: 'unchanged' })
  assert.deepEqual(await injector.next('s1'), { kind: 'inject', text: 'B', reason: 'changed' })
})

test('sessions are independent', async () => {
  const injector = new BoardInjector(hubOf([{ kind: 'ok', text: 'A' }, { kind: 'ok', text: 'A' }]), 2500)
  assert.equal((await injector.next('s1')).kind, 'inject')
  assert.equal((await injector.next('s2')).kind, 'inject')
})

test('ETag is sent back and 304 is a skip', async () => {
  const hub = hubOf([{ kind: 'ok', text: 'A', etag: '"v1"' }, { kind: 'not-modified' }])
  const injector = new BoardInjector(hub, 2500)
  await injector.next('s1')
  assert.deepEqual(await injector.next('s1'), { kind: 'skip', reason: 'not-modified' })
  assert.deepEqual(hub.etags, [undefined, '"v1"'])
})

test('unreachable: one notice per outage, then the board comes back even if unchanged text', async () => {
  const injector = new BoardInjector(hubOf([
    { kind: 'ok', text: 'A' },
    { kind: 'unreachable', reason: 'timeout' },
    { kind: 'unreachable', reason: 'timeout' },
    { kind: 'ok', text: 'A' },
  ]), 2500)
  await injector.next('s1')
  assert.deepEqual(await injector.next('s1'), { kind: 'inject', text: UNREACHABLE_NOTICE, reason: 'unreachable' })
  assert.deepEqual(await injector.next('s1'), { kind: 'skip', reason: 'still-unreachable' })
  assert.deepEqual(await injector.next('s1'), { kind: 'inject', text: 'A', reason: 'changed' })
  assert.ok(!UNREACHABLE_NOTICE.includes('\n'), 'notice is one line')
})

test('formatProjectBoard renders deterministic bounded board text for bound and unbound projects', () => {
  const sample: ProjectBoardData = {
    project: {
      id: 'prj_1',
      name: 'AnywhereAI',
      slug: 'anywhere-ai',
      status: 'active',
      deviceId: 'dev_mbp',
      deviceName: 'MacBook Pro',
      rootPath: '/Users/dev/AnywhereAI',
      docPath: 'projects/anywhere-ai',
      routingHint: '前端优先 Claude Code',
      autonomyMode: 'auto_low_risk',
      statusSummary: '已完成 M1，推进 M2',
      statusMeta: { focus: 'Runtime isolation', blockers: ['等待 review'] },
    },
    deviceOnline: true,
    effectiveTier: 'act',
    agents: [{ id: 'claude', name: 'Claude Code', kind: 'claude-code', state: 'idle' }],
    sessions: [{ id: 'ses_1', agentId: 'claude', title: 'Implement policy', cwd: '/Users/dev/AnywhereAI', state: 'running', pendingCount: 1 }],
    waitingApprovals: [{ sessionId: 'ses_1', requestId: 'req_1', kind: 'approval', title: 'Run tests' }],
    docOverview: { path: 'projects/anywhere-ai', exists: true, openTodos: 3, summary: 'Project M2 overview' },
  }
  const text1 = formatProjectBoard(sample, 2500)
  const text2 = formatProjectBoard(sample, 2500)
  assert.equal(text1, text2, 'formatProjectBoard must be deterministic')
  for (const needle of [
    '[Project Board] AnywhereAI (id=prj_1, slug=anywhere-ai)',
    'MacBook Pro (dev_mbp) [online]',
    'root=/Users/dev/AnywhereAI',
    'doc=projects/anywhere-ai (openTodos=3)',
    'routingHint: 前端优先 Claude Code',
    'statusSummary: 已完成 M1，推进 M2',
    'waitingApprovals (1):',
    'ses_1 req=req_1',
    'Claude Code(claude-code:idle, id=claude)',
    'ses_1 [running pending=1]',
  ]) {
    assert.ok(text1.includes(needle), `missing ${needle}`)
  }
  assert.ok(!text1.includes(' — '), 'no summary suffix when rollingSummary is omitted')

  // Optional compact rollingSummary rendering (<=80 chars, whitespace collapsed, bounded within maxChars)
  const longSummary = '修复登录鉴权竞态条件并补充完整单元测试覆盖，确认所有并发场景、超时重试与边缘用例均已通过验证，接下来准备合并主干分支、同步更新发布说明文档与变更记录，并通知下游验证人员复核上线检查清单。'
  assert.ok(Array.from(longSummary).length > 80)
  const withSummaries: ProjectBoardInput = {
    ...sample,
    sessions: [
      { id: 'ses_1', agentId: 'claude', title: 'Implement policy', cwd: '/Users/dev/AnywhereAI', state: 'running', pendingCount: 1, rollingSummary: '已完成\n  策略校验与单测' },
      { id: 'ses_2', agentId: 'codex', title: 'Long summary', cwd: '/Users/dev/AnywhereAI', state: 'idle', pendingCount: 0, rollingSummary: longSummary },
      { id: 'ses_3', agentId: 'codex', title: 'Empty summary', cwd: null, state: 'idle', pendingCount: 0, rollingSummary: '   \n\t  ' },
    ],
  }
  const summaryBoard = formatProjectBoard(withSummaries, 2500)
  assert.ok(Array.from(summaryBoard).length <= 2500)
  assert.ok(summaryBoard.includes('- ses_1 [running pending=1] claude "Implement policy" cwd=/Users/dev/AnywhereAI — 已完成 策略校验与单测'))
  const ses2Line = summaryBoard.split('\n').find((l) => l.startsWith('- ses_2 '))
  assert.ok(ses2Line, 'missing ses_2 line')
  const ses2Summary = ses2Line!.split(' — ')[1] ?? ''
  assert.ok(ses2Summary.endsWith('…'), 'long rollingSummary must be truncated with ellipsis')
  assert.ok(Array.from(ses2Summary).length <= 80, `rollingSummary exceeded 80 chars: ${Array.from(ses2Summary).length}`)
  const ses3Line = summaryBoard.split('\n').find((l) => l.startsWith('- ses_3 '))
  assert.ok(ses3Line && !ses3Line.includes(' — '), 'whitespace-only rollingSummary must be omitted')

  const unboundText = formatProjectBoard({
    ...sample,
    project: { ...sample.project, docPath: null, statusSummary: '', routingHint: '', statusMeta: {} },
    waitingApprovals: [],
    agents: [],
    sessions: [],
    docOverview: { path: null, exists: false },
  }, 500)
  assert.ok(Array.from(unboundText).length <= 500)
  assert.match(unboundText, /unbound: edit inbox\/tasks with @project/)
  const boundedUnbound = formatProjectBoard({
    ...sample,
    project: { ...sample.project, docPath: null },
  }, 200)
  assert.ok(Array.from(boundedUnbound).length <= 200)
})

test('ProjectBoardInjector deduplicates by hash and emits one notice per outage', async () => {
  const hub = hubOf([], [
    { kind: 'ok', text: 'P1' },
    { kind: 'ok', text: 'P1' },
    { kind: 'unreachable', reason: 'HTTP 503' },
    { kind: 'unreachable', reason: 'HTTP 503' },
    { kind: 'ok', text: 'P1' },
  ])
  const injector = new ProjectBoardInjector(hub, 2500)
  assert.deepEqual(await injector.next('pbot-s1', 'prj_1'), { kind: 'inject', text: 'P1', reason: 'changed' })
  assert.deepEqual(await injector.next('pbot-s1', 'prj_1'), { kind: 'skip', reason: 'unchanged' })
  assert.deepEqual(await injector.next('pbot-s1', 'prj_1'), { kind: 'inject', text: PROJECT_UNREACHABLE_NOTICE, reason: 'unreachable' })
  assert.deepEqual(await injector.next('pbot-s1', 'prj_1'), { kind: 'skip', reason: 'still-unreachable' })
  assert.deepEqual(await injector.next('pbot-s1', 'prj_1'), { kind: 'inject', text: 'P1', reason: 'changed' })
  assert.deepEqual(hub.projectIds, ['prj_1', 'prj_1', 'prj_1', 'prj_1', 'prj_1'])
})
