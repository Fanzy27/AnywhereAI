import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  findClaudeTranscriptFile,
  importClaudeTranscript,
  resetStoreScanMemo,
  resetTranscriptImportCache,
  scanNativeAcpStores,
} from '../src/discovery/transcript-import.ts'
import { createRemoteDiscoveryBridge } from '../src/remote/index.ts'
import type { SshTransport } from '../src/remote/ssh-transport.ts'
import type { ImportedHistoryBatch } from '../src/adapters/types.ts'

const REF = 'cache-ses-1'

function claudeLines(from: number, count: number, cwd = '/work/repo'): string {
  const out: string[] = []
  for (let i = from; i < from + count; i++) {
    const ts = new Date(Date.UTC(2026, 10, 1, 0, 0, 0) + i * 1000).toISOString()
    out.push(JSON.stringify({ type: 'user', sessionId: REF, cwd, timestamp: ts, message: { role: 'user', content: `question ${i}` } }))
    out.push(JSON.stringify({ type: 'assistant', sessionId: REF, cwd, timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: `answer ${i} — 回答` }] } }))
  }
  return out.join('\n') + '\n'
}

type ImportFn = (after: number | undefined) => ImportedHistoryBatch | Promise<ImportedHistoryBatch>

async function pageAll(run: ImportFn, start?: number): Promise<{ events: ImportedHistoryBatch['events']; pages: number; next: number }> {
  const events: ImportedHistoryBatch['events'] = []
  let after = start
  let pages = 0
  for (;;) {
    const batch = await run(after)
    pages += 1
    events.push(...batch.events)
    after = batch.nextSourceSeq
    if (!batch.hasMore || pages > 1_000) return { events, pages, next: after }
  }
}

const sig = (events: ImportedHistoryBatch['events']): string[] =>
  events.map((e) => JSON.stringify(e))

test('paged local import parses the transcript once and matches the uncached result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-import-cache-'))
  try {
    const file = join(dir, `${REF}.jsonl`)
    writeFileSync(file, claudeLines(0, 600), 'utf8')
    const opts = (after: number | undefined) => ({ sessionId: 'ses_c', engineRef: REF, maxEvents: 300, maxBytes: 2_000_000, ...(after !== undefined ? { afterSourceSeq: after } : {}) })

    resetTranscriptImportCache()
    const uncached = await pageAll((after) => {
      resetTranscriptImportCache()
      return importClaudeTranscript(file, opts(after))
    })
    resetTranscriptImportCache()
    const cached = await pageAll((after) => importClaudeTranscript(file, opts(after)))
    const stats = resetTranscriptImportCache()
    assert.ok(cached.pages >= 4, `expected several pages, got ${cached.pages}`)
    assert.deepEqual(sig(cached.events), sig(uncached.events))
    assert.equal(stats.misses, 1)
    assert.equal(stats.hits, cached.pages - 1)

    // Append → the next page sees the new turns (stamp changed → reparse).
    const before = cached.next
    appendFileSync(file, claudeLines(600, 5), 'utf8')
    const tail = await pageAll((after) => importClaudeTranscript(file, opts(after)), before)
    assert.ok(tail.events.some((e) => e.kind === 'user_message' && e.input === 'question 604'))
    assert.ok(!tail.events.some((e) => e.kind === 'user_message' && e.input === 'question 10'))
    assert.equal(resetTranscriptImportCache().misses, 1)

    // Shrink → reparse; old turns past the new end are gone.
    writeFileSync(file, claudeLines(0, 3), 'utf8')
    const shrunk = await pageAll((after) => importClaudeTranscript(file, opts(after)))
    assert.equal(shrunk.events.filter((e) => e.kind === 'user_message').length, 3)
    assert.equal(resetTranscriptImportCache().misses, 1)

    // Inode change with identical size and mtime → still detected.
    const st = statSync(file)
    const replacement = claudeLines(0, 3).replace('question 1"', 'QUESTION 1"')
    assert.equal(Buffer.byteLength(replacement), st.size)
    importClaudeTranscript(file, opts(undefined))
    const tmp = join(dir, 'replacement.tmp')
    writeFileSync(tmp, replacement, 'utf8')
    utimesSync(tmp, st.atime, st.mtime)
    renameSync(tmp, file)
    const replaced = importClaudeTranscript(file, opts(undefined))
    assert.ok(replaced.events.some((e) => e.kind === 'user_message' && e.input === 'QUESTION 1'))
    const s2 = resetTranscriptImportCache()
    assert.equal(s2.misses, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cached batches are not shared mutable state between callers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-import-cache-'))
  try {
    const file = join(dir, `${REF}.jsonl`)
    writeFileSync(file, claudeLines(0, 4), 'utf8')
    resetTranscriptImportCache()
    const a = importClaudeTranscript(file, { sessionId: 'ses_m', engineRef: REF, maxEvents: 300, maxBytes: 1_000_000 })
    a.events.length = 0
    const b = importClaudeTranscript(file, { sessionId: 'ses_m', engineRef: REF, maxEvents: 300, maxBytes: 1_000_000 })
    assert.ok(b.events.length > 0)
    assert.equal(resetTranscriptImportCache().hits, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('transcript path cache re-validates a cached path after the file moves', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-path-cache-'))
  try {
    const projA = join(root, 'projects', '-a')
    const projB = join(root, 'projects', '-b')
    mkdirSync(projA, { recursive: true })
    mkdirSync(projB, { recursive: true })
    writeFileSync(join(projA, `${REF}.jsonl`), claudeLines(0, 1), 'utf8')
    assert.equal(findClaudeTranscriptFile(root, REF), join(projA, `${REF}.jsonl`))
    renameSync(join(projA, `${REF}.jsonl`), join(projB, `${REF}.jsonl`))
    assert.equal(findClaudeTranscriptFile(root, REF), join(projB, `${REF}.jsonl`))
    rmSync(join(projB, `${REF}.jsonl`))
    assert.equal(findClaudeTranscriptFile(root, REF), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('native ACP store scan reuses per-file results until a file changes', () => {
  const home = mkdtempSync(join(tmpdir(), 'aa-acp-scan-'))
  try {
    const chats = join(home, '.gemini', 'tmp', 'p1', 'chats')
    mkdirSync(chats, { recursive: true })
    const gem = join(chats, 'session-1.json')
    writeFileSync(gem, JSON.stringify({ sessionId: 'g-1', messages: [{ type: 'user', content: 'first title' }] }), 'utf8')
    const oc = join(home, '.local', 'share', 'opencode', 'storage', 'session', 'proj')
    mkdirSync(oc, { recursive: true })
    writeFileSync(join(oc, 'ses_1.json'), JSON.stringify({ id: 'ses_1', title: 'oc title', directory: '/w' }), 'utf8')

    resetStoreScanMemo()
    const first = scanNativeAcpStores(home)
    assert.equal(first.find((s) => s.engine === 'gemini')?.title, 'first title')
    assert.equal(first.find((s) => s.engine === 'opencode')?.title, 'oc title')
    // Mutating a returned row must not leak into the memo.
    first.find((s) => s.engine === 'gemini')!.title = 'mutated'
    const second = scanNativeAcpStores(home)
    assert.equal(second.find((s) => s.engine === 'gemini')?.title, 'first title')

    writeFileSync(gem, JSON.stringify({ sessionId: 'g-1', messages: [{ type: 'user', content: 'second title, longer' }] }), 'utf8')
    const third = scanNativeAcpStores(home)
    assert.equal(third.find((s) => s.engine === 'gemini')?.title, 'second title, longer')
    assert.ok(resetStoreScanMemo() >= 2)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

/** Runs the remote scripts locally with HOME pointed at a fake remote home; records every script and its output size. */
function fakeTransport(remoteHome: string) {
  const calls: Array<{ script: string; bytes: number }> = []
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: remoteHome }
  delete env['CLAUDE_CONFIG_DIR']
  delete env['CODEX_HOME']
  const transport = {
    async execShell(script: string) {
      const r = spawnSync('/bin/sh', ['-c', script], { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      calls.push({ script, bytes: Buffer.byteLength(r.stdout ?? '') })
      return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
    },
  }
  return { transport: transport as unknown as SshTransport, calls }
}

test('SSH relay import fetches the remote transcript once, then only appended bytes', async () => {
  const base = mkdtempSync(join(tmpdir(), 'aa-ssh-tail-'))
  try {
    const remoteHome = join(base, 'home')
    const proj = join(remoteHome, '.claude', 'projects', '-repo')
    mkdirSync(proj, { recursive: true })
    const remoteFile = join(proj, `${REF}.jsonl`)
    writeFileSync(remoteFile, claudeLines(0, 400), 'utf8')
    const fullSize = statSync(remoteFile).size
    const { transport, calls } = fakeTransport(remoteHome)
    const bridge = createRemoteDiscoveryBridge(transport, remoteHome, ['claude'])
    const page = (after: number | undefined) => bridge.importHistory({
      agentId: 'claude',
      engineRef: REF,
      sessionId: 'ses_ssh',
      maxEvents: 300,
      maxBytes: 2_000_000,
      ...(after !== undefined ? { afterSourceSeq: after } : {}),
    })

    resetTranscriptImportCache()
    const all = await pageAll(page)
    const direct = await pageAll((after) => importClaudeTranscript(remoteFile, { sessionId: 'ses_ssh', engineRef: REF, maxEvents: 300, maxBytes: 2_000_000, ...(after !== undefined ? { afterSourceSeq: after } : {}) }))
    assert.deepEqual(sig(all.events), sig(direct.events))
    const fetches = calls.filter((c) => c.script.includes('__AA_MODE__'))
    assert.equal(fetches.length, all.pages)
    assert.ok(fetches[0]!.bytes >= fullSize, 'first page fetches the whole file')
    for (const f of fetches.slice(1)) assert.ok(f.bytes < 512, `unchanged file must not be re-sent (got ${f.bytes} bytes)`)

    // Append → only the tail crosses the wire, and the new turns are imported.
    calls.length = 0
    const added = claudeLines(400, 3)
    appendFileSync(remoteFile, added, 'utf8')
    const more = await pageAll(page, all.next)
    assert.ok(more.events.some((e) => e.kind === 'user_message' && e.input === 'question 402'))
    const tailFetch = calls.find((c) => c.script.includes('__AA_MODE__'))!
    assert.ok(tailFetch.bytes < Buffer.byteLength(added) + 1_024, `append must fetch only the tail (got ${tailFetch.bytes} bytes)`)

    // Rewrite in place with a longer file whose overlap no longer matches → full refetch, correct content.
    calls.length = 0
    writeFileSync(remoteFile, claudeLines(0, 2).replace(/question/g, 'rewritten') + claudeLines(2, 500), 'utf8')
    const rewritten = await pageAll(page)
    assert.ok(rewritten.events.some((e) => e.kind === 'user_message' && e.input === 'rewritten 1'))
    assert.equal(rewritten.events.filter((e) => e.kind === 'user_message').length, 502)
    assert.ok(calls.some((c) => c.bytes >= statSync(remoteFile).size), 'rewrite falls back to a full fetch')

    // Shrink → full refetch.
    writeFileSync(remoteFile, claudeLines(0, 2), 'utf8')
    const shrunk = await pageAll(page)
    assert.equal(shrunk.events.filter((e) => e.kind === 'user_message').length, 2)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('concurrent SSH page requests do not append the same tail twice', async () => {
  const base = mkdtempSync(join(tmpdir(), 'aa-ssh-tail-'))
  try {
    const remoteHome = join(base, 'home')
    const proj = join(remoteHome, '.claude', 'projects', '-repo')
    mkdirSync(proj, { recursive: true })
    const remoteFile = join(proj, `${REF}.jsonl`)
    writeFileSync(remoteFile, claudeLines(0, 50), 'utf8')
    const { transport } = fakeTransport(remoteHome)
    const bridge = createRemoteDiscoveryBridge(transport, remoteHome, ['claude'])
    const req = { agentId: 'claude', engineRef: REF, sessionId: 'ses_cc', maxEvents: 5_000, maxBytes: 5_000_000 }
    await bridge.importHistory(req)
    appendFileSync(remoteFile, claudeLines(50, 10), 'utf8')
    const [a, b] = await Promise.all([bridge.importHistory(req), bridge.importHistory(req)])
    const users = (x: ImportedHistoryBatch) => x.events.filter((e) => e.kind === 'user_message').length
    assert.equal(users(a), 60)
    assert.equal(users(b), 60)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('SSH relay import re-locates a remote transcript after it moves', async () => {
  const base = mkdtempSync(join(tmpdir(), 'aa-ssh-tail-'))
  try {
    const remoteHome = join(base, 'home')
    const projA = join(remoteHome, '.claude', 'projects', '-a')
    const projB = join(remoteHome, '.claude', 'projects', '-b')
    mkdirSync(projA, { recursive: true })
    mkdirSync(projB, { recursive: true })
    writeFileSync(join(projA, `${REF}.jsonl`), claudeLines(0, 3), 'utf8')
    const { transport, calls } = fakeTransport(remoteHome)
    const bridge = createRemoteDiscoveryBridge(transport, remoteHome, ['claude'])
    const req = { agentId: 'claude', engineRef: REF, sessionId: 'ses_mv', maxEvents: 300, maxBytes: 1_000_000 }
    assert.equal((await bridge.importHistory(req)).events.filter((e) => e.kind === 'user_message').length, 3)
    await bridge.importHistory(req)
    assert.equal(calls.filter((c) => c.script.includes('find ')).length, 1, 'the located path is reused')
    renameSync(join(projA, `${REF}.jsonl`), join(projB, `${REF}.jsonl`))
    // The stale path is noticed and the transcript is found again within the same request.
    assert.equal((await bridge.importHistory(req)).events.filter((e) => e.kind === 'user_message').length, 3)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
