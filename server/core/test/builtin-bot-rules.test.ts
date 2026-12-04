import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, stopShared } from './helpers.ts'
import { loadActiveBuiltinBotPrompt, MAX_BUILTIN_BOT_RULE_CHARS } from '../src/bots/builtin-rules.ts'
import { buildExtractMessages, buildScreenMessages, type WindowPacket } from '../src/extract/prompts.ts'
import { buildReportHandoffWakeText, buildReportWorkerPrompt, type ReportKind } from '../src/reports/prompts.ts'
import { DailyDigest } from '../src/digest/daily.ts'

after(async () => { await stopShared() })

function tmpDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'aa-bot-rules-test-'))
}

test('built-in bot rules API persists monitor/reporter prompts, enforces auth & bounds, and toggles active state without erasing text', async () => {
  const dataDir = tmpDataDir()
  const env = await makeEnv({ AA_DATA_DIR: dataDir })
  try {
    // 1) Initial GET returns empty defaults for both built-in bots
    const init = await env.http('GET', '/api/v1/builtin-bots/rules')
    assert.equal(init.status, 200)
    assert.equal(init.body.rules.monitor.enabled, true)
    assert.equal(init.body.rules.monitor.prompt, '')
    assert.equal(init.body.rules.reporter.enabled, true)
    assert.equal(init.body.rules.reporter.prompt, '')

    // 2) PUT reporter custom rule
    const repPrompt = '- 按项目分组，突出风险项\n- 控制在 400 字以内'
    const putRep = await env.http('PUT', '/api/v1/builtin-bots/reporter/rules', {
      body: { prompt: repPrompt, enabled: true },
    })
    assert.equal(putRep.status, 200)
    assert.equal(putRep.body.rule.botKey, 'reporter')
    assert.equal(putRep.body.rule.prompt, repPrompt)
    assert.equal(putRep.body.rule.enabled, true)
    assert.equal(typeof putRep.body.rule.updatedAt, 'number')
    assert.equal(await loadActiveBuiltinBotPrompt(env.db, 'reporter'), repPrompt)

    // 3) PUT monitor rule then pause it via enabled=false -> prompt stays stored, active loader returns ''
    const monPrompt = '- 忽略日常群聊打卡与表情\n- 合同和发票消息优先生成高优待办'
    const putMon = await env.http('PUT', '/api/v1/builtin-bots/monitor/rules', {
      body: { prompt: monPrompt, enabled: true },
    })
    assert.equal(putMon.status, 200)
    assert.equal(await loadActiveBuiltinBotPrompt(env.db, 'monitor'), monPrompt)

    const pauseMon = await env.http('PUT', '/api/v1/builtin-bots/monitor/rules', {
      body: { enabled: false },
    })
    assert.equal(pauseMon.status, 200)
    assert.equal(pauseMon.body.rule.enabled, false)
    assert.equal(pauseMon.body.rule.prompt, monPrompt)
    assert.equal(await loadActiveBuiltinBotPrompt(env.db, 'monitor'), '')

    // Re-enable restores active prompt
    const resumeMon = await env.http('PUT', '/api/v1/builtin-bots/monitor/rules', {
      body: { enabled: true },
    })
    assert.equal(resumeMon.status, 200)
    assert.equal(await loadActiveBuiltinBotPrompt(env.db, 'monitor'), monPrompt)

    // 4) Validation: invalid bot key & prompt exceeding MAX_BUILTIN_BOT_RULE_CHARS
    const badKey = await env.http('PUT', '/api/v1/builtin-bots/chief/rules', {
      body: { prompt: 'nope' },
    })
    assert.equal(badKey.status, 400)

    const tooLong = await env.http('PUT', '/api/v1/builtin-bots/reporter/rules', {
      body: { prompt: 'x'.repeat(MAX_BUILTIN_BOT_RULE_CHARS + 1) },
    })
    assert.equal(tooLong.status, 400)

    // 5) Scope enforcement: read-only client token can GET (200) but cannot PUT (403)
    const roClient = await env.pairDevice('ro-viewer', 'client', 'read')
    const roGet = await env.http('GET', '/api/v1/builtin-bots/rules', { token: roClient.token })
    assert.equal(roGet.status, 200)
    assert.equal(roGet.body.rules.reporter.prompt, repPrompt)

    const roPut = await env.http('PUT', '/api/v1/builtin-bots/reporter/rules', {
      token: roClient.token,
      body: { prompt: 'unauthorized overwrite' },
    })
    assert.equal(roPut.status, 403)
  } finally {
    await env.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('custom rules are injected into monitor prompts, all 5 report prompt kinds, handoff wake text, and DailyDigest fallback', async () => {
  const dataDir = tmpDataDir()
  const env = await makeEnv({ AA_DATA_DIR: dataDir })
  try {
    const monRule = '始终保留发票报销与上线发布告警，跳过所有早安打卡'
    const repRule = '必须包含「明日 Top 3 优先事项」并按项目分组'

    // 1) Monitor extract + screen prompts
    const packet: WindowPacket = {
      windowId: 'win_1',
      source: { id: 'src_1', kind: 'wechat', name: '微信群' },
      subject: { id: 'sub_1', kind: 'group', label: '研发群' },
      range: { from: '2026-12-04T00:00:00Z', to: '2026-12-04T01:00:00Z' },
      events: [{ id: 1, externalId: 'ext_1', at: '2026-12-04T00:15:00Z', actor: 'Alice', text: '今天发布前需要确认发票', kind: 'message' }],
      structure: 'inbox/tasks.md',
      similar: [],
      todoDocs: ['inbox/tasks'],
      customRules: monRule,
    }
    const extractMsgs = buildExtractMessages(packet)
    assert.ok(extractMsgs[0]?.content.includes('用户自定义规则'))
    assert.ok(extractMsgs[0]?.content.includes(monRule))

    const screenMsgs = buildScreenMessages(packet)
    assert.ok(screenMsgs[0]?.content.includes('用户自定义规则'))
    assert.ok(screenMsgs[0]?.content.includes(monRule))

    // Without customRules, section is omitted
    const plainMsgs = buildExtractMessages({ ...packet, customRules: undefined })
    assert.ok(!plainMsgs[0]?.content.includes('用户自定义规则'))

    // 2) All 5 periodic report kinds + handoff wake text
    const kinds: ReportKind[] = ['morning_brief', 'evening_brief', 'daily_digest', 'weekly_review', 'monthly_review']
    for (const reportKind of kinds) {
      const prompt = await buildReportWorkerPrompt({
        db: env.db,
        runId: `run_${reportKind}`,
        reportKind,
        date: '2026-12-04',
        timezone: 'Asia/Shanghai',
        periodKey: reportKind === 'weekly_review' ? '2026-W49' : reportKind === 'monthly_review' ? '2026-12' : '2026-12-04',
        targetDocPath: 'journal/2026-12-04',
        customRules: repRule,
      })
      assert.ok(prompt.includes('用户自定义规则'), `${reportKind} prompt missing custom rules header`)
      assert.ok(prompt.includes(repRule), `${reportKind} prompt missing custom rule body`)
    }

    const wakeText = buildReportHandoffWakeText({
      runId: 'run_wake_1',
      reportKind: 'daily_digest',
      periodKey: '2026-12-04',
      workerSessionId: 'ses_rep_1',
      headline: '今日完成两项功能',
      handoffMarkdown: '今日完成了每日 Token 消耗统计面板和内置 Bot 规则配置，后端与前端测试均已补充完毕并准备验证。',
      docsUpdated: [{ path: 'journal/2026-12-04', title: '2026-12-04 日记' }],
      keyHighlights: ['完成统计面板'],
      followUps: ['回归验证'],
      needsUserDecision: [],
      customRules: repRule,
    })
    assert.ok(wakeText.includes('用户对报告的自定义规则'))
    assert.ok(wakeText.includes(repRule))

    // 3) Fallback DailyDigest.buildPrompt reads active reporter rule from DB
    await env.core.builtinBotRules.update('reporter', { prompt: repRule, enabled: true }, 'test')
    const dd = new DailyDigest(env.db, env.hub.log)
    const builtActive = await dd.buildPrompt('2026-12-04', 'Asia/Shanghai')
    assert.ok(builtActive.includes('用户自定义规则'))
    assert.ok(builtActive.includes(repRule))

    // Pausing the rule omits it from DailyDigest.buildPrompt
    await env.core.builtinBotRules.update('reporter', { enabled: false }, 'test')
    const builtPaused = await dd.buildPrompt('2026-12-04', 'Asia/Shanghai')
    assert.ok(!builtPaused.includes(repRule))
  } finally {
    await env.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
