// Which dsh sessions are the Chief's? ds-bot keeps its team in state.json (read-only here: ds-bot holds the
// lock, detects outside edits, and the hub, not state.json, is the source of truth for tasks).
import { readFileSync, statSync } from 'node:fs'

export interface ChiefLocator {
  /** True when `sessionId` is the Chief's chat (current part or an open part). */
  isChief(sessionId: string): boolean
  /** Sessions currently speaking for the Chief. */
  chiefSessionIds(): string[]
}

interface BotRecord { id?: unknown; name?: unknown; sessionId?: unknown; openParts?: unknown }
interface StateFile { mainBotIds?: unknown; bots?: unknown }

const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)

/** Pure extraction, exported for tests. */
export function chiefSessionsOf(state: StateFile, chiefName: string): string[] {
  const bots = state.bots !== null && typeof state.bots === 'object' ? Object.entries(state.bots as Record<string, BotRecord>) : []
  const mainIds = Array.isArray(state.mainBotIds) ? state.mainBotIds.filter((id): id is string => typeof id === 'string') : []
  const mains = bots.filter(([id, bot]) => mainIds.includes(str(bot.id) ?? id))
  const chosen = mains.find(([, bot]) => bot.name === chiefName) ?? mains[0]
  if (chosen === undefined) return []
  const [key, bot] = chosen
  const ids = new Set<string>()
  const current = str(bot.sessionId) ?? str(bot.id) ?? key
  ids.add(current)
  if (Array.isArray(bot.openParts)) {
    for (const part of bot.openParts as Array<{ sessionId?: unknown }>) {
      const sid = str(part?.sessionId)
      if (sid !== undefined) ids.add(sid)
    }
  }
  return [...ids]
}

/** Reads state.json on demand, re-parsing only when mtime/size changed. Never writes. */
export class StateJsonLocator implements ChiefLocator {
  private readonly path: string
  private readonly chiefName: string
  private stamp = ''
  private ids: string[] = []

  constructor(path: string, chiefName: string) {
    this.path = path
    this.chiefName = chiefName
  }

  chiefSessionIds(): string[] {
    try {
      const stat = statSync(this.path)
      const stamp = `${stat.mtimeMs}:${stat.size}`
      if (stamp !== this.stamp) {
        this.ids = chiefSessionsOf(JSON.parse(readFileSync(this.path, 'utf8')) as StateFile, this.chiefName)
        this.stamp = stamp
      }
    } catch {
      // Missing or mid-rename file: keep the last good answer; ds-bot writes via tmp + rename.
    }
    return this.ids
  }

  isChief(sessionId: string): boolean {
    return this.chiefSessionIds().includes(sessionId)
  }
}

/** Fixed list, for tests and for hosts that know the Chief's sessions another way. */
export class StaticChiefLocator implements ChiefLocator {
  readonly ids: Set<string>
  constructor(ids: Iterable<string>) { this.ids = new Set(ids) }
  chiefSessionIds(): string[] { return [...this.ids] }
  isChief(sessionId: string): boolean { return this.ids.has(sessionId) }
}
