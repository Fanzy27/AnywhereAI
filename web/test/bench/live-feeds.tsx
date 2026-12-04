/** Live-feed fan-out harness (run by live-feeds.mjs in headless Chrome): N components mount the same live hooks. */
import React from 'react'
import { createRoot } from 'react-dom/client'
import { setHub, hubKey, getHub } from '../../src/lib/api/hub.ts'
import { clientStream } from '../../src/lib/api/clientStream.ts'
import { put } from '../../src/lib/cache.ts'
import { useLiveAgents, useLiveDevices, useLiveProjects, useLiveSessions } from '../../src/features/live/useLive.ts'

const N = 20
// A hub nobody listens on: every fetch fails fast, which is all this harness needs.
setHub({ url: 'http://127.0.0.1:9', token: 'bench-token' })
const counts = { renders: 0 }
function Consumer() {
  useLiveSessions(); useLiveAgents(); useLiveDevices(); useLiveProjects({ status: 'active', includeStats: false })
  counts.renders++
  return null
}
const w = window as unknown as Record<string, unknown>
w.__counts = counts
w.__listeners = () => {
  const cs = clientStream() as unknown as Record<string, Set<unknown>>
  const n = (k: string) => (cs[k] instanceof Set ? cs[k].size : -1)
  return { frames: n('frames'), presence: n('presenceListeners'), state: n('states'), reset: n('resetListeners'), projects: n('projectListeners'), agentPrefs: n('agentPrefListeners') }
}
w.__putSessions = (same: boolean) => {
  const key = `live:${hubKey(getHub())}:sessions`
  put(key, same ? [] : [{ id: `s${Math.random()}` }], false)
}
w.__reset = () => { counts.renders = 0 }
createRoot(document.getElementById('root')!).render(<>{Array.from({ length: N }, (_, i) => <Consumer key={i} />)}</>)
