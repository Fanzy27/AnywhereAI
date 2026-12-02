/**
 * Per-session delivery queue: when / how to deliver an input (now | after_turn | when_idle | interrupt).
 * Rules: one-turn-not-interrupted (new input queues when running, steer only on `now`+capable runtime),
 * dedupe by inputId, cap 20. Own work, semantics follow deliver.ts (itself modelled on Agents-Anywhere
 * session-message-queue.md, Apache-2.0).
 */
import { randomUUID } from 'node:crypto'
import { QUEUE_LIMIT, type DeliverWhen, type DeliveryMode, type InputAttachment, type InputOrigin } from '@anywhereai/protocol'
import type { AdapterSession, LocalAttachment } from './adapters/index.ts'

export type AttachmentPreparer = (attachments?: readonly InputAttachment[]) => Promise<readonly LocalAttachment[] | undefined>

export interface QueueEntry {
  inputId: string
  clientMessageId?: string
  text: string
  attachments?: InputAttachment[]
  when: DeliverWhen
  stopAndSend?: boolean
  origin?: InputOrigin
  preview?: string
  hidden?: boolean
  interruptRequested?: boolean
  enqueuedAt: number
}

export interface DeliverDecision {
  landed: 'prompt' | 'steer' | 'queue' | 'rejected'
  mode?: DeliveryMode
  interrupted?: boolean
  stopAndSent?: boolean
  code?: string
  reason?: string
}

export class SessionQueue {
  private revision = 0
  private readonly items: QueueEntry[] = []
  private flushing = false

  /** Idempotent by inputId (same id already there = skip; same client msg id = skip). */
  enqueue(entry: Omit<QueueEntry, 'enqueuedAt' | 'inputId'> & { inputId?: string; clientMessageId?: string }): { status: 'queued' | 'duplicate' | 'full' } {
    const inputId = entry.inputId ?? randomUUID()
    if (this.items.some((i) => i.inputId === inputId || (entry.clientMessageId !== undefined && i.clientMessageId === entry.clientMessageId))) return { status: 'duplicate' }
    if (this.items.length >= QUEUE_LIMIT) return { status: 'full' }
    this.items.push({ ...entry, inputId, enqueuedAt: Date.now() })
    this.revision++
    return { status: 'queued' }
  }

  /** Insert at the front of the queue (used by explicit `stopAndSend` so the interrupting input runs next). */
  enqueueFront(entry: Omit<QueueEntry, 'enqueuedAt' | 'inputId'> & { inputId?: string; clientMessageId?: string }): { status: 'queued' | 'duplicate' | 'full' } {
    const inputId = entry.inputId ?? randomUUID()
    if (this.items.some((i) => i.inputId === inputId || (entry.clientMessageId !== undefined && i.clientMessageId === entry.clientMessageId))) return { status: 'duplicate' }
    if (this.items.length >= QUEUE_LIMIT) return { status: 'full' }
    this.items.unshift({ ...entry, inputId, enqueuedAt: Date.now() })
    this.revision++
    return { status: 'queued' }
  }

  withdraw(inputId: string): boolean {
    const idx = this.items.findIndex((i) => i.inputId === inputId)
    if (idx === -1) return false
    this.items.splice(idx, 1)
    this.revision++
    return true
  }

  get(inputId: string): QueueEntry | undefined {
    return this.items.find((i) => i.inputId === inputId)
  }

  update(inputId: string, text: string): boolean {
    const item = this.items.find((i) => i.inputId === inputId)
    if (item === undefined) return false
    item.text = text
    this.revision++
    return true
  }

  drain(): QueueEntry | undefined {
    const item = this.items.shift()
    if (item !== undefined) this.revision++
    return item
  }
  peek(): QueueEntry | undefined { return this.items[0] }
  size(): number { return this.items.length }
  rev(): number { return this.revision }
  all(): readonly QueueEntry[] { return this.items }

  /** Decide where to put a new input, then apply. */
  async deliver(
    entry: Omit<QueueEntry, 'enqueuedAt' | 'inputId'> & { inputId?: string },
    session: AdapterSession,
    prepare?: AttachmentPreparer,
    opts?: { isTurnHeld?: () => boolean },
  ): Promise<DeliverDecision> {
    const inputId = entry.inputId ?? randomUUID()
    const when = entry.when
    const idle = session.state() === 'idle'
    const turnHeld = opts?.isTurnHeld?.() === true
    const queueEmpty = this.items.length === 0 && !this.flushing
    const noFlushableAhead = !this.flushing && !this.items.some((i) => !turnHeld || (i.when !== 'after_turn' && i.when !== 'when_idle'))
    // Immediate (`now` / `interrupt`) prompts fire whenever the foreground model is idle — including during
    // background monitoring so the user can always chat with the agent immediately!
    // Deferred (`after_turn` / `when_idle`) prompts wait until a held monitored turn finishes, and non-interrupt
    // inputs never cut ahead of already-queued flushable items waiting in FIFO order.
    const canPromptNow = idle && (
      when === 'interrupt'
      || (when === 'now' && noFlushableAhead)
      || (queueEmpty && !turnHeld && (when === 'after_turn' || when === 'when_idle'))
    )
    if (canPromptNow) {
      const local = entry.attachments?.length && prepare ? await prepare(entry.attachments) : undefined
      if (entry.hidden === true) await session.prompt(inputId, entry.text, entry.origin, local, { hidden: true })
      else await session.prompt(inputId, entry.text, entry.origin, local)
      return {
        landed: 'prompt',
        ...(when === 'interrupt' ? { mode: 'interrupt' as const } : (when === 'after_turn' || when === 'when_idle') ? { mode: 'queue' as const } : {}),
      }
    }
    if (!idle && when === 'interrupt') {
      if (session.canSteer() && session.steer !== undefined) {
        const local = entry.attachments?.length && prepare ? await prepare(entry.attachments) : undefined
        const ok = await session.steer(inputId, entry.text, entry.origin, local)
        if (ok) return { landed: 'steer', mode: 'interrupt', interrupted: true }
        if (session.state() === 'idle') {
          await session.prompt(inputId, entry.text, entry.origin, local)
          return { landed: 'prompt', mode: 'interrupt' }
        }
        if (entry.stopAndSend !== true) {
          return {
            landed: 'rejected',
            mode: 'interrupt',
            code: 'steer_rejected',
            reason: 'Agent refused mid-turn interrupt while running; use queue (after_turn/when_idle), side-channel ask, or explicit stopAndSend.',
          }
        }
      } else if (entry.stopAndSend !== true) {
        // Never silently queue or silently cancel when mid-turn interrupt is unsupported (steer=false).
        return {
          landed: 'rejected',
          mode: 'interrupt',
          code: 'E_INTERRUPT_UNSUPPORTED',
          reason: 'This agent does not support mid-turn interrupt (steer=false). Use queue (after_turn/when_idle), side-channel ask, or stopAndSend=true to stop the current turn first.',
        }
      }
      // Explicit stopAndSend path: cancel the running turn first, then deliver immediately or at queue front.
      if (session.cancel !== undefined) {
        await session.cancel()
      }
      if (session.state() === 'idle') {
        const local = entry.attachments?.length && prepare ? await prepare(entry.attachments) : undefined
        await session.prompt(inputId, entry.text, entry.origin, local)
        return { landed: 'prompt', mode: 'interrupt', interrupted: true, stopAndSent: true }
      }
      const r = this.enqueueFront({ ...entry, inputId, when: 'now', interruptRequested: true })
      if (r.status === 'duplicate') return { landed: 'queue', mode: 'interrupt', interrupted: true, stopAndSent: true }
      if (r.status === 'full') return { landed: 'rejected', mode: 'interrupt', code: 'queue_full', reason: 'queue limit reached' }
      return { landed: 'queue', mode: 'interrupt', interrupted: true, stopAndSent: true }
    }
    if (!idle && when === 'now' && session.canSteer() && session.steer !== undefined) {
      const local = entry.attachments?.length && prepare ? await prepare(entry.attachments) : undefined
      const ok = await session.steer(inputId, entry.text, entry.origin, local)
      if (ok) return { landed: 'steer', mode: 'interrupt', interrupted: true }
    }
    if (when === 'now' || when === 'after_turn' || when === 'when_idle') {
      const r = this.enqueue({ ...entry, inputId, when })
      if (r.status === 'duplicate') return { landed: 'queue', mode: 'queue' }
      if (r.status === 'full') return { landed: 'rejected', mode: 'queue', code: 'queue_full', reason: 'queue limit reached' }
      return { landed: 'queue', mode: 'queue' }
    }
    return { landed: 'rejected', code: 'unsupported', reason: `when=${when} not supported` }
  }

  /** Deliver all queued items to a now-idle session, in order, stopping on a non-idle state between turns. */
  async flush(session: AdapterSession, prepare?: AttachmentPreparer, opts?: { isTurnHeld?: () => boolean }): Promise<number> {
    if (this.flushing) return 0
    this.flushing = true
    let count = 0
    try {
      while (session.state() === 'idle') {
        const next = this.peek()
        if (next === undefined) break
        if (opts?.isTurnHeld?.() === true && (next.when === 'after_turn' || next.when === 'when_idle')) break
        const local = next.attachments?.length && prepare ? await prepare(next.attachments) : undefined
        if (session.state() !== 'idle') break
        if (opts?.isTurnHeld?.() === true && (next.when === 'after_turn' || next.when === 'when_idle')) break
        this.drain()
        if (next.hidden === true) await session.prompt(next.inputId, next.text, next.origin, local, { hidden: true })
        else await session.prompt(next.inputId, next.text, next.origin, local)
        count++
        // small yield so the session state can update from the synchronous pump
        await Promise.resolve()
      }
      return count
    } finally {
      this.flushing = false
    }
  }
}
