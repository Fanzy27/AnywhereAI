import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { invalidate, put, snapshot } from '../src/lib/cache.ts'

const here = dirname(fileURLToPath(import.meta.url))

test('chat sidebar visibility and delete handlers exclude deleted/archived ghost Bots', () => {
  const chatSrc = readFileSync(resolve(here, '..', 'src/pages/chat/index.tsx'), 'utf8')
  const agentsPageSrc = readFileSync(resolve(here, '..', 'src/pages/settings/Agents.tsx'), 'utf8')
  const useLiveSrc = readFileSync(resolve(here, '..', 'src/features/live/useLive.ts'), 'utf8')
  const cacheSrc = readFileSync(resolve(here, '..', 'src/lib/cache.ts'), 'utf8')

  // 1) liveVisibleAgents must reject deleted bots AND archived-only sessions
  const visIdx = chatSrc.indexOf('const liveVisibleAgents = useMemo')
  assert.ok(visIdx > 0, 'liveVisibleAgents must exist')
  const visBlock = chatSrc.slice(visIdx, visIdx + 900)
  assert.ok(visBlock.includes("a.botStatus !== 'deleted'"), 'liveVisibleAgents must filter out deleted bots')
  assert.ok(visBlock.includes("s.state !== 'archived'"), 'liveVisibleAgents must ignore archived sessions when keeping server-bots')

  // 2) confirmDeleteBot in Chat & Settings must prefer botId, omit mismatched CLI host deviceId, optimistically prune cache, and refresh sessions+agents
  const chatDelIdx = chatSrc.indexOf('const confirmDeleteBot = useCallback')
  assert.ok(chatDelIdx > 0)
  const chatDelBlock = chatSrc.slice(chatDelIdx, chatDelIdx + 1600)
  assert.ok(chatDelBlock.includes('target.botId || mcpWireAgentId(target)'), 'chat confirmDeleteBot should prefer botId')
  assert.ok(chatDelBlock.includes('removeCachedBotAgent(wireId'), 'chat confirmDeleteBot should optimistically prune agents cache')
  assert.ok(chatDelBlock.includes('selected.botId === wireId'), 'chat confirmDeleteBot should navigate away for rebound bot sessions too')

  const settingsDelIdx = agentsPageSrc.indexOf('const confirmDeleteBot = async')
  assert.ok(settingsDelIdx > 0)
  const settingsDelBlock = agentsPageSrc.slice(settingsDelIdx, settingsDelIdx + 1100)
  assert.ok(settingsDelBlock.includes('removeCachedBotAgent(target.agentId'), 'settings confirmDeleteBot should optimistically prune agents cache')
  assert.ok(settingsDelBlock.includes('liveSessions.refresh()'), 'settings confirmDeleteBot should refresh liveSessions too')

  // 3) useLiveAgents filters out botStatus === 'deleted'
  assert.ok(useLiveSrc.includes("r.agents.filter((a) => a.botStatus !== 'deleted')"))

  // 4) cache.ts forced refresh (`force && coalesceMs === 0`) never joins a stale pre-mutation in-flight promise
  assert.ok(cacheSrc.includes('const reuseExisting = Boolean(existing) && !(force && coalesceMs === 0)'))
  assert.ok(cacheSrc.includes('if (fetchGen.get(key) === gen)'))
})

test('cache invalidate bumps generation and drops persisted/memory snapshot cleanly', () => {
  const key = 'test:bot-delete:agents'
  put(key, [{ id: 'bot_keep' }, { id: 'bot_del' }])
  assert.equal(snapshot<Array<{ id: string }>>(key)?.value.length, 2)
  invalidate(key)
  assert.equal(snapshot<Array<{ id: string }>>(key), null)
})
