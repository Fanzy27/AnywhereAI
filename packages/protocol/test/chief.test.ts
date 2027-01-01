import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { LIMITS } from '../src/limits.ts'
import { PermissionTierSchema, tierAtLeast, LedgerEntrySchema, ChiefEventSchema, AgentToolErrorSchema, AGENT_TOOL_NAMES, CHIEF_TOOL_NAMES, CUSTOM_BOT_DEFAULT_TOOL_NAMES, ChiefEventKindSchema } from '../src/chief.ts'
import * as protocol from '../src/index.ts'

describe('limits', () => {
  test('answerValueMaxBytes is an explicit constant, independent of the digest caps', () => {
    assert.equal(LIMITS.answerValueMaxBytes, 40_000)
    assert.notEqual(LIMITS.answerValueMaxBytes, LIMITS.digest.replyText * 10 + 1)
    assert.equal(protocol.LIMITS.answerValueMaxBytes, LIMITS.answerValueMaxBytes)
    assert.equal(LIMITS.chief.boardChars, 2_500)
    assert.equal(LIMITS.chief.toolResultBytes, 8_192)
    assert.equal(LIMITS.chief.drilldownResultBytes, 32_768)
  })
})

describe('chief surface types', () => {
  test('tier order none < read < act', () => {
    const t = PermissionTierSchema.options
    assert.deepEqual([...t], ['none', 'read', 'act'])
    assert.deepEqual(t.map((h) => t.map((n) => tierAtLeast(h, n))), [[true, false, false], [true, true, false], [true, true, true]])
    assert.equal(PermissionTierSchema.safeParse('admin').success, false)
  })
  test('ledger entry / chief event / tool error shapes', () => {
    assert.ok(LedgerEntrySchema.safeParse({ id: 1, at: 1, actor: 'tok', tool: 'agent_send', kind: 'intent', summary: 'x', future: 1 }).success, 'loose')
    assert.equal(LedgerEntrySchema.safeParse({ id: 1, at: 1, actor: 'tok', tool: 'agent_send', kind: 'bogus', summary: 'x' }).success, false)
    assert.equal(LedgerEntrySchema.safeParse({ id: 1, at: 1, actor: 'tok', tool: 'agent_send', kind: 'intent', summary: 'x'.repeat(2_001) }).success, false)
    assert.ok(ChiefEventSchema.safeParse({ id: 3, at: 1, kind: 'turn_done', summary: 's', replySummary: 'r' }).success)
    assert.equal(ChiefEventSchema.safeParse({ id: 3, at: 1, kind: 'nope', summary: 's' }).success, false)
    assert.deepEqual([...ChiefEventKindSchema.options].sort(), ['agent_stuck', 'approval_waiting', 'confirmation_decided', 'report_handoff', 'task_candidate', 'task_done', 'task_failed', 'task_review', 'turn_done'])
    assert.ok(AgentToolErrorSchema.safeParse({ ok: false, code: 'E_FORK_UNSUPPORTED', message: 'm', retryable: false, hint: 'use digest' }).success)
    assert.equal(AgentToolErrorSchema.safeParse({ ok: true, code: 'E_X', message: 'm', retryable: false }).success, false)
    assert.equal(AgentToolErrorSchema.safeParse({ ok: false, code: 'lower', message: 'm', retryable: false }).success, false)
  })
  test('tool names are unique and cover the refined design surface', () => {
    assert.equal(new Set(AGENT_TOOL_NAMES).size, AGENT_TOOL_NAMES.length)
    assert.equal(AGENT_TOOL_NAMES.length, 37)
    assert.equal(CHIEF_TOOL_NAMES.length, 29)
    assert.equal(CUSTOM_BOT_DEFAULT_TOOL_NAMES.length, 11)
    for (const n of ['chief_board', 'project_board', 'project_dispatch', 'device_list', 'device_call', 'agent_list', 'session_list', 'session_outline', 'session_read', 'session_grep', 'agent_ask', 'agent_send', 'agent_stop', 'task_cancel', 'session_archive', 'proposal_create', 'review_request', 'inbox_request', 'ask_user', 'todo_add', 'project_status_update', 'project_escalate', 'candidate_resolve', 'reminder', 'schedule', 'watcher', 'pack', 'source_query', 'custom_source']) {
      assert.ok((AGENT_TOOL_NAMES as readonly string[]).includes(n), n)
    }
    assert.ok(!(CUSTOM_BOT_DEFAULT_TOOL_NAMES as readonly string[]).includes('todo_add'), 'custom subordinate bots must not receive todo_add')
    assert.ok(!(CUSTOM_BOT_DEFAULT_TOOL_NAMES as readonly string[]).includes('schedule'), 'custom subordinate bots must not receive schedule')
    assert.ok(!(CUSTOM_BOT_DEFAULT_TOOL_NAMES as readonly string[]).includes('watcher'), 'custom subordinate bots must not receive watcher')
    assert.ok(!(CUSTOM_BOT_DEFAULT_TOOL_NAMES as readonly string[]).includes('custom_source'), 'custom subordinate bots must not receive custom_source')
    for (const n of CHIEF_TOOL_NAMES) {
      assert.ok((AGENT_TOOL_NAMES as readonly string[]).includes(n), `chief tool in AGENT_TOOL_NAMES: ${n}`)
    }
    for (const n of CUSTOM_BOT_DEFAULT_TOOL_NAMES) {
      assert.ok((AGENT_TOOL_NAMES as readonly string[]).includes(n), `custom bot default tool in AGENT_TOOL_NAMES: ${n}`)
    }
    for (const n of ['todo_list', 'todo_mark', 'todo_unbind', 'browser_open', 'browser_click', 'agent_transcript', 'session_resume', 'device_tools', 'task_create', 'task_list', 'todo_launch', 'project_todo_add', 'candidate_to_todo', 'agent_sessions', 'agent_digest', 'project_sessions', 'session_open', 'reminder_list', 'pack_list']) {
      assert.ok(!(AGENT_TOOL_NAMES as readonly string[]).includes(n), `removed/merged tool should stay absent: ${n}`)
    }
  })
})
