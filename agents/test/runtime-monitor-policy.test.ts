import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
// @ts-expect-error production runtime is plain ESM
import { MONITOR_MCP_TOOL, MONITOR_MCP_TOOLS, MONITOR_NATIVE_READ_TOOLS, MONITOR_DENY_REASON, isMonitorToolAllowed, enforceMonitorReadOnly } from '../runtime/monitor-policy.mjs'
// @ts-expect-error production runtime is plain ESM
import { platformContract } from '../runtime/platform-prompt.mjs'

function loadIsAgentLoopRequest() {
  const anchor = new URL('../../desktop/runtime/package.json', import.meta.url)
  if (!existsSync(anchor)) return undefined
  const req = createRequire(anchor)
  return req('@deepseek-ai/dsh-llm').isAgentLoopRequest as (req: unknown) => boolean
}

test('isMonitorToolAllowed permits native read-only file tools and exact 13 read-only/candidate mcp__anywhere__* tools only', () => {
  assert.equal(MONITOR_MCP_TOOL, 'mcp__anywhere__source_window_get')
  const expectedMcpTools = [
    'mcp__anywhere__source_window_get',
    'mcp__anywhere__source_query',
    'mcp__anywhere__source_windows_list',
    'mcp__anywhere__candidate_write',
    'mcp__anywhere__window_skip',
    'mcp__anywhere__notify_anywhere',
    'mcp__anywhere__project_board',
    'mcp__anywhere__project_sessions',
    'mcp__anywhere__agent_sessions',
    'mcp__anywhere__agent_digest',
    'mcp__anywhere__session_outline',
    'mcp__anywhere__session_read',
    'mcp__anywhere__session_grep',
  ]
  assert.equal(MONITOR_MCP_TOOLS.size, 13)
  assert.deepEqual([...MONITOR_MCP_TOOLS].sort(), [...expectedMcpTools].sort())

  for (const ok of ['read', 'read_image', 'glob', 'grep', ...expectedMcpTools]) {
    assert.equal(isMonitorToolAllowed(ok), true, `${ok} should be allowed`)
  }
  for (const blocked of [
    'write', 'edit', 'apply_patch', 'str_replace_editor', 'bash', 'shell', 'web_fetch', 'subagent', 'create_bot', 'message_bot',
    'mcp__anywhere__chief_board', 'mcp__anywhere__agent_list', 'mcp__anywhere__agent_ask',
    'mcp__anywhere__agent_send', 'mcp__anywhere__agent_stop', 'mcp__anywhere__session_open',
    'mcp__anywhere__project_dispatch', 'mcp__anywhere__project_todo_add', 'mcp__anywhere__project_status_update',
    'mcp__anywhere__project_escalate', 'mcp__anywhere__task_create', 'mcp__anywhere__proposal_create',
    'mcp__anywhere__device_call', 'mcp__other__tool', '',
  ]) {
    assert.equal(isMonitorToolAllowed(blocked), false, `${blocked} must be blocked`)
  }
  assert.ok(MONITOR_NATIVE_READ_TOOLS.has('read'))
  assert.ok(MONITOR_NATIVE_READ_TOOLS.has('glob'))
  assert.ok(MONITOR_NATIVE_READ_TOOLS.has('grep'))
  assert.equal(MONITOR_NATIVE_READ_TOOLS.has('write'), false)
  assert.equal(MONITOR_NATIVE_READ_TOOLS.has('edit'), false)
  assert.equal(MONITOR_NATIVE_READ_TOOLS.has('bash'), false)

  // Keep ops/provision-monitor.mjs TOOLS list strictly synchronized with MONITOR_MCP_TOOLS
  const provisionSource = readFileSync(new URL('../../ops/provision-monitor.mjs', import.meta.url), 'utf8')
  const toolsMatch = provisionSource.match(/const TOOLS = \[([\s\S]*?)\]/)
  assert.ok(toolsMatch, 'ops/provision-monitor.mjs must declare TOOLS array')
  const provisionedTools = [...toolsMatch![1]!.matchAll(/'([^']+)'/g)].map((m) => `mcp__anywhere__${m[1]}`)
  assert.deepEqual(provisionedTools.sort(), [...MONITOR_MCP_TOOLS].sort(), 'provision-monitor.mjs TOOLS must match MONITOR_MCP_TOOLS')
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
  assert.deepEqual(await guard({ name: 'mcp__anywhere__project_board' }, nextAllow), { kind: 'allow' })
  assert.deepEqual(await guard({ name: 'mcp__anywhere__project_sessions' }, nextAllow), { kind: 'allow' })
  assert.deepEqual(await guard({ name: 'mcp__anywhere__agent_sessions' }, nextAllow), { kind: 'allow' })
  assert.deepEqual(await guard({ name: 'mcp__anywhere__agent_digest' }, nextAllow), { kind: 'allow' })
  assert.deepEqual(await guard({ name: 'mcp__anywhere__session_outline' }, nextAllow), { kind: 'allow' })
  assert.deepEqual(await guard({ name: 'mcp__anywhere__session_read' }, nextAllow), { kind: 'allow' })
  assert.deepEqual(await guard({ name: 'mcp__anywhere__session_grep' }, nextAllow), { kind: 'allow' })

  for (const mutating of [
    'write', 'edit', 'apply_patch', 'bash', 'str_replace_editor', 'web_fetch', 'message_bot',
    'mcp__anywhere__chief_board', 'mcp__anywhere__agent_list', 'mcp__anywhere__agent_ask',
    'mcp__anywhere__agent_send', 'mcp__anywhere__project_dispatch', 'mcp__anywhere__task_create',
  ]) {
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

test('enforceMonitorReadOnly uses preset-scoped view(agent).restrictableNames, handles tools/change without looping, and strips own-layer tools in llm/stream', async () => {
  const restrictable = new Set(['read', 'glob', 'grep', 'write', 'edit', 'apply_patch', 'web_fetch'])
  const restrictions: Array<{ allow?: string[]; deny?: string[] }> = []
  const changeListeners: Array<() => void> = []
  const llmStreamListeners: Array<(opts: any, next: () => any) => any> = []
  const llmCalls: any[] = []

  const rootCtx = {
    get: (key: string) => key === 'llm'
      ? {
          stream: async (opts: any) => {
            llmCalls.push(opts)
            let idx = 0
            const run = (): any => {
              const fn = llmStreamListeners[idx++]
              if (!fn) return { streamed: opts.tools.map((t: any) => t.name) }
              return fn(opts, run)
            }
            return run()
          },
        }
      : undefined,
    on: (event: string, fn: any) => {
      if (event === 'llm/stream') llmStreamListeners.push(fn)
      return () => {}
    },
  }

  const session = { id: 'sess-mon-preset' }
  let effectCalls = 0
  const agent = {
    id: 'ag_monitor_preset',
    session,
    ctx: {
      root: rootCtx,
      get: (key: string) => key === 'tools'
        ? {
            // Simulates DSH 0.2.2: global definitions() without scope returns only ['present']
            definitions: (scope?: unknown) => scope === undefined ? [{ name: 'present' }] : [],
            view: () => ({ restrictableNames: restrictable }),
            restrict: (filter: { allow?: string[]; deny?: string[] }) => {
              restrictions.push(filter)
              // Simulate DSH emitting tools/change synchronously on restrict
              for (const fn of changeListeners) fn()
              return () => {}
            },
          }
        : undefined,
      on: (event: string, fn: any) => {
        if (event === 'tools/change') changeListeners.push(fn)
        return () => {}
      },
      effect: (fn: () => any) => { effectCalls += 1; fn() },
    },
  }

  const res = enforceMonitorReadOnly({ agent, rootTools: { definitions: () => [{ name: 'present' }] } })
  assert.deepEqual(res.allowedGlobal.sort(), ['glob', 'grep', 'read'])
  assert.ok(res.deniedGlobal.includes('write'))
  assert.equal(restrictions.length, 1, 'tools/change emitted by restrict must not loop')
  assert.equal(effectCalls, 1)

  // Repeated calls (same agent or refreshed wrapper for same session) must NOT stack ctx.effect disposers
  enforceMonitorReadOnly({ agent, rootTools: { definitions: () => [{ name: 'present' }] } })
  assert.equal(effectCalls, 1)

  // Adding a new allowed inherited tool re-applies restriction cleanly
  restrictable.add('read_image')
  for (const fn of changeListeners) fn()
  assert.equal(restrictions.length, 2)
  assert.ok(restrictions[1]!.allow!.includes('read_image'))

  // llm/stream strips own-layer tools (bash, pwsh, subagent, external mcp) while retaining read + mcp__anywhere__*
  // AND marks the filtered request synchronously on the very first turn with markAgentLoopRequest.
  const llm = rootCtx.get('llm')!
  const out = await llm.stream({
    sessionId: 'sess-mon-preset',
    tools: [
      { name: 'read' },
      { name: 'glob' },
      { name: 'write' },
      { name: 'bash' },
      { name: 'pwsh' },
      { name: 'subagent' },
      { name: 'mcp__anywhere__source_window_get' },
      { name: 'mcp__anywhere__candidate_write' },
      { name: 'mcp__anywhere__project_board' },
      { name: 'mcp__anywhere__session_outline' },
      { name: 'mcp__anywhere__chief_board' },
      { name: 'mcp__anywhere__agent_list' },
      { name: 'mcp__anywhere__agent_ask' },
      { name: 'mcp__anywhere__agent_send' },
      { name: 'mcp__extmon__secret_tool' },
    ],
  })
  assert.deepEqual(out.streamed, [
    'read',
    'glob',
    'mcp__anywhere__source_window_get',
    'mcp__anywhere__candidate_write',
    'mcp__anywhere__project_board',
    'mcp__anywhere__session_outline',
  ])
  assert.equal(llmCalls.length, 2, 're-invoked llm.stream once with filtered tools')
  const isAgentLoopRequest = loadIsAgentLoopRequest()
  if (isAgentLoopRequest) {
    assert.equal(isAgentLoopRequest(llmCalls[1]), true, 'filtered request must be marked via markAgentLoopRequest on the first turn')
  }

  // Unrelated session (e.g. Chief) is untouched by monitor filter
  const chiefOut = await llm.stream({
    sessionId: 'sess-chief',
    tools: [{ name: 'bash' }, { name: 'write' }, { name: 'mcp__extmon__secret_tool' }],
  })
  assert.deepEqual(chiefOut.streamed, ['bash', 'write', 'mcp__extmon__secret_tool'])
})
