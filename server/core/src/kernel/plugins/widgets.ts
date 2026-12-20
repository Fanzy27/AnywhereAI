/**
 * Unified Microkernel Widget Summary Registry (`GET /api/v1/widgets/summary`).
 *
 * Implements the `WidgetSummaryCard` contract (design-final.md §3.2.A) so mobile native widgets
 * (WidgetKit / AppWidget), Electron Tray/Pet, and web home widgets can consume structured summaries
 * from kernel & registered plugins without parsing raw Markdown, while keeping legacy `/docs/sync`
 * and `/extraction/inbox` routes 100% compatible.
 */
import type { LocalizedText, WidgetSummaryCard, WidgetSummaryProvider } from './types.ts'

export interface WidgetSummarySection {
  widgetId: string
  pluginId: string
  title: LocalizedText
  status: 'ok' | 'disabled' | 'error'
  cards: WidgetSummaryCard[]
  error?: string
}

export interface WidgetsSummaryResponse {
  schemaVersion: 'widgets-summary/1'
  generatedAt: number
  widgets: Record<string, WidgetSummarySection>
  cards: Array<WidgetSummaryCard & { widgetId: string; pluginId: string }>
}

export class WidgetSummaryService {
  private readonly providers = new Map<string, WidgetSummaryProvider>()
  private readonly isPluginEnabled: (pluginId: string) => boolean
  private readonly isPluginInstalled: (pluginId: string) => boolean
  private readonly now: () => number

  constructor(opts: {
    isPluginEnabled: (pluginId: string) => boolean
    isPluginInstalled: (pluginId: string) => boolean
    now?: (() => number) | undefined
  }) {
    this.isPluginEnabled = opts.isPluginEnabled
    this.isPluginInstalled = opts.isPluginInstalled
    this.now = opts.now ?? Date.now
  }

  registerProvider(provider: WidgetSummaryProvider): () => void {
    this.providers.set(provider.widgetId, provider)
    return () => {
      if (this.providers.get(provider.widgetId) === provider) {
        this.providers.delete(provider.widgetId)
      }
    }
  }

  unregisterPlugin(pluginId: string): void {
    for (const [id, p] of this.providers.entries()) {
      if (p.pluginId === pluginId) this.providers.delete(id)
    }
  }

  listWidgetIds(): string[] {
    return [...this.providers.keys()].sort()
  }

  async buildSummary(opts: {
    widgetIds?: readonly string[] | undefined
    limitPerWidget?: number | undefined
    includePrivate?: boolean | undefined
  } = {}): Promise<WidgetsSummaryResponse> {
    const limit = Math.max(1, Math.min(opts.limitPerWidget ?? 10, 50))
    const includePrivate = opts.includePrivate === true
    const wanted = opts.widgetIds && opts.widgetIds.length > 0
      ? new Set(opts.widgetIds.map((x) => x.trim()).filter(Boolean))
      : null

    const targetProviders = [...this.providers.values()]
      .filter((p) => !wanted || wanted.has(p.widgetId))
      .sort((a, b) => a.widgetId.localeCompare(b.widgetId))

    const widgets: Record<string, WidgetSummarySection> = {}
    const flatCards: Array<WidgetSummaryCard & { widgetId: string; pluginId: string }> = []

    await Promise.all(
      targetProviders.map(async (provider) => {
        const isKernel = provider.pluginId === 'kernel'
        if (!isKernel && (!this.isPluginInstalled(provider.pluginId) || !this.isPluginEnabled(provider.pluginId))) {
          widgets[provider.widgetId] = {
            widgetId: provider.widgetId,
            pluginId: provider.pluginId,
            title: provider.title,
            status: 'disabled',
            cards: [],
          }
          return
        }
        try {
          const rawCards = await provider.fetchCards({ limit, includePrivate })
          const filtered = rawCards
            .filter((c) => {
              if (c.sensitivity === 'sealed') return false
              if (c.sensitivity === 'private' && !includePrivate) return false
              return true
            })
            .slice(0, limit)
          widgets[provider.widgetId] = {
            widgetId: provider.widgetId,
            pluginId: provider.pluginId,
            title: provider.title,
            status: 'ok',
            cards: filtered,
          }
          for (const card of filtered) {
            flatCards.push({ ...card, widgetId: provider.widgetId, pluginId: provider.pluginId })
          }
        } catch (err) {
          widgets[provider.widgetId] = {
            widgetId: provider.widgetId,
            pluginId: provider.pluginId,
            title: provider.title,
            status: 'error',
            cards: [],
            error: err instanceof Error ? err.message.slice(0, 200) : 'provider error',
          }
        }
      }),
    )

    flatCards.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0) || a.id.localeCompare(b.id))

    return {
      schemaVersion: 'widgets-summary/1',
      generatedAt: this.now(),
      widgets,
      cards: flatCards,
    }
  }
}
