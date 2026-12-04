/** Own durable dispatch completion router. Completion + ledger commit atomically;
 * timeline delivery is replayable by its stable source key after a Core crash. */
import type { Hub } from '../hub/hub.ts'
import type { EntryEvent } from '../digest/service.ts'
import type { ChiefEvents } from './events.ts'
import type { MessageLedger } from './ledger.ts'
import { KeyedQueue } from '../util/sync.ts'
const deliveries = new WeakMap<Hub, KeyedQueue>()

interface Dispatch {
  actor: string
  request_id: string
  session_id: string
  input_id: string
  from_session: string | null
  reply_to: 'chief' | 'bot' | 'user'
  project_id: string | null
  dispatch_depth: number
  agent_id: string
  device_id: string | null
  task_id: string | null
  intent_id: number
  created_at: number
  completion: EntryEvent | null
  delivered_at: number | null
}
export async function completeDispatches(hub: Hub, event: EntryEvent, feed: ChiefEvents, ledger: MessageLedger): Promise<number> {
  const rows = (await hub.db.query<Dispatch>(`SELECT * FROM agent_dispatch_receipts WHERE session_id=$1 AND completed_at IS NULL ORDER BY created_at`,[event.sessionId])).rows
  for (const row of rows) {
    const found = await hub.db.query(`SELECT 1 FROM session_events WHERE session_id=$1 AND seq >= $2 AND seq <= $3 AND kind='user_message' AND payload->>'inputId'=$4 LIMIT 1`,[event.sessionId,event.fromSeq??0,event.toSeq??Number.MAX_SAFE_INTEGER,row.input_id])
    if (!found.rowCount) continue
    await hub.db.tx(async (q) => {
      const claim = await q.query(`UPDATE agent_dispatch_receipts SET completed_turn=$3,completed_at=$4,completion=$5::jsonb WHERE actor=$1 AND request_id=$2 AND completed_at IS NULL RETURNING request_id`,[row.actor,row.request_id,event.turn,event.endedAt,JSON.stringify(event)])
      if (!claim.rowCount) return
      if (row.intent_id > 0) {
        await ledger.outcome({actor:row.actor,tool:'agent_send',sessionId:row.session_id,agentId:row.agent_id,requestId:row.request_id,...(row.from_session?{fromSession:row.from_session}:{}),...(row.task_id?{taskId:row.task_id}:{})},'answered',row.intent_id,receiptTextFor(event),{turn:event.turn,outcome:event.outcome,input_id:row.input_id},q)
      }
    })
  }
  return deliverReceipts(hub, feed)
}
export const receiptTextFor = (e: EntryEvent) => {
  if (e.privacy !== 'normal') return '(private result; inspect on the owning device)'
  const base = e.replySummary ?? '(no text reply)'
  const f = describeFailure(e)
  if (!f) return base
  const files = e.filesTouched && e.filesTouched > 0
    ? ` 本轮已改动 ${String(e.filesTouched)} 个文件但未交付总结：成果可能已在工作区，请让执行者「基于工作区现状核对并交卷」，不要整轮重做。`
    : ''
  // The engine's error banner is usually the whole "reply"; do not print the same reason twice.
  const extra = f.reason && base.includes(f.reason) ? '' : base === '(no text reply)' ? '' : ` 最后输出：${base}`
  return `⚠ 执行未完成（${f.label}）${f.reason ? `：${f.reason}` : ''}。${files}${extra}`.slice(0, 2_000)
}

/** Who made a failed/interrupted turn fail. Engine/model-side failures arrive as `failed{failure,reason}` from the
 * adapter (Antigravity's in-band `⚠ NOT_FOUND (code 404)` banner -> `provider`); a dead runtime or device restart is
 * `runtime`. A platform delivery failure never reaches here: it surfaces as an undelivered receipt instead. */
export type FailureSource = 'model' | 'runtime' | 'unknown'
export function describeFailure(e: Pick<EntryEvent, 'outcome' | 'outcomeDetail'>): { source: FailureSource; failureClass?: string; reason?: string; label: string } | undefined {
  if (e.outcome !== 'failed' && e.outcome !== 'interrupted') return undefined
  const detail = (e.outcomeDetail ?? '').trim()
  const m = /^([a-z_]+)(?::\s*([\s\S]*))?$/.exec(detail)
  const cls = m?.[1]
  const reason = (m ? m[2] : detail)?.trim() || undefined
  const MODEL = new Set(['auth', 'quota', 'rate_limited', 'billing', 'model_unavailable', 'input_too_large', 'invalid_request', 'overloaded', 'provider', 'output_schema', 'limit_reached'])
  const source: FailureSource = e.outcome === 'interrupted' || cls === 'runtime_exited' || cls === 'exit_code'
    ? 'runtime'
    : cls && MODEL.has(cls) ? 'model' : 'unknown'
  const label = source === 'model' ? '上游模型/CLI 返回错误，非平台投递问题' : source === 'runtime' ? '执行端进程中断或设备重启' : '原因未分类'
  return { source, ...(cls ? { failureClass: cls } : {}), ...(reason ? { reason: reason.slice(0, 300) } : {}), label }
}

export async function deliverReceipts(hub: Hub, feed: ChiefEvents): Promise<number> {
  let queue=deliveries.get(hub); if (!queue) { queue=new KeyedQueue(); deliveries.set(hub,queue) }
  return queue.run('receipts', async () => {
  const rows = (await hub.db.query<Dispatch>(`SELECT * FROM agent_dispatch_receipts WHERE completed_at IS NOT NULL AND delivered_at IS NULL ORDER BY created_at`)).rows
  let n=0
  for (const row of rows) {
    const event=row.completion; if (!event) continue
    const text=receiptTextFor(event)
    const fail=describeFailure(event)
    const outcomeLabel=fail ? `${event.outcome} (${fail.source}${fail.failureClass ? `:${fail.failureClass}` : ''})` : event.outcome
    if (row.from_session && await hub.store.getRow(row.from_session)) await hub.store.append(null,row.from_session,[{kind:'message',id:'receipt:'+row.request_id,role:'agent',agentId:row.agent_id,text,sessionId:row.from_session,agentPath:[],receivedAt:event.endedAt,source:{streamId:'dispatch-receipts',seq:row.intent_id},...(row.device_id?{executedOn:{deviceId:row.device_id,summary:`${row.agent_id}: ${outcomeLabel}`}}:{})}])
    let targetAgentId: string | undefined
    if (row.reply_to === 'bot') {
      let originAgentId: string | undefined
      if (row.from_session) {
        const originSess = (await hub.db.query<{ agent_id: string; state: string }>(
          `SELECT agent_id, state FROM sessions WHERE id = $1`,
          [row.from_session],
        )).rows[0]
        if (originSess && originSess.state !== 'archived' && originSess.agent_id && originSess.agent_id !== 'chief') {
          originAgentId = originSess.agent_id
        }
      }
      if (row.project_id) {
        const proj = (await hub.db.query<{ bot_agent_id: string | null; status: string }>(
          `SELECT bot_agent_id, status FROM projects WHERE id = $1`,
          [row.project_id],
        )).rows[0]
        if (proj?.bot_agent_id && (!originAgentId || originAgentId === proj.bot_agent_id)) {
          if (proj.status !== 'archived') targetAgentId = proj.bot_agent_id
        } else if (originAgentId) {
          targetAgentId = originAgentId
        }
      } else if (originAgentId) {
        targetAgentId = originAgentId
      }
    }
    let suppressedDuplicateOfEscalation = false
    if (row.reply_to === 'chief' && row.project_id !== null && row.dispatch_depth >= 1) {
      const escHit = (await hub.db.query<{ id: number }>(
        `SELECT id FROM chief_wakes
          WHERE kind = 'project_escalation'
            AND target_agent_id IS NULL
            AND status <> 'dropped'
            AND payload->>'projectId' = $1
            AND (
              payload->>'inFlightDispatchRequestId' = $2
              OR (created_at >= $3 AND created_at <= $4)
            )
          LIMIT 1`,
        [row.project_id, row.request_id, Math.max(0, Number(row.created_at) - 1_000), Number(event.endedAt) + 10_000],
      )).rows[0]
      if (escHit) suppressedDuplicateOfEscalation = true
    }
    feed.emit({
      kind:'turn_done',
      sessionId:event.sessionId,
      ...(row.device_id?{deviceId:row.device_id}:{}),
      ...(row.task_id?{taskId:row.task_id}:{}),
      summary:`Delivery ${row.request_id} completed (${event.outcome})`,
      replySummary:text.slice(0,1000),
      details:{
        requestId:row.request_id,
        intentId:row.intent_id,
        replyTo:row.reply_to,
        ...(row.from_session?{recipientSessionId:row.from_session}:{}),
        ...(row.project_id?{projectId:row.project_id}:{}),
        dispatchDepth:row.dispatch_depth,
        ...(targetAgentId?{targetAgentId}:{}),
        turn:event.turn,
        outcome:event.outcome,
        ...(fail?{failureSource:fail.source,...(fail.failureClass?{failure:fail.failureClass}:{})}:{}),
        ...(event.filesTouched?{filesTouched:event.filesTouched}:{}),
        ...(suppressedDuplicateOfEscalation ? { suppressedDuplicateOfEscalation: true } : {}),
        receipt: !suppressedDuplicateOfEscalation,
      },
    })
    await hub.db.query(`UPDATE agent_dispatch_receipts SET delivered_at=$3 WHERE actor=$1 AND request_id=$2 AND delivered_at IS NULL`,[row.actor,row.request_id,Date.now()]); n++
  }
  return n
  })
}

/** Recovery never re-sends work. It matches each accepted input to its durable
 * digest turn window, then resumes only the completion notification. */
export async function recoverDispatches(hub: Hub, feed: ChiefEvents, ledger: MessageLedger): Promise<void> {
  const entries=(await hub.db.query<{event:EntryEvent}>(`SELECT DISTINCT jsonb_build_object('sessionId',e.session_id,'turn',e.turn,'outcome',e.outcome,'querySummary',e.query_summary,'replySummary',e.reply_summary,'endedAt',e.ended_at,'fromSeq',e.turn_ref->'fromSeq','toSeq',e.turn_ref->'toSeq','agentId',s.agent_id,'deviceId',s.device_id,'startedBy',s.started_by,'taskId',s.task_id,'privacy',s.privacy,'filesTouched',(e.files_touched->>'total')::int) AS event FROM agent_dispatch_receipts r JOIN session_digest_entry e ON e.session_id=r.session_id JOIN sessions s ON s.id=e.session_id WHERE r.completed_at IS NULL AND e.turn_ref->>'fromSeq' IS NOT NULL ORDER BY event`)).rows
  for(const {event} of entries) await completeDispatches(hub,event,feed,ledger)
  await deliverReceipts(hub,feed)
}
