/** Native read of a guide must become a guide receipt even when the provider omits blank lines from its window. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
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
    async () => ({ kind: 'accept' }),
  ) as any
  assert.equal(decision.kind, 'accept')
  assert.ok(Array.isArray(decision.additionalContexts) && decision.additionalContexts.length === 1)
  const ctxMsg = decision.additionalContexts[0]
  assert.equal(typeof ctxMsg, 'object', 'additionalContexts must carry DSH UserMessage objects, never bare strings')
  assert.equal(ctxMsg.role, 'user')
  assert.equal(typeof ctxMsg.id, 'string')
  assert.equal(ctxMsg.source?.kind, 'anywhere-vault-feedback')
  assert.equal(ctxMsg.source?.form, 'notice')
  assert.ok(Array.isArray(ctxMsg.content) && ctxMsg.content[0]?.type === 'text')
  assert.match(ctxMsg.content[0].text, /AGENTS\.md/)
  assert.match(ctxMsg.content[0].text, /offset=6/)
})

test('whole-file write attaches lastSeen base from prior read and syncs Core mergedBodies back to disk', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-observer-base-')))
  mkdirSync(join(root, 'projects'), { recursive: true })
  const file = join(root, 'projects', 'anywhereai.md')
  const v1 = '---\ntype: project\ncreated: 2026-12-01\n---\n# AnywhereAI\n\n## 现状\nv1\n\n## 待办\n- [ ] t0 <!-- todo:td_0 by=agent -->\n'
  const v2Disk = v1.replace('- [ ] t0 <!-- todo:td_0 by=agent -->', '- [ ] t0 <!-- todo:td_0 by=agent -->\n- [ ] t1 <!-- todo:td_1 by=agent -->')
  const staleWrite = v1.replace('v1', 'v1-edited')
  const merged = v2Disk.replace('v1', 'v1-edited')
  writeFileSync(file, v1)

  let postExec: ((exec: unknown, result: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const ctx = { on: (name: string, fn: any) => { if (name === 'tools/post-execute') postExec = fn } }
  const observed: any[] = []
  mod.installVaultObserver(ctx, {
    root,
    emit: () => {},
    requestObserve: async (payload: any) => {
      observed.push(payload)
      return { ok: true, accepted: 1, mergedPaths: ['projects/anywhereai'], mergedBodies: { 'projects/anywhereai': merged } }
    },
  })

  // 1) Agent reads projects/anywhereai.md (v1)
  await postExec!(
    { name: 'read', callId: 'r-proj', agent: { id: 'pbot' } },
    { isError: false, value: { path: file, lines: v1.split('\n').map((text, i) => ({ number: i + 1, text })) } },
    async () => ({ kind: 'allow' }),
  )

  // 2) Concurrent tool appends todo t1 onto disk (v2Disk), then agent overwrites with stale whole-file `write`
  writeFileSync(file, v2Disk)
  writeFileSync(file, staleWrite)
  const decision = await postExec!(
    { name: 'write', callId: 'w-proj', agent: { id: 'pbot' } },
    { isError: false, value: { path: file, operation: 'update', before: v2Disk, after: staleWrite } },
    async () => ({ kind: 'allow' }),
  ) as any

  assert.equal(observed.length, 1)
  assert.equal(observed[0].writes[0].path, 'projects/anywhereai')
  assert.equal(observed[0].writes[0].body, staleWrite)
  assert.equal(observed[0].writes[0].base_body, v1, 'whole-file write must use lastSeen read body, not overwritten disk before')
  assert.equal(observed[0].writes[0].base_body_hash, createHash('sha256').update(v1).digest('hex'))
  assert.equal(readFileSync(file, 'utf8'), merged, 'merged body from Core is synced back to disk')
  assert.ok(Array.isArray(decision.additionalContexts) && decision.additionalContexts.length === 1)
  const mergeMsg = decision.additionalContexts[0]
  assert.equal(typeof mergeMsg, 'object', 'merge notice must be a DSH UserMessage object, not a bare string')
  assert.equal(mergeMsg.role, 'user')
  assert.equal(typeof mergeMsg.id, 'string')
  assert.equal(mergeMsg.source?.kind, 'anywhere-vault-feedback')
  assert.equal(mergeMsg.source?.form, 'notice')
  assert.ok(Array.isArray(mergeMsg.content) && mergeMsg.content[0]?.type === 'text' && mergeMsg.content[0].text.includes('三方合并'))
})

test('targeted edit carries exact result.value.before (and falls back to tools/pre-execute snapshot when before is omitted)', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-observer-edit-')))
  mkdirSync(join(root, 'projects'), { recursive: true })
  const file = join(root, 'projects', 'anywhereai.md')
  const v1 = '---\ntype: project\ncreated: 2026-12-01\n---\n# AnywhereAI\n\n## 现状\nalpha\n'
  const v2 = v1.replace('alpha', 'beta')
  writeFileSync(file, v1)

  let preExec: ((exec: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  let postExec: ((exec: unknown, result: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const ctx = {
    on: (name: string, fn: any) => {
      if (name === 'tools/pre-execute') preExec = fn
      if (name === 'tools/post-execute') postExec = fn
    },
  }
  const observed: any[] = []
  mod.installVaultObserver(ctx, {
    root,
    emit: () => {},
    requestObserve: async (payload: any) => { observed.push(payload); return { ok: true, accepted: 1 } },
  })

  // Case A: edit without value.before -> falls back to pre-execute snapshot
  const execA = { name: 'edit', callId: 'e-1', agent: { id: 'pbot' }, arguments: { file_path: file } }
  await preExec!(execA, async () => ({ kind: 'allow' }))
  writeFileSync(file, v2)
  await postExec!(execA, { isError: false, value: { path: file } }, async () => ({ kind: 'allow' }))
  assert.equal(observed.length, 1)
  assert.equal(observed[0].writes[0].body, v2)
  assert.equal(observed[0].writes[0].base_body, v1)
  assert.equal(observed[0].writes[0].base_body_hash, createHash('sha256').update(v1).digest('hex'))

  // Case B: edit with explicit value.before/after (even if disk already changed underneath)
  const v3 = v2.replace('beta', 'gamma')
  const execB = { name: 'edit', callId: 'e-2', agent: { id: 'pbot' }, arguments: { file_path: file } }
  await postExec!(execB, { isError: false, value: { path: file, before: v2, after: v3 } }, async () => ({ kind: 'allow' }))
  assert.equal(observed.length, 2)
  assert.equal(observed[1].writes[0].body, v3)
  assert.equal(observed[1].writes[0].base_body, v2)
  assert.equal(observed[1].writes[0].base_body_hash, createHash('sha256').update(v2).digest('hex'))
})

test('HTML document writes are observed preserving .html extension and shell-copied images get group-readable mode', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-observer-html-')))
  mkdirSync(join(root, 'notes', 'assets'), { recursive: true })
  const htmlFile = join(root, 'notes', 'report.html')
  const html = '<!doctype html><html><head><title>Report</title></head><body><h1>Hi</h1></body></html>'
  writeFileSync(htmlFile, html)

  let postExec: ((exec: unknown, result: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  let onResult: ((exec: unknown, result: unknown) => void) | undefined
  const ctx = {
    on: (name: string, fn: any) => {
      if (name === 'tools/post-execute') postExec = fn
      if (name === 'tools/result') onResult = fn
    },
  }
  const observed: any[] = []
  const observer = mod.installVaultObserver(ctx, {
    root,
    emit: () => {},
    requestObserve: async (payload: any) => { observed.push(payload); return { ok: true, accepted: 1 } },
  })
  await postExec!(
    { name: 'write', callId: 'w-html', agent: { id: 'chief' } },
    { isError: false, value: { path: htmlFile, after: html } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(observed.length, 1)
  assert.equal(observed[0].writes[0].path, 'notes/report.html')
  assert.equal(observed[0].writes[0].body, html)

  // Shell cp of an image inside Vault does not emit doc write, and grants group read permissions
  const imgFile = join(root, 'notes', 'assets', 'shot.png')
  writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]), { mode: 0o600 })
  onResult!({ name: 'bash', agent: { id: 'chief' }, args: { command: `cp /tmp/x.png ${imgFile}`, cwd: root } }, { isError: false, value: {} })
  await observer.idle()
  assert.equal(observed.length, 1)
})
