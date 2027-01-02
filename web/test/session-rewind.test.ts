/**
 * Web + Desktop session-cache unit tests for in-place rewind & edit (`td_vb3Ow05W7JToa1Jk`):
 *  1. Multi-device / offline cache consistency: a client holding stale cached events (`timelineRev: 0`, seq 1..6)
 *     completely replaces its events when an authoritative snapshot arrives with `timelineRev: 1` (even if the
 *     rewound timeline is shorter OR grew past seq 6 with replacement turns), while preserving `permissionMode`/`modeId`.
 *  2. `storeApplyRewind` synchronously replaces transcript and bumps `timelineRev` cleanly without flicker.
 *  3. SSE `reset` frame carrying `timelineRev` drops cached events immediately.
 *  4. `findLastEditableUserNode` allows only the latest human-sent user message (`from: 'you'`, non-automation/notification).
 *  5. `canSessionRewindInPlace`, `snapshotDraftForStash`, and `prepareRewindDraftFromMessage` honor all safety & attachment rules.
 *  6. Desktop `session-log.cjs` persists `timelineRev` durably through `setMeta`/`meta`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)

async function loadWebRewindBundle() {
  const out = await build({
    stdin: {
      contents: `
        export * as store from './src/features/live/sessionStore'
        export * as cache from './src/lib/sessionCache'
        export * as rewind from './src/features/chat/sessionRewind'
        export { findLastEditableUserNode } from './src/features/chat/sessionRewind'
      `,
      resolveDir: resolve(here, '..'),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    loader: { '.md': 'text', '.css': 'empty', '.svg': 'text' },
    plugins: [{
      name: 'raw-svg-stub',
      setup(b) {
        b.onResolve({ filter: /\?raw$/ }, (args) => ({ path: args.path, namespace: 'raw-stub' }))
        b.onLoad({ filter: /.*/, namespace: 'raw-stub' }, () => ({ contents: 'export default ""', loader: 'js' }))
      },
    }],
    define: { 'import.meta.env': '{}' },
  })
  return await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as {
    store: any
    cache: any
    rewind: any
    findLastEditableUserNode: (nodes: any[]) => any
  }
}

test('sessionStore timelineRev invalidates stale offline cache after rewind and preserves turbo permission mode', async () => {
  const { store, cache } = await loadWebRewindBundle()
  store.storeClear()

  const hk = 'hub_rewind_test'
  const sid = 'ses_rewind_ui'
  const baseMeta = {
    id: sid,
    agentId: 'antigravity',
    title: 'Rewind Test',
    state: 'idle',
    startedBy: 'you',
    writes: true,
    permissionMode: 'full',
    modeId: 'turbo',
    planMode: false,
    timelineRev: 0,
  }
  const ev = (seq: number, kind: string, extra: Record<string, unknown>) => ({
    sessionId: sid,
    seq,
    agentPath: [],
    kind,
    receivedAt: 1_700_000_000_000 + seq * 100,
    ...extra,
  })

  // Initial timeline (rev 0): Turn 1 (seq 1..3) + Turn 2 (seq 4..6)
  const entry = store.storeEnsure(hk, sid)
  store.applySnapshot(entry, {
    session: baseMeta,
    asOfSeq: 6,
    cursor: 'seq:6',
    events: [
      ev(1, 'user_message', { inputId: 'u1', input: 'Turn 1 prompt' }),
      ev(2, 'text_delta', { text: 'Turn 1 reply' }),
      ev(3, 'turn_ended', { outcome: 'completed', reason: 'done' }),
      ev(4, 'user_message', { inputId: 'u2', input: 'Old Turn 2 prompt' }),
      ev(5, 'text_delta', { text: 'Old Turn 2 reply' }),
      ev(6, 'turn_ended', { outcome: 'completed', reason: 'done' }),
    ],
    hasMoreBefore: false,
    oldestOrderSeq: 1,
    serverTime: Date.now(),
  })
  assert.equal(entry.lastSeq, 6)
  assert.equal(entry.timelineRev, 0)
  assert.equal(entry.events.length, 6)

  // Another device rewinds to seq 3 (rev 1) -> non-authoritative routine snapshot with timelineRev=1 MUST replace stale events!
  store.applySnapshot(entry, {
    session: { ...baseMeta, timelineRev: 1, lastSeq: 3 },
    asOfSeq: 3,
    cursor: 'seq:3',
    events: [
      ev(1, 'user_message', { inputId: 'u1', input: 'Turn 1 prompt' }),
      ev(2, 'text_delta', { text: 'Turn 1 reply' }),
      ev(3, 'turn_ended', { outcome: 'completed', reason: 'done' }),
    ],
    hasMoreBefore: false,
    oldestOrderSeq: 1,
    serverTime: Date.now(),
  })
  assert.equal(entry.timelineRev, 1)
  assert.equal(entry.lastSeq, 3)
  assert.equal(entry.events.length, 3)
  assert.equal(entry.meta.permissionMode, 'full')
  assert.equal(entry.meta.modeId, 'turbo')
  assert.equal(entry.events.some((e: any) => e.input === 'Old Turn 2 prompt'), false)

  // Even when a new Turn 2 grows to seq 7 (rev 2), `storeApplyRewind` replaces cleanly with replacement text
  store.storeApplyRewind(hk, sid, {
    session: { ...baseMeta, timelineRev: 2, lastSeq: 6 },
    asOfSeq: 6,
    cursor: 'seq:6',
    events: [
      ev(1, 'user_message', { inputId: 'u1', input: 'Turn 1 prompt' }),
      ev(2, 'text_delta', { text: 'Turn 1 reply' }),
      ev(3, 'turn_ended', { outcome: 'completed', reason: 'done' }),
      ev(4, 'user_message', { inputId: 'u2_new', input: 'Edited Turn 2 prompt' }),
      ev(5, 'text_delta', { text: 'New Turn 2 reply' }),
      ev(6, 'turn_ended', { outcome: 'completed', reason: 'done' }),
    ],
    hasMoreBefore: false,
    oldestOrderSeq: 1,
    serverTime: Date.now(),
  })
  assert.equal(entry.timelineRev, 2)
  assert.equal((entry.events[3] as any).input, 'Edited Turn 2 prompt')
  assert.equal(entry.meta.modeId, 'turbo')

  // Stale cached entry with older timelineRev=0 must be dropped instead of merged during hydrateFromCache
  await cache.cacheSave({
    hub: entry.space,
    id: sid,
    events: [ev(1, 'user_message', { inputId: 'stale', input: 'Stale cached' })],
    lastSeq: 1,
    timelineRev: 0,
    beforeSeq: 1,
    hasMoreBefore: false,
    updatedAt: Date.now(),
  })
  entry.hydrated = false
  await store.hydrateFromCache(hk, sid)
  assert.equal(entry.events.some((e: any) => e.input === 'Stale cached'), false)

  // Delayed SSE `reset` echo for already-applied timelineRev=2 MUST NOT wipe the rewound timeline or new events
  store.storeApplyEventBatch(hk, sid, [ev(7, 'user_message', { inputId: 'u3_new', input: 'Post-rewind follow-up' })])
  const ignoredEcho = store.storeApplyFrame(hk, sid, {
    type: 'reset',
    resetSeq: 6,
    sessionId: sid,
    reason: 'rewind',
    timelineRev: 2,
  })
  assert.equal(ignoredEcho, false)
  assert.equal(entry.events.some((e: any) => e.input === 'Post-rewind follow-up'), true)

  // Newer SSE `reset` (timelineRev=3) MUST clear events AND stale queued messages
  store.storeSetQueue(hk, sid, {
    sessionId: sid,
    revision: 5,
    items: [{ inputId: 'q1', position: 0, status: 'queued', preview: 'stale queued', cancellable: true }],
  })
  assert.equal(entry.queue?.items.length, 1)
  const appliedNewReset = store.storeApplyFrame(hk, sid, {
    type: 'reset',
    resetSeq: 7,
    sessionId: sid,
    reason: 'rewind',
    timelineRev: 3,
  })
  assert.equal(appliedNewReset, true)
  assert.equal(entry.timelineRev, 3)
  assert.equal(entry.events.length, 0)
  assert.equal(entry.queue, null)
  assert.equal(entry.serverQueue, null)
})

test('eligibility rules, draft stash/restore, and attachment reuse behave accurately and honestly', async () => {
  const { rewind, findLastEditableUserNode } = await loadWebRewindBundle()

  // findLastEditableUserNode
  assert.equal(
    findLastEditableUserNode([
      { k: 'user', id: 'u1', text: 'first', from: 'you', seq: 1, at: 1 },
      { k: 'assistant', id: 'a1', text: 'reply 1', turn: 1, at: 2 },
      { k: 'user', id: 'u2', text: 'second', from: 'you', seq: 5, at: 3 },
      { k: 'assistant', id: 'a2', text: 'reply 2', turn: 2, at: 4 },
    ])?.id,
    'u2',
  )
  // Refuses when latest user message was dispatched by Chief / Project Bot / notification
  assert.equal(
    findLastEditableUserNode([
      { k: 'user', id: 'u1', text: 'human', from: 'you', seq: 1, at: 1 },
      { k: 'user', id: 'u2', text: 'dispatched', from: 'chief', seq: 3, at: 2 },
    ]),
    null,
  )
  assert.equal(
    findLastEditableUserNode([
      { k: 'user', id: 'u1', text: 'notif', from: 'you', originKind: 'notification', seq: 1, at: 1 },
    ]),
    null,
  )
  // Refuses when a later automated `hub` wake turn followed the human message, or when the human message has empty stripped content
  assert.equal(
    findLastEditableUserNode([
      { k: 'user', id: 'u1', text: 'human', from: 'you', seq: 1, at: 1 },
      { k: 'hub', id: 'h1', text: 'watcher wake', source: 'watcher', at: 2, turn: 2 },
    ]),
    null,
  )
  assert.equal(
    findLastEditableUserNode([
      { k: 'user', id: 'u1', text: '   ', from: 'you', seq: 1, at: 1 },
    ]),
    null,
  )

  // canSessionRewindInPlace
  assert.equal(rewind.canSessionRewindInPlace({
    liveOn: true, isArchived: false, awaitingChiefModel: false, online: true,
    agentDeviceOffline: false, showOfflineDock: false, isBotAgent: false, executorKind: null,
  }), true)
  assert.equal(rewind.canSessionRewindInPlace({
    liveOn: true, isArchived: false, awaitingChiefModel: false, online: true,
    agentDeviceOffline: false, showOfflineDock: false, isBotAgent: true, executorKind: 'local-cli',
  }), true)
  assert.equal(rewind.canSessionRewindInPlace({
    liveOn: true, isArchived: false, awaitingChiefModel: false, online: true,
    agentDeviceOffline: false, showOfflineDock: false, isBotAgent: true, executorKind: 'dsh-builtin',
  }), false)
  assert.equal(rewind.canSessionRewindInPlace({
    liveOn: true, isArchived: false, awaitingChiefModel: false, online: true,
    agentDeviceOffline: false, showOfflineDock: false, isBotAgent: true, executorKind: null,
  }), false)
  assert.equal(rewind.canSessionRewindInPlace({
    liveOn: true, isArchived: true, awaitingChiefModel: false, online: true,
    agentDeviceOffline: false, showOfflineDock: false, isBotAgent: false, executorKind: null,
  }), false)

  // Draft stash & prepareRewindDraftFromMessage
  const stashed = rewind.snapshotDraftForStash({
    text: 'unsent draft',
    attachments: [{ id: 'a0', name: 'note.txt', kind: 'file', ref: 'att_0' }],
    reviewComments: [{ id: 'rc0', path: 'x.ts', quote: 'q', comment: 'c' }],
  })
  assert.equal(stashed.text, 'unsent draft')
  assert.equal(stashed.reviewComments?.length, 1)

  const prepared = rewind.prepareRewindDraftFromMessage({
    k: 'user',
    id: 'u2',
    text: 'edited target',
    from: 'you',
    seq: 5,
    at: 100,
    attachments: [
      { id: 'a1', name: 'ok.png', kind: 'image', ref: 'att_pinned' },
      { id: 'a2', name: 'legacy.png', kind: 'image' },
    ],
    reviewComments: [{ id: 'rc1', path: 'src/a.ts', lineStart: 4, quote: 'bar', comment: 'fix' }],
    quoteRefs: [{ id: 'qr1', path: 'src/a.ts', lineStart: 2, quote: 'baz' }],
  }, { liveOn: true })
  assert.equal(prepared.draft.text, 'edited target')
  assert.equal(prepared.draft.attachments.length, 1)
  assert.equal(prepared.draft.attachments[0].ref, 'att_pinned')
  assert.equal(prepared.omittedAttachmentCount, 1)
  assert.equal(prepared.draft.reviewComments?.length, 1)
  assert.equal(prepared.draft.quoteRefs?.length, 1)
})

test('Composer commitDraft preserves prior pending flushes so blur echo never clobbers rewind prefill', async () => {
  const { readFileSync } = await import('node:fs')
  const composerSrc = readFileSync(resolve(here, '../src/features/chat/Composer.tsx'), 'utf8')
  assert.match(composerSrc, /recordPendingFlush\(cleanDraft\.text,\s*false\)/, 'commitDraft must append pending flush instead of wiping prior blur flush')
  assert.match(composerSrc, /liveDraftRef\?: MutableRefObject<ComposerDraftHandle \| null>/, 'Composer must expose liveDraftRef for race-free draft read/replace')
  // Extract pure `reconcileComposerDraft` from Composer.tsx and verify exact runtime behavior
  const fnStart = composerSrc.indexOf('export function reconcileComposerDraft(')
  const fnEnd = composerSrc.indexOf('\n/**\n * Auto-size a composer', fnStart)
  assert.ok(fnStart > 0 && fnEnd > fnStart)
  const out = await build({
    stdin: { contents: composerSrc.slice(fnStart, fnEnd), loader: 'ts', resolveDir: resolve(here, '..') },
    bundle: false, format: 'esm', write: false,
  })
  const { reconcileComposerDraft } = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64'))
  const step1 = reconcileComposerDraft({
    sessionChanged: false,
    propText: 'My unsent draft',
    prevPropText: '',
    localText: 'Old prompt',
    pendingFlushed: ['My unsent draft', 'Old prompt'],
  })
  assert.equal(step1.externalSync, false)
  assert.equal(step1.nextText, 'Old prompt')
  assert.deepEqual(step1.nextPendingFlushed, ['Old prompt'])

  const step2 = reconcileComposerDraft({
    sessionChanged: false,
    propText: 'Old prompt',
    prevPropText: step1.nextPrevPropText,
    localText: step1.nextText,
    pendingFlushed: step1.nextPendingFlushed,
  })
  assert.equal(step2.externalSync, false)
  assert.equal(step2.nextText, 'Old prompt')
  assert.deepEqual(step2.nextPendingFlushed, [])
})

test('desktop session-log persists timelineRev durably in meta.json', () => {
  const { createSessionLog } = require('../../desktop/src/session-log.cjs')
  const dir = mkdtempSync(resolve(tmpdir(), 'aa-desktop-log-rev-'))
  try {
    const log = createSessionLog(dir)
    const saved = log.setMeta('hub1', 'ses_1', { lastSeq: 4, timelineRev: 3, beforeSeq: 1, hasMoreBefore: false, updatedAt: Date.now() })
    assert.equal(saved.timelineRev, 3)
    const loaded = log.meta('hub1', 'ses_1')
    assert.equal(loaded.timelineRev, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
