/**
 * Regression tests for template placeholder todos & multi-day generation:
 *  - Creating managed projects with `docMode: 'create_template'` across multiple days never creates fake todos
 *    like `- [ ] 第一项具体任务 @prio(high)`.
 *  - Multi-day journal generation + weekly digest export + memory atlas refresh never introduce placeholder todos
 *    or leak placeholder guidance text into `memory.md` / `loadStructure()`.
 *  - One-time cleanup script (`scripts/cleanup-placeholder-todos.mjs`) cleanly removes only legacy placeholder
 *    todos while preserving 100% of real user todos.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { isTemplatePlaceholderText, journalPathOf, newJournalDoc, parseTodos } from '@anywhereai/docs'
import { ADMIN, makeEnv, nodeHello, stopShared, TestDevice } from './helpers.ts'
import { commit, SYSTEM_SESSION } from '../src/docs/commit.ts'
import { syncMemoryAtlas } from '../src/docs/memory.ts'
import { loadStructure } from '../src/extract/structure.ts'
import { exportWeeklyDigestDoc } from '../src/digest/weekly.ts'

const execFileAsync = promisify(execFile)
const __dirname = dirname(fileURLToPath(import.meta.url))
const CLEANUP_SCRIPT = join(__dirname, '../../../scripts/cleanup-placeholder-todos.mjs')

describe('template placeholder todo prevention & cleanup', () => {
  test('multi-day daily docs + multiple create_template projects + weekly export + memory atlas produce 0 placeholder todos', async () => {
    const env = await makeEnv()
    try {
      const pair = await env.pairDevice('mac-dev')
      const dev = new TestDevice(env, pair.token, 'mac-dev')
      dev.agents = [
        { ...(nodeHello().agents[0] as any), id: 'claude', kind: 'cli', name: 'Claude' },
        { ...(nodeHello().agents[0] as any), id: 'chief', kind: 'super', name: 'Anywhere' },
      ]
      let botSeq = 0
      dev.handlers.set('node.bot.create', (p: any) => ({
        agent: {
          ...(nodeHello().agents[0] as any),
          id: `bot_prj_${++botSeq}`,
          kind: 'server-bot',
          name: p.name,
        },
      }))
      dev.handlers.set('node.session.open', (p: any) => ({
        session: {
          id: p.sessionId,
          agentId: p.agentId,
          title: p.title ?? '',
          state: 'idle',
          startedBy: p.startedBy ?? 'you',
          writes: p.writes,
        },
      }))
      dev.handlers.set('node.session.list', () => ({ sessions: [] }))
      dev.handlers.set('node.session.send', (p: any) => ({ landed: 'delivered', inputId: p.inputId }))
      await dev.connect()

      // Seed one real user todo in inbox/tasks to confirm real todos remain intact throughout
      const seedRes = await commit(
        {
          session: SYSTEM_SESSION,
          lang: 'zh',
          source: 'human',
          description: 'seed real inbox todo',
          writes: [
            {
              path: 'inbox/tasks',
              body: '---\ntype: tasks\ncreated: 2026-12-01\n---\n# 待办\n\n## 待办\n- [ ] 准备真实组会材料 @prio(high)\n',
              base_revision: 0,
            },
          ],
          deletes: [],
          docScope: [],
        },
        { db: env.db, log: env.core.hub.log },
      )
      assert.equal(seedRes.ok, true)

      // Simulate 5 consecutive days: daily journal generation + 3 managed projects created via create_template
      const days = ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']
      for (let i = 0; i < days.length; i++) {
        const day = days[i]!
        const jPath = journalPathOf(day)
        const jCommit = await commit(
          {
            session: SYSTEM_SESSION,
            lang: 'zh',
            source: 'human',
            description: `create daily ${day}`,
            writes: [{ path: jPath, body: newJournalDoc(day, 'zh'), base_revision: 0 }],
            deletes: [],
            docScope: [],
          },
          { db: env.db, log: env.core.hub.log },
        )
        assert.equal(jCommit.ok, true, JSON.stringify(jCommit))

        if (i < 3) {
          const createRes = await env.http('POST', '/api/v1/projects', {
            body: {
              deviceId: pair.deviceId,
              rootPath: `/work/day-proj-${i + 1}`,
              name: `Day Project ${i + 1}`,
              slug: `day-proj-${i + 1}`,
              enableBot: true,
              docMode: 'create_template',
              defaultAgentId: 'claude',
            },
          })
          assert.equal(createRes.status, 201, JSON.stringify(createRes.body))
        }
      }

      // Export weekly review doc on day 5
      const weekly = await exportWeeklyDigestDoc(
        { db: env.db, hub: env.hub, log: env.core.hub.log, now: () => Date.parse('2026-12-06T20:00:00+08:00') },
        { lang: 'zh', timezone: 'Asia/Shanghai', days: 7, silentHours: 72 },
      )
      assert.equal(weekly.ok, true)

      // Refresh memory.md atlas and inspect full structure
      const memSync = await syncMemoryAtlas({ db: env.db, log: env.core.hub.log }, { createIfMissing: true, lang: 'zh' })
      assert.equal(memSync.ok, true)

      const allDocs = (await env.db.query<{ path: string; body: string }>(`SELECT path, body FROM documents ORDER BY path`)).rows
      const parsedTodos = allDocs
        .filter((d) => d.path !== 'AGENTS.md' && !d.path.endsWith('/AGENTS.md'))
        .flatMap((d) => parseTodos(d.path, d.body))

      assert.equal(parsedTodos.length, 1, `expected only the 1 real user todo, got: ${JSON.stringify(parsedTodos)}`)
      assert.equal(parsedTodos[0]!.text, '准备真实组会材料')

      const structure = await loadStructure(env.db, { limit: 200 })
      const projDocs = structure.docs.filter((d) => d.type === 'project' && d.path.startsWith('projects/day-proj-'))
      assert.equal(projDocs.length, 3)
      for (const p of projDocs) {
        assert.equal(p.openTodos ?? 0, 0, `${p.path} must have 0 open todos`)
        assert.equal(p.summary ? isTemplatePlaceholderText(p.summary) : false, false, `${p.path} must not extract placeholder guidance as summary`)
        assert.equal(p.nextStep, undefined, `${p.path} must not extract placeholder guidance as nextStep`)
      }

      // Also verify legacy dirty prose placeholders in existing docs are filtered out of loadStructure / memory.md
      const dirtyCommit = await commit(
        {
          session: SYSTEM_SESSION,
          lang: 'zh',
          source: 'human',
          description: 'seed legacy unfilled project doc',
          writes: [
            {
              path: 'projects/legacy-unfilled',
              body: [
                '---',
                'type: project',
                'created: 2026-12-01',
                'status: 进行中',
                'summary: ',
                '---',
                '# Legacy Unfilled',
                '',
                '## 目标',
                '',
                '（1–3 句话说明场景、核心问题与成功标准。）',
                '',
                '## 下一步',
                '',
                '1. 当下最具体的第一步（≤ 3 条）',
                '',
                '## 待办',
                '',
                '## 近期日志',
                '',
                '- 2026-12-01：立项。',
                '',
              ].join('\n'),
              base_revision: 0,
            },
          ],
          deletes: [],
          docScope: [],
        },
        { db: env.db, log: env.core.hub.log },
      )
      assert.equal(dirtyCommit.ok, true)
      await syncMemoryAtlas({ db: env.db, log: env.core.hub.log }, { createIfMissing: true, lang: 'zh' })
      const structureAfterLegacy = await loadStructure(env.db, { limit: 200 })
      const legacyDoc = structureAfterLegacy.docs.find((d) => d.path === 'projects/legacy-unfilled')
      assert.ok(legacyDoc)
      assert.equal(legacyDoc.summary ? isTemplatePlaceholderText(legacyDoc.summary) : false, false)
      assert.equal(legacyDoc.nextStep, undefined)

      const memRow = (await env.db.query<{ body: string }>(`SELECT body FROM documents WHERE path = 'memory'`)).rows[0]
      assert.ok(memRow)
      assert.ok(!memRow.body.includes('第一项具体任务'))
      assert.ok(!memRow.body.includes('今天最重要的一件事'))
      assert.ok(!memRow.body.includes('当下最具体的第一步'))
      assert.ok(!memRow.body.includes('1–3 句话说明场景'))

      dev.close()
    } finally {
      await env.close()
    }
  })

  after(async () => {
    await stopShared()
  })

  test('cleanup-placeholder-todos CLI --hub mode dry-run and apply commit cleanly via Hub API', async () => {
    const env = await makeEnv()
    const dir = await mkdtemp(join(tmpdir(), 'aa-cleanup-hub-test-'))
    try {
      const seed = await commit(
        {
          session: SYSTEM_SESSION,
          lang: 'zh',
          source: 'human',
          description: 'seed legacy placeholders and real todos',
          writes: [
            {
              path: 'projects/legacy',
              body: [
                '---',
                'type: project',
                'created: 2026-11-30',
                'status: 进行中',
                '---',
                '# Legacy',
                '',
                '## 目标',
                '真实目标。',
                '',
                '## 下一步',
                '1. 真实步骤',
                '',
                '## 待办',
                '',
                '- [x] 第一项具体任务 @prio(high)',
                '- [ ] 真实项目任务 @prio(high)',
                '',
                '## 近期日志',
                '- 2026-11-30：立项。',
                '',
              ].join('\n'),
              base_revision: 0,
            },
            {
              path: 'journal/2026/11/2026-11-26',
              body: '---\ntype: daily\ncreated: 2026-11-26\n---\n# 2026-11-26 星期四\n\n## 今日重点\n\n- [x] 今天最重要的一件事\n\n## 记录\n\n- 真实记录\n',
              base_revision: 0,
            },
          ],
          deletes: [],
          docScope: [],
        },
        { db: env.db, log: env.core.hub.log },
      )
      assert.equal(seed.ok, true)

      const dryPath = join(dir, 'hub-dry.json')
      await execFileAsync(process.execPath, [CLEANUP_SCRIPT, '--hub', env.base, '--token-env', 'AA_TEST_CLEANUP_TOK', '--dry-run', '--report', dryPath], {
        env: { ...process.env, AA_TEST_CLEANUP_TOK: ADMIN },
      })
      const dry = JSON.parse(await readFile(dryPath, 'utf8'))
      assert.equal(dry.source, 'hub')
      assert.equal(dry.before.total, 3)
      assert.equal(dry.after.total, 1)
      assert.equal(dry.removedCount, 2)
      assert.equal(dry.realTodosPreservedExactly, true)

      const applyPath = join(dir, 'hub-apply.json')
      await execFileAsync(process.execPath, [CLEANUP_SCRIPT, '--hub', env.base, '--token-env', 'AA_TEST_CLEANUP_TOK', '--apply', '--report', applyPath], {
        env: { ...process.env, AA_TEST_CLEANUP_TOK: ADMIN },
      })
      const applied = JSON.parse(await readFile(applyPath, 'utf8'))
      assert.equal(applied.mode, 'apply')
      assert.equal(applied.source, 'hub')
      assert.equal(applied.removedCount, 2)
      assert.equal(applied.realTodosPreservedExactly, true)
      assert.ok(typeof applied.changesetId === 'string' && applied.changesetId.length > 0)

      // Verify persisted docs on Hub directly
      const projDoc = await env.http('GET', '/api/v1/docs/projects/legacy')
      assert.equal(projDoc.status, 200)
      assert.ok(!projDoc.body.doc.body.includes('第一项具体任务'))
      assert.ok(projDoc.body.doc.body.includes('- [ ] 真实项目任务 @prio(high)'))

      const dailyDoc = await env.http('GET', '/api/v1/docs/journal/2026/11/2026-11-26')
      assert.equal(dailyDoc.status, 200)
      assert.ok(!dailyDoc.body.doc.body.includes('今天最重要的一件事'))
      assert.ok(dailyDoc.body.doc.body.includes('- 真实记录'))

      // Second --apply is idempotent
      const secondPath = join(dir, 'hub-second.json')
      await execFileAsync(process.execPath, [CLEANUP_SCRIPT, '--hub', env.base, '--token-env', 'AA_TEST_CLEANUP_TOK', '--apply', '--report', secondPath], {
        env: { ...process.env, AA_TEST_CLEANUP_TOK: ADMIN },
      })
      const second = JSON.parse(await readFile(secondPath, 'utf8'))
      assert.equal(second.removedCount, 0)
      assert.equal(second.before.total, 1)
      assert.equal(second.after.total, 1)
    } finally {
      await rm(dir, { recursive: true, force: true })
      await env.close()
    }
  })

  test('cleanup-placeholder-todos CLI dry-run and apply remove only legacy placeholders and preserve all real todos', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aa-cleanup-test-'))
    try {
      await mkdir(join(dir, 'projects'), { recursive: true })
      await mkdir(join(dir, 'journal/2026/11'), { recursive: true })
      await mkdir(join(dir, 'inbox'), { recursive: true })

      await writeFile(
        join(dir, 'projects/demo.md'),
        [
          '---',
          'type: project',
          'created: 2026-11-30',
          'status: 进行中',
          '---',
          '# Demo',
          '',
          '## 目标',
          '真实目标。',
          '',
          '## 下一步',
          '1. 真实下一步',
          '',
          '## 待办',
          '',
          '- [x] 第一项具体任务 @prio(high)',
          '- [ ] 真实待办 A @prio(high)',
          '- [ ] 第一项具体任务（用户改过） @prio(high)',
          '',
          '## 近期日志',
          '- 2026-11-30：立项。',
          '',
        ].join('\n'),
        'utf8',
      )
      await writeFile(
        join(dir, 'journal/2026/11/2026-11-24.md'),
        '---\ntype: daily\ncreated: 2026-11-24\n---\n\n# 2026-11-24 星期二\n\n## 今日重点\n\n- [x] 今天最重要的一件事\n\n## 记录\n\n- 真实日记内容\n',
        'utf8',
      )
      await writeFile(
        join(dir, 'inbox/tasks.md'),
        '---\ntype: tasks\ncreated: 2026-11-23\n---\n# 待办\n\n## 待办\n- [ ] 真实收集箱任务 @due(2026-12-11)\n',
        'utf8',
      )

      const dryReportPath = join(dir, 'dry-report.json')
      await execFileAsync(process.execPath, [CLEANUP_SCRIPT, '--vault', dir, '--dry-run', '--report', dryReportPath])
      const dryReport = JSON.parse(await readFile(dryReportPath, 'utf8'))
      assert.equal(dryReport.mode, 'dry-run')
      assert.equal(dryReport.before.total, 5)
      assert.equal(dryReport.after.total, 3)
      assert.equal(dryReport.removedCount, 2)
      assert.equal(dryReport.realTodosPreservedExactly, true)
      // Dry-run does not modify disk
      assert.ok((await readFile(join(dir, 'projects/demo.md'), 'utf8')).includes('第一项具体任务 @prio(high)'))

      const applyReportPath = join(dir, 'apply-report.json')
      await execFileAsync(process.execPath, [CLEANUP_SCRIPT, '--vault', dir, '--apply', '--report', applyReportPath])
      const applyReport = JSON.parse(await readFile(applyReportPath, 'utf8'))
      assert.equal(applyReport.mode, 'apply')
      assert.equal(applyReport.before.total, 5)
      assert.equal(applyReport.after.total, 3)
      assert.equal(applyReport.removedCount, 2)
      assert.equal(applyReport.realTodosPreservedExactly, true)

      const demoAfter = await readFile(join(dir, 'projects/demo.md'), 'utf8')
      assert.ok(!demoAfter.includes('- [x] 第一项具体任务 @prio(high)'))
      assert.ok(demoAfter.includes('- [ ] 真实待办 A @prio(high)'))
      assert.ok(demoAfter.includes('- [ ] 第一项具体任务（用户改过） @prio(high)'))

      const journalAfter = await readFile(join(dir, 'journal/2026/11/2026-11-24.md'), 'utf8')
      assert.ok(!journalAfter.includes('今天最重要的一件事'))
      assert.ok(journalAfter.includes('- 真实日记内容'))

      // Second apply is idempotent (0 removed)
      const secondReportPath = join(dir, 'second-report.json')
      await execFileAsync(process.execPath, [CLEANUP_SCRIPT, '--vault', dir, '--apply', '--report', secondReportPath])
      const secondReport = JSON.parse(await readFile(secondReportPath, 'utf8'))
      assert.equal(secondReport.removedCount, 0)
      assert.equal(secondReport.before.total, 3)
      assert.equal(secondReport.after.total, 3)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
