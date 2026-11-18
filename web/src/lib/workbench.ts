// Workbench layout model: widget registry, versioned localStorage schema, presets.
// Designed so a layout can later sync as a doc (schema is plain JSON).

export type WidgetSize = 'sm' | 'md' | 'lg'
export type WidgetId =
  | 'schedule' | 'todos' | 'inbox' | 'agents' | 'projects'
  | 'recent_docs' | 'capture' | 'calendar' | 'week_stats' | 'pinned' | 'running'

export interface WidgetSlot {
  id: string
  widgetId: WidgetId
  size: WidgetSize
  order: number
  settings?: Record<string, unknown>
}

export interface WorkbenchLayout {
  v: 1
  cols: 1 | 2 | 3
  density: 'compact' | 'normal' | 'relaxed'
  showGreeting: boolean
  accent: 'default' | 'warm' | 'cool'
  slots: WidgetSlot[]
}

export interface WidgetDef {
  id: WidgetId
  defaultSize: WidgetSize
  defaultOn: boolean
}

const WIDGETS: WidgetDef[] = [
  { id: 'schedule',    defaultSize: 'md', defaultOn: true },
  { id: 'todos',       defaultSize: 'md', defaultOn: true },
  { id: 'inbox',       defaultSize: 'sm', defaultOn: true },
  { id: 'agents',      defaultSize: 'sm', defaultOn: true },
  { id: 'projects',    defaultSize: 'md', defaultOn: true },
  { id: 'recent_docs', defaultSize: 'md', defaultOn: true },
  { id: 'capture',     defaultSize: 'sm', defaultOn: false },
  { id: 'calendar',    defaultSize: 'sm', defaultOn: true },
  { id: 'week_stats',  defaultSize: 'sm', defaultOn: false },
  { id: 'pinned',      defaultSize: 'sm', defaultOn: false },
  { id: 'running',     defaultSize: 'sm', defaultOn: false },
]
export const WIDGET_REGISTRY = WIDGETS

const DEFAULT_LAYOUT: WorkbenchLayout = {
  v: 1, cols: 1, density: 'normal', showGreeting: true, accent: 'default',
  slots: WIDGETS.filter((w) => w.defaultOn).map((w, i) => ({
    id: `slot_${w.id}`, widgetId: w.id, size: w.defaultSize, order: i,
  })),
}

const PRESETS: Record<string, { label: string; patch: Partial<WorkbenchLayout> }> = {
  focus: {
    label: 'home.preset.focus',
    patch: {
      cols: 1, density: 'relaxed',
      slots: (['schedule', 'todos', 'inbox'] as WidgetId[]).map((id, i) => ({
        id: `slot_${id}`, widgetId: id, size: 'md' as WidgetSize, order: i,
      })),
    },
  },
  full: {
    label: 'home.preset.full',
    patch: { cols: 1, density: 'normal', slots: DEFAULT_LAYOUT.slots },
  },
  minimal: {
    label: 'home.preset.minimal',
    patch: {
      cols: 1, density: 'compact',
      slots: (['schedule', 'todos'] as WidgetId[]).map((id, i) => ({
        id: `slot_${id}`, widgetId: id, size: 'sm' as WidgetSize, order: i,
      })),
    },
  },
}
export const WORKBENCH_PRESETS = PRESETS
export type PresetName = keyof typeof PRESETS

const KEY = 'aa.workbench.v2'

export function loadLayout(): WorkbenchLayout {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return DEFAULT_LAYOUT
    const parsed = JSON.parse(raw) as Partial<WorkbenchLayout>
    if (parsed?.v !== 1) return DEFAULT_LAYOUT
    // merge so new widget defs appear even if saved layout is old
    const saved = parsed as WorkbenchLayout
    return { ...DEFAULT_LAYOUT, ...saved, slots: saved.slots ?? DEFAULT_LAYOUT.slots }
  } catch {
    return DEFAULT_LAYOUT
  }
}

export function saveLayout(layout: WorkbenchLayout): void {
  try { localStorage.setItem(KEY, JSON.stringify(layout)) } catch { /* quota */ }
}

export function resetLayout(): WorkbenchLayout {
  try { localStorage.removeItem(KEY) } catch { /* ignore */ }
  return DEFAULT_LAYOUT
}

export function applyPreset(current: WorkbenchLayout, name: PresetName): WorkbenchLayout {
  return { ...current, ...PRESETS[name].patch } as WorkbenchLayout
}
