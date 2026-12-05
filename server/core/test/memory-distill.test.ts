import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  VAULT_ATLAS_START,
  VAULT_ATLAS_END,
  MEMORY_PATH,
  renderBotMemoryDoc,
  renderBotOrgDoc,
} from '@anywhereai/docs'
import { makeEnv } from './helpers.ts'
import { commit, syncMemoryAtlas, buildBotMemoryContext, getDoc } from '../src/docs/index.ts'
import { buildVaultOverview } from '../src/extract/structure.ts'
import {
  NightlyMemoryDistiller,
  applyMemoryChangesToDoc,
  isTrivialUserTurn,
  looksLikeMemorySecret,
  pruneExpiredMemoryLines,
} from '../src/digest/memory-distill.ts'
import { localDayStart } from '../src/digest/daily.ts'

test('slim Vault Atlas & vaultOverview omit inbox/tasks/* and project todo-detail docs while keeping structural subdocs', async () => {
  const env = await makeEnv()
  try {
    const deps = { db: env.db }
    const write = async (path: string, body: string) => {
      const r = await commit({ session: 'ui', source: 'human', lang: 'zh', writes: [{ path, body }], deletes: [], docScope: [] }, deps)
      assert.equal(r.ok, true, JSON.stringify(r))
    }

    await write('projects/alpha', [
      '---',
      'type: project',
      'created: 2026-12-01',
      'status: 进行中',
      'summary: 核心任务调度与文档平台',
      '---',
      '# Alpha 平台',
      '',
      '## 目标',
      '稳定运行个人助手平台。',
      '',
      '## 下一步',
      '1. 完成发布与部署。',
      '',
      '## 待办',
      '- [ ] 修推送提醒 [[projects/alpha/todo-td1234|详情]] @prio(high)',
      '',
      '## 近期日志',
      '- 2026-12-01 启动。',
    ].join('\n'))

    await write('projects/alpha/config', [
      '---',
      'type: project-config',
      'created: 2026-12-01',
      'project: alpha',
      '---',
      '# Alpha · 项目配置',
      '',
      '## 路由指引',
      '- 默认走主模型。',
    ].join('\n'))

    await write('projects/alpha/architecture-note', [
      '---',
      'type: note',
      'created: 2026-12-01',
      'summary: 核心架构选型说明',
      '---',
      '# 架构笔记',
      '',
      '## 核心结论',
      '- 分层清晰。',
    ].join('\n'))

    await write('projects/alpha/todo-td1234', [
      '---',
      'type: note',
      'created: 2026-12-01',
      'summary: 修推送提醒的待办详情',
      '---',
      '# 修推送提醒',
      '',
      '> 所属待办清单：[[projects/alpha]] · 项目：alpha · 优先级：高',
      '',
      '## 背景与说明',
      '推送漏发。',
      '',
      '## 验收条件',
      '- 正常推送。',
    ].join('\n'))

    await write('projects/alpha/ask-side-question', [
      '---',
      'type: note',
      'created: 2026-12-02',
      'summary: 旁路提问待办详情',
      '---',
      '# 旁路提问',
      '',
      '> 所属待办清单：[[projects/alpha]] · 项目：alpha · 优先级：高',
      '',
      '## 背景与说明',
      '需要真旁路。',
    ].join('\n'))

    await write('inbox/tasks', [
      '---',
      'type: tasks',
      'created: 2026-12-01',
      '---',
      '# 待办',
      '',
      '## 待办',
      '- [ ] 订北京机票 [[inbox/tasks/flight-td9999|详情]] @due(2026-12-10)',
    ].join('\n'))

    await write('inbox/tasks/flight-td9999', [
      '---',
      'type: note',
      'created: 2026-12-01',
      'summary: 12 月往返机票详情',
      '---',
      '# 订北京机票',
      '',
      '## 背景与说明',
      '四段航程。',
    ].join('\n'))

    await write('inbox/task-details/hotel-td8888', [
      '---',
      'type: note',
      'created: 2026-12-01',
      'summary: 酒店预订详情',
      '---',
      '# 订酒店',
      '',
      '## 背景与说明',
      '靠近考场。',
    ].join('\n'))

    await write('projects/alpha/tasks/clean-sub', [
      '---',
      'type: note',
      'created: 2026-12-01',
      'summary: 新版任务子目录详情',
      '---',
      '# 新版任务子目录详情',
      '',
      '## 背景与说明',
      '放在 projects/alpha/tasks/ 下。',
    ].join('\n'))

    const synced = await syncMemoryAtlas(deps, { createIfMissing: true })
    assert.equal(synced.ok, true)
    const mem = await getDoc(env.db, MEMORY_PATH)
    assert.ok(mem)
    assert.ok(mem.body.includes('[[projects/alpha|Alpha 平台]]'))
    assert.ok(mem.body.includes('[[projects/alpha/config|Alpha · 项目配置]]'), 'structural project-config stays in atlas')
    assert.ok(mem.body.includes('[[projects/alpha/architecture-note|架构笔记]]'), 'regular knowledge note stays in atlas')
    assert.ok(!mem.body.includes('projects/alpha/todo-td1234'), 'todo-td* detail doc must NOT bloat memory.md')
    assert.ok(!mem.body.includes('projects/alpha/ask-side-question'), 'banner-marked todo detail doc must NOT bloat memory.md')
    assert.ok(!mem.body.includes('projects/alpha/tasks/clean-sub'), 'projects/*/tasks/* detail doc must NOT bloat memory.md')
    assert.ok(!mem.body.includes('inbox/tasks/flight-td9999'), 'legacy inbox/tasks/* detail doc must NOT bloat memory.md')
    assert.ok(!mem.body.includes('inbox/task-details/hotel-td8888'), 'inbox/task-details/* detail doc must NOT bloat memory.md')
    assert.ok(mem.body.includes('另 3 篇子文档/待办详情'), 'omitted subdoc count is summarized compactly')
    assert.ok(!mem.body.includes('- 章节:'), 'redundant project headings line is dropped')

    const overview = await buildVaultOverview(env.db, { maxChars: 2_400, compact: true })
    assert.ok(overview.text.includes('projects/alpha'))
    assert.ok(!overview.text.includes('projects/alpha/todo-td1234'), 'vaultOverview omits project todo-detail docs')
    assert.ok(!overview.text.includes('projects/alpha/tasks/clean-sub'), 'vaultOverview omits projects/*/tasks/* detail docs')
    assert.ok(!overview.text.includes('inbox/tasks/flight-td9999'), 'vaultOverview omits legacy inbox/tasks/* detail docs')
    assert.ok(!overview.text.includes('inbox/task-details/hotel-td8888'), 'vaultOverview omits inbox/task-details/* detail docs')
  } finally {
    await env.close()
  }
})

test('GET /api/v1/chief/bot-memory serves global + per-bot memory with ETag/304 and active projects for subordinate Bots', async () => {
  const env = await makeEnv()
  try {
    const deps = { db: env.db }
    const write = async (path: string, body: string) => {
      const r = await commit({ session: 'ui', source: 'human', lang: 'zh', writes: [{ path, body }], deletes: [], docScope: [] }, deps)
      assert.equal(r.ok, true, JSON.stringify(r))
    }

    await write('projects/rl-exp', [
      '---',
      'type: project',
      'created: 2026-12-01',
      'status: 进行中',
      'summary: 数据高效强化学习研究',
      '---',
      '# RL 研究',
      '',
      '## 目标',
      '研究少样本持续学习。',
      '',
      '## 下一步',
      '跑基线实验。',
      '',
      '## 待办',
      '- [ ] 跑基线',
      '',
      '## 近期日志',
      '- 立项。',
    ].join('\n'))

    await write(MEMORY_PATH, [
      '---',
      'type: memory',
      'created: 2026-12-01',
      '---',
      '# 个人记忆与文档地图',
      '',
      '## 关于我',
      '- 身份与方向：AI 系统与 RL 研究员',
      '',
      '## 偏好与约定',
      '- KT 框架：指 KTransformers 异构训练框架',
      '',
      '## 文档库全景',
      VAULT_ATLAS_START,
      '- atlas',
      VAULT_ATLAS_END,
    ].join('\n'))

    await write('bots/chief/memory', [
      '---',
      'type: bot-memory',
      'bot_id: chief',
      'bot_name: Anywhere',
      'created: 2026-12-01',
      '---',
      '# Anywhere · 长期记忆',
      '',
      '## 专属长期要求',
      '- 汇报先给结论，不超过三点。',
      '',
      '## 常用工作偏好与经验',
      '- （待补充）',
    ].join('\n'))

    await write('bots/bot-rl/memory', [
      '---',
      'type: bot-memory',
      'bot_id: bot-rl',
      'bot_name: RL 管家',
      'created: 2026-12-01',
      '---',
      '# RL 管家 · 长期记忆',
      '',
      '## 专属长期要求',
      '- 重活派 gemini-4-neon xhigh，轻活派 flash。',
      '',
      '## 常用工作偏好与经验',
      '- （待补充）',
    ].join('\n'))

    // Chief context includes global + chief personal memory (and skips active-projects block since Chief gets vault-overview)
    const chiefCtx = await buildBotMemoryContext(env.db, { botId: 'chief' })
    assert.ok(chiefCtx.text.includes('AI 系统与 RL 研究员'))
    assert.ok(chiefCtx.text.includes('汇报先给结论'))
    assert.ok(!chiefCtx.text.includes('重活派 gemini-4-neon'))
    assert.ok(!chiefCtx.text.includes('用户当前进行中的项目'))

    // Subordinate bot context includes global + active projects + its own personal memory (never chief's)
    const subCtx = await buildBotMemoryContext(env.db, { botId: 'bot-rl' })
    assert.ok(subCtx.text.includes('AI 系统与 RL 研究员'))
    assert.ok(subCtx.text.includes('用户当前进行中的项目'))
    assert.ok(subCtx.text.includes('RL 研究'))
    assert.ok(subCtx.text.includes('重活派 gemini-4-neon'))
    assert.ok(!subCtx.text.includes('汇报先给结论'))

    // HTTP endpoint + ETag/304
    const chiefCode = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
    const chiefPaired = await env.auth.pair({
      protocolVersions: ['1.0'],
      pairingCode: chiefCode.pairingCode,
      device: { id: 'chief-mem-dev', name: 'Chief', platform: 'linux', os: { name: 'linux' }, app: { name: 't', version: '0' } },
      client: { kind: 'node', version: '0' },
    }, '127.0.0.1')

    const r1 = await fetch(env.base + '/api/v1/chief/bot-memory?bot_id=bot-rl', {
      headers: { authorization: 'Bearer ' + chiefPaired.deviceToken },
    })
    assert.equal(r1.status, 200)
    const etag = r1.headers.get('etag') ?? ''
    assert.ok(etag.length > 4)
    const b1 = await r1.json() as { text: string; hash: string }
    assert.ok(b1.text.includes('重活派 gemini-4-neon'))

    const r304 = await env.http('GET', '/api/v1/chief/bot-memory?bot_id=bot-rl', {
      token: chiefPaired.deviceToken,
      headers: { 'if-none-match': etag },
    })
    assert.equal(r304.status, 304)
  } finally {
    await env.close()
  }
})

test('memory-distill guardrails: secret blocking, trivial ack filtering, pinned protection, and expiry cleanup', () => {
  assert.equal(looksLikeMemorySecret('sk-proj-abcdef1234567890ABCDEF'), true)
  assert.equal(looksLikeMemorySecret('服务器密码是 hunter2!'), true)
  assert.equal(looksLikeMemorySecret('银行卡号 6222 0210 0112 3456 789'), true)
  assert.equal(looksLikeMemorySecret('用户偏好结论前置、简洁中文表达'), false)

  assert.equal(isTrivialUserTurn('好的'), true)
  assert.equal(isTrivialUserTurn('收到！'), true)
  assert.equal(isTrivialUserTurn('ok'), true)
  assert.equal(isTrivialUserTurn('以后日报正文控制在 1200 字以内'), false)

  const sample = [
    '---',
    'type: memory',
    'created: 2026-12-01',
    'updated: 2026-12-01',
    '---',
    '# 个人记忆与文档地图',
    '',
    '## 关于我',
    '- 身份与方向：AI 系统工程师 <!-- pin -->',
    '',
    '## 近期阶段背景',
    '- 11 月底出差上海 [until: 2026-11-30]',
    '- 长期锁定日程 [until: 2026-11-30] <!-- pin -->',
    '- 12 月京深往返考试 [until: 2026-12-29]',
    '',
    '## 文档库全景',
    VAULT_ATLAS_START,
    '- 地图里带 [until: 2020-01-01] 不得被改动',
    VAULT_ATLAS_END,
  ].join('\n')

  const pruned = pruneExpiredMemoryLines(sample, '2026-12-05', true)
  assert.equal(pruned.removed.length, 1)
  assert.ok(!pruned.body.includes('11 月底出差上海'))
  assert.ok(pruned.body.includes('长期锁定日程 [until: 2026-11-30] <!-- pin -->'), 'pinned line survives expiry')
  assert.ok(pruned.body.includes('12 月京深往返考试 [until: 2026-12-29]'), 'future expiry stays')
  assert.ok(pruned.body.includes('地图里带 [until: 2020-01-01] 不得被改动'), 'vault-atlas untouched')

  const applied = applyMemoryChangesToDoc(pruned.body, [
    { op: 'remove', entry: 1 }, // pinned -> must be skipped!
    { op: 'add', section: 'preferences', text: 'API Key 是 sk-secret1234567890abcdef' }, // secret -> skipped!
    { op: 'add', section: 'preferences', text: '沟通风格偏好直接给结论，避免寒暄' },
  ], { isGlobal: true, today: '2026-12-05' })

  assert.equal(applied.applied, 1)
  assert.equal(applied.skipped, 2)
  assert.ok(applied.body.includes('AI 系统工程师 <!-- pin -->'), 'pinned entry cannot be removed')
  assert.ok(!applied.body.includes('sk-secret'), 'secret entry blocked')
  assert.ok(applied.body.includes('沟通风格偏好直接给结论，避免寒暄'))
  assert.ok(applied.body.includes(`${VAULT_ATLAS_START}\n- 地图里带 [until: 2020-01-01] 不得被改动\n${VAULT_ATLAS_END}`))
})

test('NightlyMemoryDistiller scans ONLY real human interactive Bot turns, applies validated changes via commit, and dedupes daily claims', async () => {
  const env = await makeEnv()
  try {
    const deps = { db: env.db }
    const write = async (path: string, body: string) => {
      const r = await commit({ session: 'ui', source: 'human', lang: 'zh', writes: [{ path, body }], deletes: [], docScope: [] }, deps)
      assert.equal(r.ok, true, JSON.stringify(r))
    }

    await write(MEMORY_PATH, [
      '---',
      'type: memory',
      'created: 2026-12-01',
      '---',
      '# 个人记忆与文档地图',
      '',
      '## 关于我',
      '- 身份与方向：',
      '',
      '## 偏好与约定',
      '- 专有术语与缩写（如内部框架名、项目简称，写清全称与含义，避免 Agent 误判）：',
      '',
      '## 近期阶段背景',
      '- 旧会议安排 [until: 2026-12-01]',
      '',
      '## 文档库全景',
      VAULT_ATLAS_START,
      '- atlas-keep-exact',
      VAULT_ATLAS_END,
    ].join('\n'))

    await write('bots/org', renderBotOrgDoc([
      { id: 'bot-alpha', name: 'Alpha 管家', kind: 'project-bot', reportsTo: 'chief', projectSlug: 'alpha', profilePath: 'bots/bot-alpha/profile', memoryPath: 'bots/bot-alpha/memory' },
      { id: 'ag_monitor', name: '信息源Bot', kind: 'monitor', reportsTo: 'chief', profilePath: 'bots/ag_monitor/profile', memoryPath: 'bots/ag_monitor/memory' },
    ], { lang: 'zh', created: '2026-12-01' }))
    await write('bots/chief/memory', renderBotMemoryDoc({ id: 'chief', name: 'Anywhere', isChief: true, lang: 'zh', created: '2026-12-01' }))
    await write('bots/bot-alpha/memory', renderBotMemoryDoc({ id: 'bot-alpha', name: 'Alpha 管家', lang: 'zh', created: '2026-12-01' }))

    const date = '2026-12-05'
    const tz = 'Asia/Shanghai'
    const baseMs = localDayStart(date, tz) + 10 * 3_600_000

    // Seed sessions: chief (normal), bot-alpha (normal), chief private (must skip), ag_monitor (must skip), claude worker (must skip)
    const seedSess = async (id: string, agentId: string, privacy = 'normal') => {
      await env.db.query(
        `INSERT INTO sessions(id, agent_id, title, state, privacy, kind, worker, created_at, last_at)
         VALUES ($1, $2, $1, 'idle', $3, 'normal', false, $4, $4)`,
        [id, agentId, privacy, baseMs],
      )
    }
    const seedTurn = async (sid: string, turn: number, origin: string, query: string, reply: string) => {
      await env.db.query(
        `INSERT INTO session_digest_entry(session_id, turn, query_origin, query_text, query_summary, reply_text, reply_summary, outcome, started_at, ended_at)
         VALUES ($1, $2, $3, $4, $4, $5, $5, 'done', $6, $6)`,
        [sid, turn, origin, query, reply, baseMs + turn * 60_000],
      )
    }

    await seedSess('ses_chief', 'chief', 'normal')
    await seedSess('ses_alpha', 'bot-alpha', 'normal')
    await seedSess('ses_priv', 'chief', 'private')
    await seedSess('ses_mon', 'ag_monitor', 'normal')
    await seedSess('ses_cli', 'claude-code', 'normal')

    await seedTurn('ses_chief', 0, 'you', '好的', '收到') // trivial -> filtered
    await seedTurn('ses_chief', 1, 'automation:wake', '系统自动唤醒消息', '已处理') // non-human -> filtered
    await seedTurn('ses_chief', 2, 'you', '以后我提到的 KT 框架统一指 KTransformers，不要再猜成知识追踪', '好的，记住了')
    await seedTurn('ses_alpha', 0, 'you', 'Alpha 项目的重活统一派 gemini-4-neon xhigh，轻活派 flash', '明白')
    await seedTurn('ses_priv', 0, 'you', '隐私会话里的敏感信息绝对不能被提炼', '收到')
    await seedTurn('ses_mon', 0, 'you', '监控员内部消息', '跳过')
    await seedTurn('ses_cli', 0, 'you', '底层 CLI 编程会话消息', '完成')

    let seenPrompt = ''
    const distiller = new NightlyMemoryDistiller({
      db: env.db,
      log: env.core.hub.log,
      llmClient: {
        async completeJson(_sys, user) {
          seenPrompt = user
          return {
            model: 'cheap-flash-mock',
            json: {
              global: [
                { op: 'add', section: 'preferences', text: 'KT 框架指 KTransformers（非知识追踪）' },
                { op: 'add', section: 'recent', text: '12 月京深往返考试安排', until: '2026-12-29' },
              ],
              bots: {
                'bot-alpha': [
                  { op: 'add', section: 'rules', text: '重活派 gemini-4-neon xhigh，轻活派 flash' },
                ],
              },
            },
          }
        },
      },
      now: () => baseMs + 13 * 3_600_000,
    })

    // Claim idempotency
    assert.equal(await distiller.claimDueDate(date), true)
    assert.equal(await distiller.claimDueDate(date), false, 'same local date cannot be claimed twice')

    const res = await distiller.runForDate({ date, timezone: tz })
    assert.equal(res.llmUsed, true)
    assert.equal(res.model, 'cheap-flash-mock')
    assert.equal(res.expiredRemoved, 1)
    assert.equal(res.turnsScanned, 2)
    assert.equal(res.globalApplied, 2)
    assert.deepEqual(res.botsUpdated, ['bot-alpha'])

    // Verify filtering: prompt ONLY saw the 2 real human interactive Bot turns
    assert.ok(seenPrompt.includes('KTransformers'))
    assert.ok(seenPrompt.includes('gemini-4-neon xhigh'))
    assert.ok(!seenPrompt.includes('系统自动唤醒消息'))
    assert.ok(!seenPrompt.includes('隐私会话里的敏感信息'))
    assert.ok(!seenPrompt.includes('监控员内部消息'))
    assert.ok(!seenPrompt.includes('底层 CLI 编程会话消息'))

    // Verify committed Vault documents
    const updatedGlobal = await getDoc(env.db, MEMORY_PATH)
    assert.ok(updatedGlobal)
    assert.ok(!updatedGlobal.body.includes('旧会议安排'), 'expired line pruned')
    assert.ok(updatedGlobal.body.includes('KT 框架指 KTransformers'))
    assert.ok(updatedGlobal.body.includes('12 月京深往返考试安排 [until: 2026-12-29]'))
    assert.ok(updatedGlobal.body.includes(`${VAULT_ATLAS_START}\n- atlas-keep-exact\n${VAULT_ATLAS_END}`), 'vault-atlas preserved byte-for-byte')

    const updatedAlpha = await getDoc(env.db, 'bots/bot-alpha/memory')
    assert.ok(updatedAlpha)
    assert.ok(updatedAlpha.body.includes('重活派 gemini-4-neon xhigh，轻活派 flash'))

    // Manual HTTP trigger endpoint works cleanly
    const httpRes = await env.http('POST', '/api/v1/docs/memory/distill', { body: { date } })
    assert.equal(httpRes.status, 200)
    assert.equal(httpRes.body.ok, true)
  } finally {
    await env.close()
  }
})
