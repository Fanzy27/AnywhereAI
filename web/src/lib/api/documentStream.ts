/** Whole-library SSE client; transport reused from the session SSE client. */
import type { HubClient } from './client'
import { fetchSseSource, type SseSource } from './stream'
export interface LibraryChange { seq: number; path: string; revision: number; body: string | null; lang: 'zh' | 'en'; updatedAt: number; changesetId: string; change: 'create' | 'update' | 'delete' | 'revert' }
export interface LibrarySnapshot { asOfSeq: number; docs: { path: string; revision: number; body: string; lang: 'zh' | 'en'; updatedAt: number }[] }
export interface LibraryStreamOptions { client: HubClient; after: number; onChange: (change: LibraryChange) => void | Promise<void>; source?: (url: string) => SseSource; onError?: () => void }
function parseChange(value: unknown): LibraryChange {
  if (!value || typeof value !== 'object') throw Error('E_DOCUMENT_EVENT')
  const c = value as LibraryChange
  if (!Number.isSafeInteger(c.seq) || c.seq < 1 || typeof c.path !== 'string' || !c.path || !Number.isSafeInteger(c.revision) || c.revision < 1 ||
      (c.body !== null && typeof c.body !== 'string') || !['zh', 'en'].includes(c.lang) || typeof c.changesetId !== 'string' ||
      !['create', 'update', 'delete', 'revert'].includes(c.change) || !Number.isFinite(c.updatedAt)) throw Error('E_DOCUMENT_EVENT')
  return c
}
export class DocumentStream {
  private source: SseSource | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private stopped = true
  private cursor: number
  private attempt = 0
  private generation = 0
  private lane = Promise.resolve()
  constructor(private o: LibraryStreamOptions) { this.cursor = o.after }
  start(): void { if (!this.stopped) return; this.stopped = false; void this.connect() }
  private async connect(): Promise<void> {
    const gen = ++this.generation
    try {
      const ticket = await this.o.client.post<{ ticket: string }>('/api/v1/docs/sync-ticket', {})
      if (this.stopped || gen !== this.generation) return
      const source = (this.o.source ?? (url => typeof EventSource === 'undefined' ? fetchSseSource(url) : new EventSource(url) as unknown as SseSource))(this.o.client.urlOf('/api/v1/docs/stream', { ticket: ticket.ticket, after: this.cursor }))
      this.source = source
      source.addEventListener('subscribed', () => { if (gen === this.generation) this.attempt = 0 })
      source.addEventListener('change', event => {
        if (gen !== this.generation || this.stopped) return
        try {
          const change = parseChange(JSON.parse(event.data ?? ''))
          this.lane = this.lane.then(async () => {
            if (this.stopped || gen !== this.generation || change.seq <= this.cursor) return
            await this.o.onChange(change)
            this.cursor = change.seq
          }).catch(() => { if (gen === this.generation) this.reconnect() })
        } catch { this.reconnect() }
      })
      source.onerror = () => { if (gen === this.generation) this.reconnect() }
    } catch { if (!this.stopped && gen === this.generation) this.reconnect() }
  }
  private reconnect(): void {
    this.generation++; this.source?.close(); this.source = undefined; this.o.onError?.()
    if (this.stopped || this.timer) return
    this.timer = setTimeout(() => { this.timer = undefined; if (!this.stopped) void this.connect() }, Math.min(10000, 250 * 2 ** this.attempt++))
  }
  stop(): void {
    this.stopped = true; this.generation++; this.source?.close(); this.source = undefined
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }
  get after(): number { return this.cursor }
}
