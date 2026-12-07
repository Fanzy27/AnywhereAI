import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const loadTs = async <T = Record<string, any>>(rel: string): Promise<T> => {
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

test('mapAgent propagates needsLogin & loginHint cleanly and clears needsLogin when ready or offline', async () => {
  const { mapAgent } = await loadTs('../src/lib/api/mappers.ts')

  const needsLogin = mapAgent({
    id: 'cursor',
    deviceId: 'dev_1',
    deviceName: 'remote-box',
    deviceOnline: true,
    kind: 'cli',
    name: 'Cursor Agent',
    state: 'needs_login',
    loginHint: 'Run `cursor-agent login` in terminal',
    engine: { runtime: 'acp:cursor', version: '2026.12.01' },
  })
  assert.equal(needsLogin.state, 'blocked')
  assert.equal(needsLogin.needsLogin, true)
  assert.equal(needsLogin.loginHint, 'Run `cursor-agent login` in terminal')

  const ready = mapAgent({
    id: 'cursor',
    deviceId: 'dev_1',
    deviceName: 'remote-box',
    deviceOnline: true,
    kind: 'cli',
    name: 'Cursor Agent',
    state: 'ready',
    loginHint: 'Run `cursor-agent login` in terminal',
    engine: { runtime: 'acp:cursor', model: 'claude-4.5-opus' },
  })
  assert.equal(ready.state, 'idle')
  assert.equal(ready.needsLogin, undefined)

  const offline = mapAgent({
    id: 'cursor',
    deviceId: 'dev_1',
    deviceName: 'remote-box',
    deviceOnline: false,
    kind: 'cli',
    name: 'Cursor Agent',
    state: 'needs_login',
    loginHint: 'Run `cursor-agent login` in terminal',
    engine: { runtime: 'acp:cursor' },
  })
  assert.equal(offline.state, 'offline')
  assert.equal(offline.needsLogin, undefined)
})

test('buildLoginTerminalCommand generates accurate commands and interaction modes across CLIs', async () => {
  const { buildLoginTerminalCommand, buildResumeTerminalCommand } = await loadTs('../src/features/chat/terminalHandoff.ts')

  assert.deepEqual(buildLoginTerminalCommand('dev_1:cursor', 'acp:cursor'), {
    agent: 'cursor',
    command: 'cursor-agent login',
    mode: 'browser_oauth',
  })
  assert.deepEqual(buildLoginTerminalCommand('dev_1:codebuddy', 'acp:codebuddy'), {
    agent: 'codebuddy',
    command: 'codebuddy',
    mode: 'slash_login',
    followUp: '/login',
  })
  assert.deepEqual(buildLoginTerminalCommand('dev_1:antigravity', 'acp:antigravity'), {
    agent: 'antigravity',
    command: 'agy acp --login',
    mode: 'browser_oauth',
  })
  assert.deepEqual(buildLoginTerminalCommand('dev_1:claude', 'claude'), {
    agent: 'claude',
    command: 'claude login',
    mode: 'browser_oauth',
  })
  assert.deepEqual(buildLoginTerminalCommand('dev_1:codex', 'codex'), {
    agent: 'codex',
    command: 'codex login',
    mode: 'browser_oauth',
  })
  assert.deepEqual(buildLoginTerminalCommand('dev_1:dsh-acp', 'acp:dsh-acp'), {
    agent: 'dsh-acp',
    command: 'dsh',
    mode: 'cli_prompt',
  })
  assert.deepEqual(buildResumeTerminalCommand({ agentId: 'dev_1:dsh-acp', cwd: '/srv/project' }), {
    agent: 'dsh-acp',
    command: "cd '/srv/project' && dsh",
    label: 'Open DeepSeek Harness CLI',
  })
  assert.equal(buildResumeTerminalCommand({ agentId: 'dev_1:dsh', cwd: '/srv/project' }), null)
  // Custom ACP extracts backticked command without executing arbitrary prose
  assert.deepEqual(buildLoginTerminalCommand('dev_1:custom-bot', 'acp:custom-bot', 'Run `my-cli auth` in terminal'), {
    agent: 'custom-bot',
    command: 'my-cli auth',
    mode: 'cli_prompt',
  })
  assert.deepEqual(buildLoginTerminalCommand('dev_1:custom-plain', 'acp:custom-plain', 'Configure API key manually'), {
    agent: 'custom-plain',
    command: null,
    mode: 'cli_prompt',
  })
})
