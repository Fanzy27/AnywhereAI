/**
 * Regression test for `subagentRefreshSignature` in inspector/model.ts:
 *  - Ensures passive `state: idle` (including process crash `exited` projections), error `turn.end`,
 *    root text/thought deltas, usage, and notices never advance the signature (breaking the
 *    `exited -> state:idle -> GET /subagents -> respawn -> exited` loop).
 *  - Ensures subagent-relevant events (`agent.link`, `task.*`, `agentPath`, `tool.start` kind='agent'
 *    or `collab.*`/`subagent.*`, and clean `turn.end` with `reason: 'done'`) DO advance the signature.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'
import type { AgentEvent } from '../src/lib/agentEvents.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'subagent-refresh-signature-test')

async function loadModel(): Promise<{ subagentRefreshSignature: (events: readonly AgentEvent[]) => string }> {
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'bundle-'))
  const outFile = join(tmpDir, 'model.mjs')
  try {
    await build({
      entryPoints: [join(webRoot, 'src/features/inspector/model.ts')],
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      logLevel: 'silent',
    })
    return (await import(pathToFileURL(outFile).href)) as { subagentRefreshSignature: (events: readonly AgentEvent[]) => string }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('subagentRefreshSignature ignores crash/exited idle loops and non-subagent chatter, reacts to real subagent events', async () => {
  const { subagentRefreshSignature } = await loadModel()

  const base: AgentEvent[] = [
    { t: 'user', id: 'u1', text: 'run task', at: 1000 },
    { t: 'state', state: 'running', at: 1001 },
    { t: 'turn.start', turn: 0, at: 1002 },
    { t: 'turn.end', turn: 0, reason: 'error', error: 'DS policy: Unrecognized CLI option', at: 2000 },
    { t: 'state', state: 'idle', at: 2001 },
  ]
  const sig0 = subagentRefreshSignature(base)
  assert.equal(sig0, '0:0:')

  // Repeated `exited` -> `state: idle` events, notices, usage, and text deltas must NOT advance the signature.
  const noisy: AgentEvent[] = [
    ...base,
    { t: 'state', state: 'idle', at: 4500 },
    { t: 'state', state: 'idle', at: 7000 },
    { t: 'notice', tone: 'error', text: 'exited', at: 7001 },
    { t: 'text.delta', id: 'a1', text: 'hello', at: 7002 },
    { t: 'thought.delta', id: 'th1', text: 'thinking', at: 7003 },
    { t: 'usage', used: 100, window: 1000, at: 7004 },
    { t: 'tool.start', callId: 't-read', name: 'Read', kind: 'read', at: 7005 },
    { t: 'tool.update', callId: 't-read', status: 'done', at: 7006 },
  ]
  assert.equal(subagentRefreshSignature(noisy), sig0, 'idle/error/root-tool chatter must not trigger subagent refresh')

  // Subagent link advances signature.
  const withLink: AgentEvent[] = [...noisy, { t: 'agent.link', parent: 'root', child: 'c1', via: 'spawn', at: 8000 }]
  const sig1 = subagentRefreshSignature(withLink)
  assert.notEqual(sig1, sig0)

  // Agent tool call start & completion advance signature.
  const withAgentToolStart: AgentEvent[] = [...withLink, { t: 'tool.start', callId: 'ag-1', name: 'Agent', kind: 'other', at: 8100 }]
  const sig2 = subagentRefreshSignature(withAgentToolStart)
  assert.notEqual(sig2, sig1)

  const withAgentToolDone: AgentEvent[] = [...withAgentToolStart, { t: 'tool.update', callId: 'ag-1', status: 'done', at: 8200 }]
  const sig3 = subagentRefreshSignature(withAgentToolDone)
  assert.notEqual(sig3, sig2)

  // Child-lane event (non-empty agentPath) advances signature.
  const withLane: AgentEvent[] = [...withAgentToolDone, { t: 'text.delta', id: 'c-msg', text: 'hi', agentPath: ['c1'], at: 8300 }]
  const sig4 = subagentRefreshSignature(withLane)
  assert.notEqual(sig4, sig3)

  // Clean turn.end (done) advances signature once.
  const withCleanEnd: AgentEvent[] = [...withLane, { t: 'turn.end', turn: 1, reason: 'done', at: 8400 }]
  const sig5 = subagentRefreshSignature(withCleanEnd)
  assert.notEqual(sig5, sig4)
})
