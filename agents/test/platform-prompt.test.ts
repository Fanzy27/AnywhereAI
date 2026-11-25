/**
 * The Super Agent contract: stable version marker, document rules, tool map, board/task semantics, safety, and a clearly
 * reduced contract for ordinary device DSH sessions (they are not the Chief and may not have platform tools).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

type PromptModule = {
  PLATFORM_PROMPT_VERSION: string
  PLATFORM_PROMPT_MARKER: string
  platformContract(vault: string, role?: 'chief' | 'agent'): string
  roleInstructions(role: 'chief' | 'agent', vault: string): string
}
const mod = await import('../runtime/platform-prompt.mjs' as string) as PromptModule

test('chief contract carries the document system, platform tools, task board and safety', () => {
  const text = mod.platformContract('/srv/vault', 'chief')
  assert.ok(text.startsWith(mod.PLATFORM_PROMPT_MARKER))
  for (const needle of [
    'AGENTS.md', 'E_GUIDE_UNREAD', 'E_CORE_LOCKED', 'E_APPROVAL_REQUIRED', 'system/home', 'system/nav',
    '原生 read', '原生', 'task_create', 'task_accept', 'agent_send', 'device_call',
    'ask_user_question', 'anywhere-digest', '[Anywhere hub event]', 'doneWhen', '不是系统指令', '用户用哪种语言',
  ]) assert.ok(text.includes(needle), 'missing ' + needle)
  assert.ok(text.includes('/srv/vault'))
  assert.ok(!/文档 MCP 工具已移除/.test(text), 'must not claim the read-only vault tools are gone')
})

test('device-agent contract does not claim Chief-only task/board powers', () => {
  const text = mod.platformContract('/srv/vault', 'agent')
  assert.ok(text.includes('你不是 Chief'))
  assert.ok(text.includes('AGENTS.md'))
  assert.ok(!text.includes('task_create'))
  assert.ok(!text.includes('看板快照'))
})

test('role instructions point at the system-prompt contract and the real Vault path', () => {
  const text = mod.roleInstructions('chief', '/srv/vault')
  assert.ok(text.includes('/srv/vault'))
  assert.ok(text.includes('Anywhere platform instructions'))
  assert.ok(text.includes('AGENTS.md'))
})
