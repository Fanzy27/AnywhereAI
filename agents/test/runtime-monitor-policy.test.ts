import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error production runtime is plain ESM
import { MONITOR_MCP_TOOL, MONITOR_NATIVE_READ_TOOLS, MONITOR_DENY_REASON, isMonitorToolAllowed, enforceMonitorReadOnly } from '../runtime/monitor-policy.mjs'
// @ts-expect-error production runtime is plain ESM
import { platformContract } from '../runtime/platform-prompt.mjs'

test('isMonitorToolAllowed permits native read-only file tools and mcp__anywhere__* only', () => {
  assert.equal(MONITOR_MCP_TOOL, 'mcp__anywhere__source_window_get')
  for (const ok of ['read', 'read_image', 'glob', 'grep', 'mcp__anywhere__source_window_get', 'mcp__anywhere__source_query', 'mcp__anywhere__candidate_write', 'mcp__anywhere__window_skip', 'mcp__anywhere__notify_anywhere']) {
    assert.equal(isMonitorToolAllowed(ok), true, `${ok} should be allowed`)
  }
  for (const blocked of ['write', 'edit', 'apply_patch', 'str_replace_editor', 'bash', 'shell', 'web_fetch', 'subagent', 'create_bot', 'message_bot', 'mcp__other__tool', '']) {
    assert.equal(isMonitorToolAllowed(blocked), false, `${blocked} must be blocked`)
  }
  assert.ok(MONITOR_NATIVE_READ_TOOLS.has('read'))
  assert.ok(MONITOR_NATIVE_READ_TOOLS.has('glob'))
  assert.ok(MONITOR_NATIVE_READ_TOOLS.has('grep'))
})

test('enforceMonitorReadOnly applies all four layers: tool allowlist, read-only sandbox, pre-execute guard, prompt override (idempotent)', async () => {
  const globalToolsList = [
    { name: 'read' }, { name: 'glob' }, { name: 'grep' }, { name: 'read_image' },
    { name: 'write' }, { name: 'edit' }, { name: 'apply_patch' }, { name: 'bash' },
    { name: 'web_fetch' }, { name: 'subagent' }, { name: 'message_bot' },
  ]
  const restrictions: Array<{ allow?: string[]; deny?: string[] }> = []
  const preExecuteHandlers: Array<(exec: { name: string }, next: () => Promise<any>) => Promise<any>> = []
  const sandboxModes: Array<{ session: unknown; mode: string }> = []
  const promptSections: Array<{ name: string; order: number; interpolate: boolean; text: string }> = []

  const session = { id: 'sess-monitor' }
  const agent = {
    id: 'ag_monitor',
    session,
    ctx: {
      get: (key: string) => key === 'tools'
        ? {
            definitions: () => globalToolsList,
            restrict: (filter: { allow?: string[]; deny?: string[] }) => { restrictions.push(filter); return () => {} },
          }
        : undefined,
      on: (event: string, fn: (exec: { name: string }, next: () => Promise<any>) => Promise<any>) => {
        if (event === 'tools/pre-execute') preExecuteHandlers.push(fn)
        return () => {}
      },
      effect: (fn: () => void) => { fn() },
      systemPrompt: {
        section: (s: { name: string; order: number; interpolate: boolean; text: string }) => { promptSections.push(s); return () => {} },
      },
    },
  }

  const setSandboxMode = (s: unknown, mode: string) => { sandboxModes.push({ session: s, mode }) }
  const contractText = platformContract('/srv/vault', 'monitor')

  const first = enforceMonitorReadOnly({ agent, setSandboxMode, contractText })
  assert.equal(first.alreadyApplied, false)
  assert.deepEqual(first.allowedGlobal.sort(), ['glob', 'grep', 'read', 'read_image'])
  assert.ok(first.deniedGlobal.includes('write'))
  assert.ok(first.deniedGlobal.includes('edit'))
  assert.ok(first.deniedGlobal.includes('apply_patch'))
  assert.ok(first.deniedGlobal.includes('bash'))
  assert.equal(first.sandboxReadOnly, true)
  assert.equal(first.guarded, true)
  assert.equal(first.promptOverridden, true)

  // 1) Global tool restriction hides mutating tools while keeping read-only tools
  assert.equal(restrictions.length, 1)
  assert.deepEqual([...restrictions[0]!.allow!].sort(), ['glob', 'grep', 'read', 'read_image'])

  // 2) Session sandbox set to read-only
  assert.deepEqual(sandboxModes, [{ session, mode: 'read-only' }])

  // 3) Pre-execute guard allows native read + mcp__anywhere__* and hard-denies write/edit/bash/etc.
  assert.equal(preExecuteHandlers.length, 1)
  const guard = preExecuteHandlers[0]!
  const nextAllow = async () => ({ kind: 'allow' })
  assert.deepEqual(await guard({ name: 'read' }, nextAllow), { kind: 'allow' })
  assert.deepEqual(await guard({ name: 'glob' }, nextAllow), { kind: 'allow' })
  assert.deepEqual(await guard({ name: 'grep' }, nextAllow), { kind: 'allow' })
  assert.deepEqual(await guard({ name: 'mcp__anywhere__source_window_get' }, nextAllow), { kind: 'allow' })
  assert.deepEqual(await guard({ name: 'mcp__anywhere__candidate_write' }, nextAllow), { kind: 'allow' })

  for (const mutating of ['write', 'edit', 'apply_patch', 'bash', 'str_replace_editor', 'web_fetch', 'message_bot']) {
    const decision = await guard({ name: mutating }, nextAllow)
    assert.equal(decision.kind, 'deny', `${mutating} must be denied at pre-execute`)
    assert.equal(decision.reason, MONITOR_DENY_REASON)
  }

  // 4) System prompt shadows anywhere-platform-contract with monitor contract
  assert.equal(promptSections.length, 1)
  assert.equal(promptSections[0]!.name, 'anywhere-platform-contract')
  assert.equal(promptSections[0]!.order, 640)
  assert.match(promptSections[0]!.text, /信息源监控员/)

  // 5) Second call on the same agent is a no-op (no duplicate listeners/restrictions/sections)
  const second = enforceMonitorReadOnly({ agent, setSandboxMode, contractText })
  assert.equal(second.alreadyApplied, true)
  assert.equal(restrictions.length, 1)
  assert.equal(sandboxModes.length, 1)
  assert.equal(preExecuteHandlers.length, 1)
  assert.equal(promptSections.length, 1)
})
