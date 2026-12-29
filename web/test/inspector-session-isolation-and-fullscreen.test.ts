/**
 * Regression tests for:
 *  1. Per-session isolation & persistence of right sidebar state (hidden / tab / manual / expanded).
 *  2. Fullscreen / expanded sidebar hiding the conversation area instead of competing for width.
 *  3. White-screen prevention on session switch (fallback agent for external/orphaned sessions,
 *     scoped PaneErrorBoundary, and safe TerminalTab fit/dispose guards).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  INSPECTOR_PANEL_STORAGE_VERSION,
  MAX_PERSISTED_INSPECTOR_SESSIONS,
  clearAllSessionInspectorStates,
  readSessionInspectorState,
  writeSessionInspectorState,
} from '../src/features/inspector/panelSessionStore.ts'
import { fileSessionKey } from '../src/features/inspector/fileSessionStore.ts'
import { resolveSessionAgent } from '../src/features/chat/sessionAgent.ts'
import type { Agent, Device, Session } from '../src/data/types.ts'

class MemoryStorage implements Storage {
  private map = new Map<string, string>()
  get length(): number { return this.map.size }
  clear(): void { this.map.clear() }
  getItem(key: string): string | null { return this.map.get(key) ?? null }
  key(index: number): string | null { return [...this.map.keys()][index] ?? null }
  removeItem(key: string): void { this.map.delete(key) }
  setItem(key: string, value: string): void { this.map.set(key, value) }
}

function withFakeLocalStorage(fn: (storage: MemoryStorage) => void): void {
  const storage = new MemoryStorage()
  const prev = (globalThis as { localStorage?: Storage }).localStorage
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
  try {
    clearAllSessionInspectorStates()
    fn(storage)
  } finally {
    clearAllSessionInspectorStates()
    if (prev === undefined) delete (globalThis as { localStorage?: Storage }).localStorage
    else Object.defineProperty(globalThis, 'localStorage', { value: prev, configurable: true, writable: true })
  }
}

test('panelSessionStore isolates sidebar open/tab/expanded state per session and per hub', () => {
  withFakeLocalStorage((storage) => {
    const key = 'aa.inspector.v1'
    const sesA = fileSessionKey('hub-1', 'ses_terminal')
    const sesB = fileSessionKey('hub-1', 'ses_other')
    const sesAOtherHub = fileSessionKey('hub-2', 'ses_terminal')

    // Session A opens Terminal in fullscreen mode.
    writeSessionInspectorState(key, sesA, {
      hidden: false,
      tab: 'terminal',
      manual: false,
      expanded: true,
    })

    // Switching to Session B must NOT auto-open or expand the sidebar.
    assert.deepEqual(
      readSessionInspectorState(key, sesB, { hidden: true, tab: 'files' }),
      { hidden: true, tab: 'files', manual: false, expanded: false },
    )
    // Reading untouched defaults must NOT pollute storage with Session B.
    const rawBeforeB = JSON.parse(storage.getItem(key) || '{}')
    assert.equal(rawBeforeB.version, INSPECTOR_PANEL_STORAGE_VERSION)
    assert.deepEqual(Object.keys(rawBeforeB.sessions), [sesA])

    // Different hub with same session ID stays isolated.
    assert.deepEqual(
      readSessionInspectorState(key, sesAOtherHub, { hidden: true, tab: 'files' }),
      { hidden: true, tab: 'files', manual: false, expanded: false },
    )

    // Session B can independently open Changes at normal width.
    writeSessionInspectorState(key, sesB, {
      hidden: false,
      tab: 'changes',
      manual: false,
      expanded: false,
    })

    // Switching back to Session A restores its fullscreen Terminal state.
    assert.deepEqual(
      readSessionInspectorState(key, sesA, { hidden: true, tab: 'files' }),
      { hidden: false, tab: 'terminal', manual: false, expanded: true },
    )
    assert.deepEqual(
      readSessionInspectorState(key, sesB, { hidden: true, tab: 'files' }),
      { hidden: false, tab: 'changes', manual: false, expanded: false },
    )

    // Simulated page reload: clearing in-memory cache re-hydrates each session's own state from localStorage.
    clearAllSessionInspectorStates()
    assert.deepEqual(
      readSessionInspectorState(key, sesA, { hidden: true, tab: 'files' }),
      { hidden: false, tab: 'terminal', manual: false, expanded: true },
    )
    assert.deepEqual(
      readSessionInspectorState(key, sesB, { hidden: true, tab: 'files' }),
      { hidden: false, tab: 'changes', manual: false, expanded: false },
    )
  })
})

test('panelSessionStore ignores legacy global v2 payload, enforces allowedTabs, and bounds LRU size', () => {
  withFakeLocalStorage((storage) => {
    const key = 'aa.inspector.v1'
    // Legacy flat global state from before per-session isolation must NOT open every session's sidebar.
    storage.setItem(key, JSON.stringify({ hidden: false, tab: 'terminal', manual: false, workbenchVersion: 2 }))
    const sesA = fileSessionKey('hub-1', 'ses_a')
    assert.deepEqual(
      readSessionInspectorState(key, sesA, { hidden: true, tab: 'files' }),
      { hidden: true, tab: 'files', manual: false, expanded: false },
    )

    // Disallowed tab normalizes to the first allowed tab (e.g. Inbox only permits files/browser).
    writeSessionInspectorState(key, sesA, { hidden: false, tab: 'terminal', manual: false, expanded: true })
    assert.deepEqual(
      readSessionInspectorState(key, sesA, { hidden: true, tab: 'files', allowedTabs: ['files', 'browser'] }),
      { hidden: false, tab: 'files', manual: false, expanded: true },
    )

    // Bounded LRU keeps only the most recent MAX_PERSISTED_INSPECTOR_SESSIONS entries.
    for (let i = 0; i < MAX_PERSISTED_INSPECTOR_SESSIONS + 15; i++) {
      const k = fileSessionKey('hub-1', `ses_${i}`)
      writeSessionInspectorState(key, k, { hidden: false, tab: 'files', manual: false, expanded: false })
    }
    const stored = JSON.parse(storage.getItem(key) || '{}')
    assert.equal(Object.keys(stored.sessions).length, MAX_PERSISTED_INSPECTOR_SESSIONS)
    // Oldest entry (`ses_a`) was evicted; newest entry remains.
    assert.equal(stored.sessions[sesA!], undefined)
    const newest = fileSessionKey('hub-1', `ses_${MAX_PERSISTED_INSPECTOR_SESSIONS + 14}`)
    assert.ok(stored.sessions[newest!])
  })
})

test('resolveSessionAgent returns registered agent or safe offline fallback instead of undefined (prevents white screen)', () => {
  const devices: Device[] = [
    { id: 'dev_mac', name: 'dev-mac', platform: 'macos', state: 'online', active: true, lastSeen: '2026-12-01T00:00:00Z', tools: [] },
  ]
  const agents: Agent[] = [
    {
      id: 'dev_mac:claude',
      name: 'Claude Code',
      role: 'dev-mac claude',
      kind: 'cli',
      deviceId: 'dev_mac',
      deviceName: 'dev-mac',
      state: 'idle',
      model: 'claude-sonnet',
      tokensToday: 0,
      docScope: { read: '', write: '' },
    },
  ]

  const registeredSession: Session = {
    id: 'ses_1',
    agentId: 'dev_mac:claude',
    title: 'Normal session',
    state: 'idle',
    startedBy: 'you',
    writes: true,
    lastAt: '2026-12-01T00:00:00Z',
  }
  const r1 = resolveSessionAgent(registeredSession, agents, devices)
  assert.equal(r1.registered, true)
  assert.equal(r1.agent?.id, 'dev_mac:claude')
  assert.equal(r1.agent?.state, 'idle')

  // External/discovered Cursor session whose agent is NOT advertised in `agents`: must still resolve a fallback Agent.
  const externalSession: Session = {
    id: 'ses_cursor_1',
    agentId: 'dev_mac:cursor',
    title: '轨迹数据只读探查',
    state: 'running',
    startedBy: 'device',
    writes: false,
    lastAt: '2026-12-01T00:00:00Z',
  }
  const r2 = resolveSessionAgent(externalSession, agents, devices)
  assert.equal(r2.registered, false)
  assert.ok(r2.agent, 'must synthesize fallback agent instead of returning undefined')
  assert.equal(r2.agent.id, 'dev_mac:cursor')
  assert.equal(r2.agent.name, 'cursor')
  assert.equal(r2.agent.runtime, 'cursor')
  assert.equal(r2.agent.deviceId, 'dev_mac')
  assert.equal(r2.agent.deviceName, 'dev-mac')
  assert.equal(r2.agent.state, 'offline')

  // Revoked/unknown device session still resolves cleanly without crashing.
  const orphanSession: Session = {
    id: 'ses_old',
    agentId: 'dev_revoked:codex',
    title: 'Old device session',
    state: 'idle',
    startedBy: 'you',
    writes: false,
    lastAt: '2026-12-01T00:00:00Z',
  }
  const r3 = resolveSessionAgent(orphanSession, agents, devices)
  assert.equal(r3.registered, false)
  assert.equal(r3.agent?.deviceId, 'dev_revoked')
  assert.equal(r3.agent?.name, 'codex')
  assert.equal(r3.agent?.state, 'offline')

  assert.deepEqual(resolveSessionAgent(undefined, agents, devices), { agent: undefined, registered: false })
})

test('fullscreen sidebar mode hides conversation/stage pane and resizer, and Chat guards against render crashes', () => {
  const chatSrc = readFileSync(new URL('../src/pages/chat/index.tsx', import.meta.url), 'utf8')
  const inboxSrc = readFileSync(new URL('../src/pages/inbox/index.tsx', import.meta.url), 'utf8')
  const inspSrc = readFileSync(new URL('../src/features/inspector/Inspector.tsx', import.meta.url), 'utf8')
  const hookSrc = readFileSync(new URL('../src/features/inspector/useInspector.ts', import.meta.url), 'utf8')
  const termSrc = readFileSync(new URL('../src/features/inspector/TerminalTab.tsx', import.meta.url), 'utf8')
  const wbCss = readFileSync(new URL('../src/features/inspector/workbench.css', import.meta.url), 'utf8')
  const chatExtCss = readFileSync(new URL('../src/features/chat/chat-ext.css', import.meta.url), 'utf8')
  const inboxCss = readFileSync(new URL('../src/pages/inbox/inbox.css', import.meta.url), 'utf8')

  // Chat hides `.chat-conv` and inspector resizer when fullscreen expanded, resolves fallback agent, and wraps Conversation in PaneErrorBoundary.
  assert.ok(chatSrc.includes("cx('chat-conv', inspector.expanded && 'is-hidden-by-inspector')"))
  assert.ok(chatSrc.includes('hidden={inspector.expanded}'))
  assert.ok(chatSrc.includes('inspector.visible && !inspector.expanded && onResizeInspector'))
  assert.ok(chatSrc.includes('resolveSessionAgent('))
  assert.ok(chatSrc.includes('<PaneErrorBoundary'))

  // Inbox renders true viewport-fullscreen overlay (`fullscreenOverlay`) while marking `.inbox-stage` inert (preserving scroll/state) and hiding resizer.
  assert.ok(inboxSrc.includes('aria-hidden={inspector.expanded || undefined}'))
  assert.ok(inboxSrc.includes('inert={inspector.expanded}'))
  assert.ok(inboxSrc.includes('fullscreenOverlay'))
  assert.ok(inboxSrc.includes('inspector.visible && !inspector.expanded && activeAcceptance'))
  assert.ok(wbCss.includes('.orca-sidebar.is-viewport-fullscreen'))

  // Inspector delegates expanded state to the per-session store through useTrueFullscreen instead of component-local state.
  assert.ok(!inspSrc.includes('const [expanded, setExpanded] = useState(false)'))
  assert.ok(inspSrc.includes('const expanded = store.expanded'))
  assert.ok(inspSrc.includes('const isViewportFullscreen = expanded && store.visible'))
  assert.ok(inspSrc.includes('onChange: store.setExpanded'))
  assert.ok(inspSrc.includes('onClick={inspectorFs.toggle}'))
  assert.ok(hookSrc.includes('const expanded = visible && panelState.expanded'))

  // CSS gives expanded sidebar full width and hides `.chat-conv` / `.inbox-stage` instead of reserving 360px.
  assert.ok(!wbCss.includes('- 360px)'), 'expanded sidebar must not reserve 360px for hidden conversation')
  assert.ok(chatExtCss.includes('.page.chat .chat-conv.is-hidden-by-inspector { display: none; }'))
  assert.ok(chatExtCss.includes('.page.chat .cx-inspector.orca-sidebar-expanded { flex: 1 1 auto; width: auto; min-width: 0; border-left: 0; }'))
  assert.ok(inboxCss.includes('.inbox-stage.is-hidden-by-inspector { display: none; }'))
  assert.ok(!inboxCss.includes('- 360px)'), 'expanded inbox sidebar must not reserve 360px for hidden stage')

  // TerminalTab guards zero dimensions and disposal races during session switches.
  assert.ok(termSrc.includes('rect.width === 0 || rect.height === 0'))
  assert.ok(termSrc.includes('try { fitting.fit() } catch'))
  assert.ok(termSrc.includes('try { screen.dispose() } catch'))
})
