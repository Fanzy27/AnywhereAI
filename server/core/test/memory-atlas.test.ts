import { test } from 'node:test'
import assert from 'node:assert/strict'
import { VAULT_ATLAS_START, VAULT_ATLAS_END, MEMORY_PATH } from '@anywhereai/docs'
import { makeEnv } from './helpers.ts'
import { commit, syncMemoryAtlas, MemoryAtlasMaintainer, getDoc } from '../src/docs/index.ts'
import { validateDocBody } from '../src/docs/validate.ts'
import { buildVaultOverview } from '../src/extract/structure.ts'

test('memory.md auto-maintains Vault Atlas, preserves curated personal memory byte-for-byte, and feeds vaultOverviewText', async () => {
  const env = await makeEnv()
  try {
    const deps = { db: env.db }
    const write = async (path: string, body: string) => {
      const r = await commit({ session: 'ui', source: 'human', lang: 'zh', writes: [{ path, body }], deletes: [], docScope: [] }, deps)
      assert.equal(r.ok, true, JSON.stringify(r))
    }

    await write('projects/data-efficient-rl', [
      '---',
      'type: project',
      'created: 2026-11-27',
      'status: 进行中',
      'summary: 个人部署 agent 场景下用少量经验数据与 AcmeTrain 框架持续强化学习',
      '---',
      '# 数据高效的 RL',
      '',
      '## 目标',
      '在个人部署 agent 的少样本场景下持续提升模型能力。',
      '',
      '## 关键思路与难点',
      '- 少样本高方差（参考 Paper-Alpha 等降方差方法）',
      '- 识别最有效的 RL 梯度更新并迁移到少数据场景',
      '',
      '## 下一步',
      '1. 设计少样本降方差最小对比实验',
      '',
      '## 待办',
      '- [ ] 跑 Paper-Alpha 风格基线 @prio(high)',
      '',
      '## 近期日志',
      '- 2026-11-27 立项。',
      '',
    ].join('\n'))
    await write('projects/data-efficient-rl/log', '---\ntype: project-log\ncreated: 2026-11-27\n---\n# 日志\n\n## 日志\n- 2026-11-27 启动项目。\n')
    await write('people/alex', '---\ntype: person\ncreated: 2026-11-27\nsummary: RL 合作研究员\n---\n# Alex\n\n## 基本信息\n研究伙伴\n\n## 最近互动\n- 2026-11-27 讨论方差缩减。\n')
    await write('journal/2026/11/2026-11-27', '---\ntype: daily\ncreated: 2026-11-27\n---\n# 2026-11-27 周五\n\n## 今日重点\n- 推进数据高效 RL 立项\n\n## 记录\n- 整理核心难点。\n')

    // 1. Initial sync creates memory.md with full Vault Atlas
    const r1 = await syncMemoryAtlas(deps, { createIfMissing: true })
    assert.equal(r1.ok, true)
    assert.equal(r1.created, true)
    assert.equal(r1.updated, true)

    const mem1 = await getDoc(env.db, MEMORY_PATH)
    assert.ok(mem1)
    assert.ok(mem1.body.includes('type: memory'))
    assert.ok(mem1.body.includes(VAULT_ATLAS_START) && mem1.body.includes(VAULT_ATLAS_END))
    assert.ok(mem1.body.includes('[[projects/data-efficient-rl|数据高效的 RL]]'))
    assert.ok(mem1.body.includes('设计少样本降方差最小对比实验'))
    assert.ok(mem1.body.includes('[[projects/data-efficient-rl/log|日志]]'))
    assert.ok(mem1.body.includes('[[people/alex|Alex]]'))

    // 2. Idempotent when nothing changed
    const r2 = await syncMemoryAtlas(deps, { createIfMissing: true })
    assert.equal(r2.ok, true)
    assert.equal(r2.updated, false)

    // 3. Human/agent curates personal memory (e.g. clarifying domain acronym AcmeTrain)
    const curatedBody = mem1.body
      .replace('- 身份与方向：', '- 身份与方向：软件工程师，研究方向为 Agent 系统与数据高效 RL')
      .replace('- 专有术语与缩写（如内部框架名、项目简称，写清全称与含义，避免 Agent 误判）：', '- AcmeTrain：轻量强化学习训练框架（非知识追踪）')
    await write(MEMORY_PATH, curatedBody)
    const revAfterHuman = (await getDoc(env.db, MEMORY_PATH))!.revision

    // 4. Maintainer reacts to another document change, updates atlas, and preserves curated text byte-for-byte
    const maintainer = new MemoryAtlasMaintainer(deps, { autoCreate: true, debounceMs: 20 })
    await maintainer.start()
    try {
      await write('research/papers/paper-alpha', '---\ntype: paper\ncreated: 2026-11-27\nsummary: 少样本强化学习降方差算法\n---\n# Paper-Alpha\n\n## 一句话摘要\n降低小批量 RL 梯度方差。\n\n## 笔记\n核心方法与实验结论。\n')
      await maintainer.flush()
    } finally {
      await maintainer.stop()
    }

    const mem2 = await getDoc(env.db, MEMORY_PATH)
    assert.ok(mem2)
    assert.ok(mem2.revision > revAfterHuman, 'atlas refreshed after new paper doc')
    assert.ok(mem2.body.includes('软件工程师，研究方向为 Agent 系统与数据高效 RL'), 'curated identity preserved')
    assert.ok(mem2.body.includes('AcmeTrain：轻量强化学习训练框架（非知识追踪）'), 'curated glossary preserved')
    assert.ok(mem2.body.includes('[[research/papers/paper-alpha|Paper-Alpha]]'), 'new paper appears in atlas')

    // 5. buildVaultOverview injects curated personal memory and excludes memory from generic doc list
    const overview = await buildVaultOverview(env.db, { vaultPath: '/srv/vault' })
    assert.ok(overview.text.includes('用户长期记忆（来自 memory.md）'))
    assert.ok(overview.text.includes('AcmeTrain：轻量强化学习训练框架'))
    assert.ok(!overview.text.includes('- memory · memory'), 'memory doc itself should not duplicate in generic doc list')

    // 6. HTTP endpoint POST /api/v1/docs/memory/refresh works
    const httpRefresh = await env.http('POST', '/api/v1/docs/memory/refresh', { body: {} })
    assert.equal(httpRefresh.status, 200)
    assert.equal(httpRefresh.body.ok, true)
  } finally {
    await env.close()
  }
})

test('validateDocBody accepts review-week, review-month, memory and returns exact expected/fix on E_SECTION_MISSING', () => {
  assert.deepEqual(validateDocBody('journal/2026/2026-W48', '---\ntype: review-week\ncreated: 2026-11-29\n---\n# 2026-W48\n\n## 本周推进\n- OK\n', { source: 'agent' }), [])
  assert.deepEqual(validateDocBody('journal/2026/2026-11', '---\ntype: review-month\ncreated: 2026-11-30\n---\n# 2026-11\n\n## 本月里程碑\n- OK\n', { source: 'agent' }), [])
  assert.deepEqual(validateDocBody('memory', '---\ntype: memory\ncreated: 2026-11-27\n---\n# 记忆\n\n## 关于我\n- 工程师\n\n## 文档库全景\n- 目录\n', { source: 'agent' }), [])

  const missing = validateDocBody('projects/demo', '---\ntype: project\ncreated: 2026-11-27\n---\n# Demo\n\n## 目标\nx\n\n## 下一步\ny\n\n## 待办\n- [ ] z\n', { source: 'agent' })
  assert.equal(missing.length, 1)
  assert.equal(missing[0]!.code, 'E_SECTION_MISSING')
  assert.match(missing[0]!.expected, /近期日志/)
  assert.match(missing[0]!.fix, /近期日志/)
})

test('memory.md Vault Atlas nests sub-projects under their parent project instead of listing them as top-level projects', async () => {
  const env = await makeEnv()
  try {
    const deps = { db: env.db }
    const write = async (path: string, body: string) => {
      const r = await commit({ session: 'ui', source: 'human', lang: 'zh', writes: [{ path, body }], deletes: [], docScope: [] }, deps)
      assert.equal(r.ok, true, JSON.stringify(r))
    }
    const proj = (title: string, nextStep: string) => [
      '---', 'type: project', 'created: 2026-11-28', 'status: 进行中', '---',
      `# ${title}`, '', '## 目标', '目标说明。', '', '## 下一步', `1. ${nextStep}`, '', '## 待办', '- [ ] 任务', '', '## 近期日志', '- 2026-11-28 立项。',
    ].join('\n')

    await write('projects/parent-rl', proj('父项目 RL', '推进整体实验'))
    await write('projects/parent-rl/sub-variance', proj('子项目 降方差', '跑对照基线'))
    await write('projects/parent-rl/sub-variance/log', '---\ntype: project-log\ncreated: 2026-11-28\n---\n# 降方差实验日志\n\n## 日志\n- 2026-11-28 首轮记录。\n')

    await syncMemoryAtlas(deps, { createIfMissing: true })
    const mem = await getDoc(env.db, MEMORY_PATH)
    assert.ok(mem)
    assert.ok(mem.body.includes('- [[projects/parent-rl|父项目 RL]]'), 'parent renders at top level')
    assert.ok(mem.body.includes('  - [[projects/parent-rl/sub-variance|子项目 降方差]]'), 'sub-project renders nested under parent')
    assert.ok(!mem.body.includes('\n- [[projects/parent-rl/sub-variance|'), 'sub-project must not appear as top-level bullet')
  } finally {
    await env.close()
  }
})
