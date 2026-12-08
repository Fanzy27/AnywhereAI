import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, symlinkSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error production runtime is plain ESM
import { REPORTER_MCP_TOOL, REPORTER_MCP_TOOLS, REPORTER_NATIVE_TOOLS, REPORTER_DENY_REASON, isReporterToolAllowed, isPathInsideVault, validateVaultWriteCall, enforceReporterPolicy } from '../runtime/reporter-policy.mjs'
// @ts-expect-error production runtime is plain ESM
import { DEFAULT_BOT_ROLE, REPORTER_BOT_NAME, ensureReporterBot, selectReporterWorkerBot } from '../runtime/bot-host.mjs'
// @ts-expect-error production runtime is plain ESM
import { platformContract } from '../runtime/platform-prompt.mjs'

function loadIsAgentLoopRequest() {
  const anchor = new URL('../../desktop/runtime/package.json', import.meta.url)
  if (!existsSync(anchor)) return undefined
  const req = createRequire(anchor)
  return req('@deepseek-ai/dsh-llm').isAgentLoopRequest as (req: unknown) => boolean
}

test('isReporterToolAllowed allows native read/write tools and exact 13 authorized reporter MCP tools only', () => {
  assert.equal(REPORTER_MCP_TOOL, 'mcp__anywhere__report_deliver')
  assert.equal(REPORTER_MCP_TOOLS.size, 13)
  for (const ok of [
    'read', 'glob', 'grep', 'write', 'edit', 'apply_patch',
    'mcp__anywhere__chief_board', 'mcp__anywhere__agent_list',
    'mcp__anywhere__session_list', 'mcp__anywhere__session_outline', 'mcp__anywhere__session_read',
    'mcp__anywhere__session_grep', 'mcp__anywhere__sources_list', 'mcp__anywhere__source_query',
    'mcp__anywhere__source_windows_list', 'mcp__anywhere__source_window_get',
    'mcp__anywhere__candidates_pending', 'mcp__anywhere__reminder', 'mcp__anywhere__report_deliver',
  ]) {
    assert.equal(isReporterToolAllowed(ok), true, `${ok} should be allowed`)
  }
  for (const blocked of [
    'bash', 'shell', 'web_fetch', 'subagent', 'message_bot', 'create_bot', 'browser_task',
    'mcp__anywhere__agent_send', 'mcp__anywhere__agent_digest', 'mcp__anywhere__task_list',
    'mcp__anywhere__task_create', 'mcp__anywhere__todo_add', 'mcp__anywhere__device_call',
    'mcp__anywhere__browser_open', 'mcp__other__tool', '',
  ]) {
    assert.equal(isReporterToolAllowed(blocked), false, `${blocked} must be blocked`)
  }
  assert.ok(REPORTER_NATIVE_TOOLS.has('write'))
  assert.ok(REPORTER_MCP_TOOLS.has('mcp__anywhere__report_deliver'))
})

test('Vault-only write path guard allows inside-vault writes and blocks outside paths, .. traversal, and symlink escapes', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-reporter-vault-'))
  const vault = join(root, 'vault')
  const outside = join(root, 'outside')
  mkdirSync(join(vault, 'journal', '2026', '11'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(outside, 'secret.txt'), 'nope')
  symlinkSync(outside, join(vault, 'escape-link'))

  try {
    assert.equal(isPathInsideVault(join(vault, 'journal/2026/11/2026-11-28.md'), vault, vault), true)
    assert.equal(isPathInsideVault('journal/2026/11/2026-11-28.md', vault, vault), true)
    assert.equal(isPathInsideVault(join(outside, 'secret.txt'), vault, vault), false)
    assert.equal(isPathInsideVault('../outside/secret.txt', vault, vault), false)
    assert.equal(isPathInsideVault(join(vault, 'escape-link', 'secret.txt'), vault, vault), false, 'symlink escape must be blocked')

    // apply_patch with mixed inside + outside files must be rejected
    const badPatch = [
      '*** Begin Patch',
      '*** Update File: journal/2026/11/2026-11-28.md',
      '*** Add File: ../outside/evil.md',
      '*** End Patch',
    ].join('\n')
    assert.equal(validateVaultWriteCall('apply_patch', { patch: badPatch }, vault, vault).ok, false)

    const goodPatch = [
      '*** Begin Patch',
      '*** Add File: journal/2026/11/2026-11-28.md',
      '*** End Patch',
    ].join('\n')
    assert.equal(validateVaultWriteCall('apply_patch', { patch: goodPatch }, vault, vault).ok, true)

    // Missing path fails closed
    assert.equal(validateVaultWriteCall('write', {}, vault, vault).ok, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('enforceReporterPolicy locks tools, sandbox, Vault-only pre-execute guard, and reporter prompt (idempotent)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-reporter-policy-'))
  const vault = join(root, 'vault')
  mkdirSync(vault, { recursive: true })

  try {
    const globalToolsList = [
      { name: 'read' }, { name: 'glob' }, { name: 'grep' },
      { name: 'write' }, { name: 'edit' }, { name: 'apply_patch' },
      { name: 'bash' }, { name: 'web_fetch' }, { name: 'subagent' }, { name: 'message_bot' },
    ]
    const restrictions: Array<{ allow?: string[]; deny?: string[] }> = []
    const preExecuteHandlers: Array<(exec: any, next: () => Promise<any>) => Promise<any>> = []
    const sandboxModes: Array<{ session: unknown; mode: string }> = []
    const promptSections: Array<{ name: string; order: number; text: string }> = []

    const session = { id: 'sess-reporter', cwd: vault }
    const agent = {
      id: 'ag_reporter',
      session,
      ctx: {
        get: (key: string) => key === 'tools'
          ? {
              definitions: () => globalToolsList,
              restrict: (filter: { allow?: string[]; deny?: string[] }) => { restrictions.push(filter); return () => {} },
            }
          : undefined,
        on: (event: string, fn: any) => { if (event === 'tools/pre-execute') preExecuteHandlers.push(fn); return () => {} },
        effect: (fn: () => void) => { fn() },
        systemPrompt: { section: (s: any) => { promptSections.push(s); return () => {} } },
      },
    }

    const contractText = platformContract(vault, 'reporter')
    const first = enforceReporterPolicy({
      agent,
      setSandboxMode: (s: unknown, mode: string) => sandboxModes.push({ session: s, mode }),
      vault,
      contractText,
    })
    assert.equal(first.alreadyApplied, false)
    assert.deepEqual(first.allowedGlobal.sort(), ['apply_patch', 'edit', 'glob', 'grep', 'read', 'write'])
    assert.ok(first.deniedGlobal.includes('bash'))
    assert.ok(first.deniedGlobal.includes('subagent'))
    assert.deepEqual(sandboxModes, [{ session, mode: 'workspace-write' }])

    const guard = preExecuteHandlers[0]!
    const nextAllow = async () => ({ kind: 'allow' })
    assert.equal((await guard({ name: 'read', input: { path: '/etc/hosts' } }, nextAllow)).kind, 'deny')
    assert.deepEqual(await guard({ name: 'read', input: { path: join(vault, 'journal/2026/11/2026-11-28.md') } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__report_deliver', input: { run_id: 'rpt_1' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'write', input: { path: join(vault, 'journal/2026/11/2026-11-28.md') } }, nextAllow), { kind: 'allow' })
    assert.equal((await guard({ name: 'write', input: { path: join(vault, 'bots/org.md') } }, nextAllow)).kind, 'deny')

    const deniedOutside = await guard({ name: 'write', input: { path: join(root, 'outside.md') } }, nextAllow)
    assert.equal(deniedOutside.kind, 'deny')

    const deniedBash = await guard({ name: 'bash', input: { cmd: 'rm -rf /' } }, nextAllow)
    assert.equal(deniedBash.kind, 'deny')
    assert.equal(deniedBash.reason, REPORTER_DENY_REASON)

    assert.equal(promptSections.length, 1)
    assert.match(promptSections[0]!.text, /简报Bot/)

    // Idempotent second call
    const second = enforceReporterPolicy({ agent, vault, contractText })
    assert.equal(second.alreadyApplied, true)
    assert.equal(restrictions.length, 1)
    assert.equal(preExecuteHandlers.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('ensureReporterBot provisions 报告员 idempotently and selectReporterWorkerBot resolves by id or name', async () => {
  const created: any[] = []
  let bots: any[] = []
  const api = async (endpoint: string, payload: any) => {
    if (endpoint === 'state') return { bots }
    if (endpoint === 'create-bot') {
      const bot = { id: 'ag_reporter_1', sessionId: 's_rep_main', ...payload }
      created.push(bot)
      bots = [bot]
      return bot
    }
    return {}
  }
  const fetchImpl = async () => new Response(JSON.stringify({ token: 'aat_rep_token_1' }), { status: 200 })

  const r1 = await ensureReporterBot({
    api,
    provider: 'openai',
    defaultModel: 'gpt-5',
    reporterInstructions: 'reporter prompt',
    workDir: '/srv/vault',
    hubUrl: 'http://hub.local',
    chiefToken: 'aat_chief',
    fetchImpl,
  })
  assert.equal(created.length, 1)
  assert.equal(r1.bot.name, REPORTER_BOT_NAME)
  assert.equal(r1.bot.role, DEFAULT_BOT_ROLE)
  assert.equal(r1.reporterToken, 'aat_rep_token_1')

  // Second run reuses existing bot
  const r2 = await ensureReporterBot({
    api,
    provider: 'openai',
    defaultModel: 'gpt-5',
    reporterInstructions: 'reporter prompt',
    workDir: '/srv/vault',
    hubUrl: 'http://hub.local',
    chiefToken: 'aat_chief',
    fetchImpl,
  })
  assert.equal(created.length, 1)
  assert.equal(r2.reporterAgentId, 'ag_reporter_1')

  const picked = selectReporterWorkerBot({ bots, reporterAgentId: 'ag_reporter_1' })
  assert.equal(picked?.id, 'ag_reporter_1')
})

test('enforceReporterPolicy uses preset-scoped restrictableNames and strips bash/pwsh/subagent/external MCP in llm/stream while keeping Vault write & reporter MCP tools', async () => {
  const restrictable = new Set(['read', 'glob', 'grep', 'write', 'edit', 'apply_patch', 'web_fetch'])
  const restrictions: Array<{ allow?: string[]; deny?: string[] }> = []
  const llmStreamListeners: Array<(opts: any, next: () => any) => any> = []
  const llmCalls: any[] = []
  let effectCalls = 0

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

  const agent = {
    id: 'ag_reporter_preset',
    session: { id: 'sess-rep-preset' },
    ctx: {
      root: rootCtx,
      get: (key: string) => key === 'tools'
        ? {
            definitions: (scope?: unknown) => scope === undefined ? [{ name: 'present' }] : [],
            view: () => ({ restrictableNames: restrictable }),
            restrict: (filter: { allow?: string[]; deny?: string[] }) => { restrictions.push(filter); return () => {} },
          }
        : undefined,
      on: () => () => {},
      effect: (fn: () => any) => { effectCalls += 1; fn() },
    },
  }

  const res = enforceReporterPolicy({ agent, rootTools: { definitions: () => [{ name: 'present' }] }, vault: '/tmp/vault' })
  assert.deepEqual(res.allowedGlobal.sort(), ['apply_patch', 'edit', 'glob', 'grep', 'read', 'write'])
  assert.ok(res.deniedGlobal.includes('web_fetch'))
  assert.equal(restrictions.length, 1)
  assert.equal(effectCalls, 1)

  // Repeated enforceReporterPolicy calls must NOT stack ctx.effect disposers
  enforceReporterPolicy({ agent, rootTools: { definitions: () => [{ name: 'present' }] }, vault: '/tmp/vault' })
  assert.equal(effectCalls, 1)

  const llm = rootCtx.get('llm')!
  const out = await llm.stream({
    sessionId: 'sess-rep-preset',
    tools: [
      { name: 'read' },
      { name: 'write' },
      { name: 'bash' },
      { name: 'pwsh' },
      { name: 'subagent' },
      { name: 'mcp__anywhere__report_deliver' },
      { name: 'mcp__anywhere__agent_list' },
      { name: 'mcp__anywhere__agent_send' },
      { name: 'mcp__extrep__echo' },
    ],
  })
  assert.deepEqual(out.streamed, ['read', 'write', 'mcp__anywhere__report_deliver', 'mcp__anywhere__agent_list'])
  assert.equal(llmCalls.length, 2)
  const isAgentLoopRequest = loadIsAgentLoopRequest()
  if (isAgentLoopRequest) {
    assert.equal(isAgentLoopRequest(llmCalls[1]), true, 'filtered request must be marked via markAgentLoopRequest on the first turn')
  }
})
