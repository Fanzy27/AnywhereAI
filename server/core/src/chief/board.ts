/**
 * `buildChiefBoard(db)`: the per-turn context block for the Chief (super-agent-tools §3.7 "每轮注入"), hard-capped at `maxChars` (default 2,500). Own work.
 * Order of importance (what survives truncation first): device roster, pending approvals, open tasks, then one line per session (active first, then last 24 h,
 * then task-related). The text is deterministic for unchanged state (durations are bucketed) so the bridge only re-injects when `hash` changes.
 * Private sessions contribute state/title only; sensitive ones never show query/reply text (they have none stored).
 */
import { createHash } from 'node:crypto'
import { LIMITS } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import { truncateText } from '../digest/summarize.ts'

export interface BoardOpts {
  maxChars?: number
  now?: number
  /** live presence; without it the roster shows devices without an online flag */
  isOnline?: (deviceId: string) => boolean
  offlineSince?: (deviceId: string) => number | undefined
  /** the Chief's own board read marks the monitor notices as seen (the user-facing board does not) */
  markRead?: boolean | undefined
}
/** Durable presence row returned with the board (`device_presence`); it is data, never a session event. */
export interface BoardPresence { deviceId: string; state: 'online' | 'intermittent' | 'offline'; lastSeenAt: number | null; offlineSince: number | null; revision: number }
export interface Board { text: string; chars: number; hash: string; truncated: boolean; presence: BoardPresence[]; counts: { devices: number; sessions: number; approvals: number; openTasks: number; notices: number; candidates: number; proposalsPending: number } }

const HOUR = 3_600_000
const bucket = (ms: number): string => {
  const m = Math.floor(ms / 60_000)
  if (m < 5) return '<5m'
  if (m < 60) return `${String(Math.floor(m / 5) * 5)}m`
  const h = Math.floor(m / 60)
  return h < 48 ? `${String(h)}h` : `${String(Math.floor(h / 24))}d`
}
/** Keep the last two path segments: enough to recognise a project, never a home directory. */
export const shortPath = (p: string | null): string => {
  if (!p) return '-'
  const parts = p.split(/[\\/]+/).filter(Boolean)
  return parts.length <= 2 ? p.replace(/^\/Users\/[^/]+|^\/home\/[^/]+|^[A-Za-z]:\\Users\\[^\\]+/, '~') : '…/' + parts.slice(-2).join('/')
}

export async function buildChiefBoard(db: Db, o: BoardOpts = {}): Promise<Board> {
  const max = Math.max(300, o.maxChars ?? LIMITS.chief.boardChars)
  const now = o.now ?? Date.now()
  const devices = (await db.query<{ id: string; name: string; node_hello: { agents?: { id: string; state?: string; engine?: { runtime?: string } }[] } | null }>(
    `SELECT id, name, node_hello FROM devices WHERE revoked_at IS NULL ORDER BY created_at, id LIMIT 50`)).rows
  const sessions = (await db.query<{
    id: string; agent_id: string; device_id: string | null; title: string; cwd: string | null; state: string; privacy: string; task_id: string | null; last_at: number; pending_requests: string[]
    live_query: string | null; live_since: number | null; query_summary: string | null; reply_summary: string | null; outcome: string | null
  }>(
    `SELECT s.id, s.agent_id, s.device_id, s.title, s.cwd, s.state, s.privacy, s.task_id, s.last_at, s.pending_requests, h.live_query, h.live_since,
            e.query_summary, e.reply_summary, e.outcome
       FROM sessions s LEFT JOIN session_digest_head h ON h.session_id = s.id
       LEFT JOIN LATERAL (SELECT query_summary, reply_summary, outcome FROM session_digest_entry WHERE session_id = s.id ORDER BY turn DESC LIMIT 1) e ON true
      WHERE s.kind = 'normal' AND s.worker = false AND s.state <> 'archived' ORDER BY s.last_at DESC, s.id LIMIT 300`)).rows
  const tasks = (await db.query<{ id: string; title: string; state: string }>(
    `SELECT id, title, state FROM tasks WHERE state NOT IN ('done','cancelled','failed') ORDER BY updated_at DESC, id LIMIT 30`)).rows
  // Durable delivery summaries survive the in-memory wake feed's restart gap.
  const deliveries = (await db.query<{request_id:string;agent_id:string;session_id:string;completion:{outcome:string;replySummary?:string;privacy?:string}}>(
    `SELECT request_id,agent_id,session_id,completion FROM agent_dispatch_receipts WHERE completed_at IS NOT NULL AND reply_to='chief' ORDER BY completed_at DESC,request_id LIMIT 4`)).rows
  const devName = new Map(devices.map((d) => [d.id, d.name]))
  // Durable presence: one row per device, read on demand. Never written into a session timeline (bugfix-contract §3.8).
  const presence: BoardPresence[] = (await db.query<{ device_id: string; state: BoardPresence['state']; last_seen_at: number | null; offline_since: number | null; revision: number }>(
    `SELECT d.id AS device_id, COALESCE(p.state, 'offline') AS state, p.last_seen_at, p.offline_since, COALESCE(p.revision, 0) AS revision
       FROM devices d LEFT JOIN device_presence p ON p.device_id = d.id WHERE d.revoked_at IS NULL ORDER BY d.id`)).rows
    .map((r) => ({ deviceId: r.device_id, state: o.isOnline?.(r.device_id) === true ? 'online' : r.state, lastSeenAt: r.last_seen_at, offlineSince: r.offline_since, revision: r.revision }))
  const presenceOf = new Map(presence.map((p) => [p.deviceId, p]))

  // header + roster
  const roster = devices.map((d) => {
    if (!o.isOnline) return d.name
    if (o.isOnline(d.id)) return `${d.name}(on)`
    const since = o.offlineSince?.(d.id) ?? presenceOf.get(d.id)?.offlineSince ?? undefined
    return `${d.name}(off${since !== null && since !== undefined ? ' ' + bucket(now - since) : ''})`
  })
  const agents = devices.flatMap((d) => (d.node_hello?.agents ?? []).map((a) => `${a.engine?.runtime ?? a.id}@${d.name}:${a.state ?? '?'}`))
  const approvals = sessions.filter((s) => s.state === 'waiting_user' || s.pending_requests.length > 0)
  const head: string[] = ['== Chief board ==', `devices(${String(devices.length)}): ${roster.join(' ') || '-'}`]
  if (agents.length > 0) head.push(`agents: ${agents.slice(0, 12).join(' ')}${agents.length > 12 ? ` +${String(agents.length - 12)}` : ''}`)
  head.push(approvals.length > 0 ? `approvals waiting(${String(approvals.length)}): ${approvals.slice(0, 5).map((s) => `${s.id}${s.privacy === 'normal' ? ` "${truncateText(s.title, 24)}"` : ''}`).join(', ')}${approvals.length > 5 ? ' …' : ''}` : 'approvals waiting: none')
  head.push(tasks.length > 0 ? `open tasks(${String(tasks.length)}): ${tasks.slice(0, 8).map((t) => `${t.id} ${t.state} "${truncateText(t.title, 28)}"`).join('; ')}${tasks.length > 8 ? ' …' : ''}` : 'open tasks: none')
  if(deliveries.length) head.push(`recent deliveries: ${deliveries.map(r=>`${r.request_id} ${r.agent_id}→${r.session_id} ${r.completion.outcome}${r.completion.privacy==='normal'&&r.completion.replySummary?' '+truncateText(r.completion.replySummary,60):''}`).join('; ')}`)
  // Durable one-way notices from the monitor bot (notify_anywhere); the Chief's own board read marks them seen.
  const notices = (await db.query<{ id: string; from_agent: string; kind: string; subject: string; text: string; created_at: number }>(
    `SELECT id, from_agent, kind, subject, text, created_at FROM chief_notices WHERE read_at IS NULL ORDER BY created_at, id LIMIT 5`)).rows
  if (notices.length > 0) head.push(`notices(${String(notices.length)}): ${notices.map((n) => `${n.from_agent}/${n.kind} ${truncateText(n.subject, 40)}${n.text ? ': ' + truncateText(n.text, 80) : ''}`).join('; ')}`)
  if (o.markRead === true && notices.length > 0) await db.query(`UPDATE chief_notices SET read_at=$1 WHERE id = ANY($2::text[])`, [now, notices.map((n) => n.id)])
  // Extraction pipeline: candidates waiting for Anywhere's decision, and proposals stuck before/after dispatch.
  const candidates = (await db.query<{ id: string; title: string; kind: string }>(
    `SELECT id, title, kind FROM candidates WHERE status='pending' ORDER BY created_at, id LIMIT 5`)).rows
  const candidateTotal = (await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM candidates WHERE status='pending'`)).rows[0]
  const proposalCounts = (await db.query<{ pending: string; dispatching: string; awaiting: string }>(
    `SELECT count(*) FILTER (WHERE status='pending')::text AS pending,
            count(*) FILTER (WHERE status IN ('approved','dispatched','running'))::text AS dispatching,
            count(*) FILTER (WHERE status='awaiting_acceptance')::text AS awaiting FROM proposals`)).rows[0]
  const candN = Number(candidateTotal?.n ?? 0), propPending = Number(proposalCounts?.pending ?? 0)
  if (candN > 0) head.push(`candidates pending(${String(candN)}): ${candidates.map((c) => `${c.id} ${c.kind} "${truncateText(c.title, 32)}"`).join('; ')}${candN > 5 ? ' …' : ''}`)
  const dispatching = Number(proposalCounts?.dispatching ?? 0), awaiting = Number(proposalCounts?.awaiting ?? 0)
  if (propPending + dispatching + awaiting > 0) head.push(`proposals: pending(${String(propPending)}) dispatched/running(${String(dispatching)}) awaiting_acceptance(${String(awaiting)})`)

  // session lines, ranked: active -> last 24 h -> task related -> rest
  const rank = (s: (typeof sessions)[number]): number => (s.state === 'running' || s.state === 'waiting_user' ? 0 : now - s.last_at < 24 * HOUR ? 1 : s.task_id ? 2 : 3)
  const ranked = [...sessions].sort((a, b) => rank(a) - rank(b) || b.last_at - a.last_at || (a.id < b.id ? -1 : 1))
  const line = (s: (typeof sessions)[number], density: 'full' | 'compact' | 'minimal' = 'full'): string => {
    const base = `${s.id} · ${devName.get(s.device_id ?? '') ?? '?'}·${s.agent_id} · ${shortPath(s.cwd)} · ${s.state}${s.state === 'running' && s.live_since ? ' ' + bucket(now - s.live_since) : ''}`
    if (s.privacy !== 'normal') return `${base} · [${s.privacy}]${s.task_id ? ` · task=${s.task_id}` : ''}`
    if (density === 'minimal') return `${base}${s.task_id ? ` · task=${s.task_id}` : ''}`
    const q = s.state === 'running' ? s.live_query ?? s.query_summary : s.query_summary
    if (density === 'compact') return `${base}${q ? ` · 「${truncateText(q, 28)}」` : ''}${s.task_id ? ` · task=${s.task_id}` : ''}`
    return `${base}${q ? ` · 「${truncateText(q, 36)}」` : ''}${s.reply_summary && s.state !== 'running' ? ` · last: ${truncateText(s.reply_summary, 60)}` : ''}${s.task_id ? ` · task=${s.task_id}` : ''}`
  }

  const headText = head.join('\n')
  const reserve = 90                                   // room for the "+N more" footer
  const sessionBudget = Math.max(0, max - headText.length - reserve)
  // Pick the richest density where ALL sessions fit before falling back to partial listing.
  let density: 'full' | 'compact' | 'minimal' = 'full'
  for (const d of ['full', 'compact', 'minimal'] as const) {
    const need = ranked.reduce((acc, s) => acc + line(s, d).length + 1, 0)
    density = d
    if (need <= sessionBudget) break
  }

  let text = headText
  let shown = 0
  for (const s of ranked) {
    const l = line(s, density)
    if (text.length + 1 + l.length + reserve > max) break
    text += '\n' + l; shown++
  }
  const rest = ranked.length - shown
  let truncated = false
  if (rest > 0) { truncated = true; text += `\n+${String(rest)} more sessions: use agent_digest / session_outline / session_grep` }
  if (text.length > max) {
    truncated = true
    const nl = text.lastIndexOf('\n', max - 2)
    text = (nl > max * 0.6 ? text.slice(0, nl) : text.slice(0, max - 1)) + '…'
  }
  return {
    text, chars: text.length, hash: createHash('sha256').update(text).digest('hex').slice(0, 16), truncated, presence,
    counts: { devices: devices.length, sessions: sessions.length, approvals: approvals.length, openTasks: tasks.length, notices: notices.length, candidates: candN, proposalsPending: propPending },
  }
}
