/** Native read of a guide must become a guide receipt even when the provider omits blank lines from its window. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realpathSync } from 'node:fs'

type Observer = {
  installVaultObserver(
    ctx: unknown,
    opts: { root: string; emit: (m: unknown) => void; requestObserve?: (p: unknown, timeoutMs?: number) => Promise<unknown> },
  ): { idle(): Promise<unknown> }
}
const mod = await import('../runtime/vault-observer.mjs' as string) as Observer

const guide = ['---', 'type: guide', '---', '# Rules', '', '1. read first', '', '2. write tools only', ''].join('\n')

function harness(body: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-observer-')))
  const file = join(root, 'AGENTS.md'); writeFileSync(file, body)
  const emitted: unknown[] = []
  let handler: ((exec: unknown, result: unknown) => void) | undefined
  const ctx = { on: (name: string, fn: (exec: unknown, result: unknown) => void) => { if (name === 'tools/result') handler = fn } }
  const observer = mod.installVaultObserver(ctx, { root, emit: (m) => emitted.push(m) })
  return { root, file, emitted, observer, fire: async (result: unknown) => { handler?.({ name: 'read', agent: { id: 'a1' } }, result); await observer.idle() } }
}

test('a full-file read window records the guide receipt even if blank lines are omitted from lines[]', async () => {
  const h = harness(guide)
  const lines = guide.split('\n').map((text, i) => ({ number: i + 1, text })).filter((l) => l.text !== '')
  await h.fire({ isError: false, value: { path: h.file, offset: 1, totalLines: 10, lines } })
  assert.equal(h.emitted.filter((m) => (m as { reads?: unknown[] }).reads?.length).length, 1)
  const obs = h.emitted.find((m) => (m as { reads?: unknown[] }).reads?.length) as { reads: { path: string; body: string }[] }
  assert.deepEqual(obs.reads, [{ path: 'AGENTS.md', body: guide }])
})

test('a truncated read window does not record a receipt', async () => {
  const h = harness(guide)
  const lines = guide.split('\n').slice(0, 4).map((text, i) => ({ number: i + 1, text }))
  await h.fire({ isError: false, value: { path: h.file, offset: 1, totalLines: 10, lines } })
  assert.equal(h.emitted.filter((m) => (m as { reads?: unknown[] }).reads?.length).length, 0)
})

test('shell redirection writes are observed and attributed to the session', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-observer-shell-')))
  mkdirSync(join(root, 'inbox'), { recursive: true })
  const file = join(root, 'inbox', 'tasks.md')
  writeFileSync(file, '# Tasks\n')
  const emitted: unknown[] = []
  let handler: ((exec: unknown, result: unknown) => void) | undefined
  const ctx = { on: (name: string, fn: (exec: unknown, result: unknown) => void) => { if (name === 'tools/result') handler = fn } }
  const observer = mod.installVaultObserver(ctx, { root, emit: (m) => emitted.push(m) })
  writeFileSync(file, '# Tasks\n- [ ] x\n')
  handler?.({ name: 'bash', agent: { id: 'a1' }, args: { command: `printf '# Tasks\\n- [ ] x\\n' > ${file}`, cwd: root } }, { isError: false, value: {} })
  await observer.idle()
  const obs = emitted.find((m) => (m as { writes?: unknown[] }).writes?.length) as { writes: { path: string; body: string }[] }
  assert.deepEqual(obs.writes, [{ path: 'inbox/tasks', body: '# Tasks\n- [ ] x\n' }])
})

test('tools/post-execute synchronously blocks invalid Vault writes inside the same tool call and avoids duplicate tools/result emits', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-observer-sync-')))
  mkdirSync(join(root, 'projects'), { recursive: true })
  const file = join(root, 'projects', 'rl.md')
  writeFileSync(file, '---\ntype: project\ncreated: 2026-11-27\n---\n# RL\n\n## 目标\nx\n')
  const emitted: unknown[] = []
  let postExec: ((exec: unknown, result: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  let onResult: ((exec: unknown, result: unknown) => void) | undefined
  const ctx = {
    on: (name: string, fn: any) => {
      if (name === 'tools/post-execute') postExec = fn
      if (name === 'tools/result') onResult = fn
    },
  }
  const observed: unknown[] = []
  const observer = mod.installVaultObserver(ctx, {
    root,
    emit: (m) => emitted.push(m),
    requestObserve: async (payload) => {
      observed.push(payload)
      return { ok: false, code: 'E_DOC_INVALID', paths: ['projects/rl'], feedback: '缺少 ## 近期日志' }
    },
  })
  const exec = { name: 'write', callId: 'call-1', agent: { id: 'a1' } }
  const res = { isError: false, value: { path: file } }
  const decision = await postExec!(exec, res, async () => ({ kind: 'allow' })) as any
  assert.equal(decision.kind, 'block')
  assert.equal(decision.info.code, 'E_DOC_INVALID')
  assert.match(decision.feedback[0].text, /近期日志/)
  assert.equal(observed.length, 1)

  // Subsequent tools/result for the same callId must NOT emit a duplicate vault-observation
  onResult!(exec, res)
  await observer.idle()
  assert.equal(emitted.length, 0)
})

test('tools/post-execute warns immediately via additionalContexts when an AGENTS.md read is truncated', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-observer-trunc-')))
  const file = join(root, 'AGENTS.md')
  writeFileSync(file, guide)
  let postExec: ((exec: unknown, result: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const ctx = { on: (name: string, fn: any) => { if (name === 'tools/post-execute') postExec = fn } }
  mod.installVaultObserver(ctx, { root, emit: () => {}, requestObserve: async () => ({ ok: true }) })
  const lines = guide.split('\n').slice(0, 4).map((text, i) => ({ number: i + 1, text }))
  const decision = await postExec!(
    { name: 'read', callId: 'r-1', agent: { id: 'a1' } },
    { isError: false, value: { path: file, offset: 1, totalLines: 9, lines } },
    async () => ({ kind: 'allow' }),
  ) as any
  assert.equal(decision.kind, 'allow')
  assert.ok(Array.isArray(decision.additionalContexts) && decision.additionalContexts.length === 1)
  assert.match(decision.additionalContexts[0], /AGENTS\.md/)
  assert.match(decision.additionalContexts[0], /offset=6/)
})
