/**
 * `ui.draftSessionOptions` Plugin Extension Slot (`0.2.0` Phase 2B).
 *
 * Renders option groups contributed by enabled plugins (e.g., `community.git-worktree` isolated Git Worktree
 * toggle, base branch, and dirty fork switch) inside `DraftSession`. Gracefully disappears with zero errors
 * when the contributing plugin is disabled or uninstalled.
 */
import { useEffect, useMemo } from 'react'
import { useLang } from '../../lib/i18n'
import { resolvePluginText } from '../../lib/api/plugins'
import {
  matchesDraftSessionOptionContext,
  useUiContributions,
  type RegisteredDraftSessionOption,
} from '../../kernel/uiRegistry'
import { PluginIcon } from './PluginIcon'
import './draft-session-options.css'

export type DraftPluginOptionsMap = Record<string, Record<string, unknown>>

export interface DraftSessionOptionsSlotProps {
  hasProject: boolean
  cwd?: string
  workspaceHints?: readonly string[]
  disabled?: boolean
  /** Optional plugin IDs rendered by a specialized compact slot (e.g. GitWorktreeContextBar). */
  excludePluginIds?: readonly string[]
  value: DraftPluginOptionsMap
  onChange: (next: DraftPluginOptionsMap) => void
}

/** Build initial default values for active draftSessionOptions without clobbering existing user choices or retaining undeclared keys. */
export function mergeDraftSessionOptionDefaults(
  options: readonly RegisteredDraftSessionOption[],
  current: DraftPluginOptionsMap,
  preservePluginIds?: readonly string[],
): DraftPluginOptionsMap {
  const preserveSet = preservePluginIds && preservePluginIds.length > 0 ? new Set(preservePluginIds) : null
  const allowedFieldsByPlugin = new Map<string, Set<string>>()
  for (const opt of options) {
    let set = allowedFieldsByPlugin.get(opt.pluginId)
    if (!set) {
      set = new Set<string>()
      allowedFieldsByPlugin.set(opt.pluginId, set)
    }
    for (const fieldKey of Object.keys(opt.fields)) set.add(fieldKey)
  }
  const next: DraftPluginOptionsMap = {}
  for (const [pid, vals] of Object.entries(current)) {
    if (preserveSet?.has(pid)) {
      if (vals && typeof vals === 'object' && Object.keys(vals).length > 0) {
        next[pid] = vals
      }
      continue
    }
    const allowedFields = allowedFieldsByPlugin.get(pid)
    if (!allowedFields) continue
    const clean: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(vals)) {
      if (allowedFields.has(k)) clean[k] = v
    }
    if (Object.keys(clean).length > 0) next[pid] = clean
  }
  for (const opt of options) {
    const bucket = next[opt.pluginId] ?? {}
    for (const [fieldKey, field] of Object.entries(opt.fields)) {
      if (!(fieldKey in bucket) && field.default !== undefined) {
        bucket[fieldKey] = field.default
      }
    }
    if (Object.keys(bucket).length > 0) {
      next[opt.pluginId] = bucket
    }
  }
  return next
}

/** Filter out disabled, non-matching, undeclared, or empty entries before sending `pluginOptions` to `POST /api/v1/sessions`. */
export function buildActiveDraftPluginOptionsPayload(
  options: readonly RegisteredDraftSessionOption[],
  values: DraftPluginOptionsMap,
  ctx?: { hasProject: boolean; cwd?: string | undefined; workspaceHints?: readonly string[] | undefined },
): DraftPluginOptionsMap | undefined {
  const matched = ctx
    ? options.filter((opt) => matchesDraftSessionOptionContext(opt, ctx))
    : options
  if (matched.length === 0) return undefined
  const allowedFieldsByPlugin = new Map<string, Set<string>>()
  for (const opt of matched) {
    let set = allowedFieldsByPlugin.get(opt.pluginId)
    if (!set) {
      set = new Set<string>()
      allowedFieldsByPlugin.set(opt.pluginId, set)
    }
    for (const fieldKey of Object.keys(opt.fields)) set.add(fieldKey)
  }
  const out: DraftPluginOptionsMap = {}
  for (const [pluginId, raw] of Object.entries(values)) {
    const allowedFields = allowedFieldsByPlugin.get(pluginId)
    if (!allowedFields || !raw || typeof raw !== 'object') continue
    const clean: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(raw)) {
      if (!allowedFields.has(k)) continue
      if (v === undefined || v === '') continue
      clean[k] = v
    }
    if (Object.keys(clean).length > 0) out[pluginId] = clean
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function DraftSessionOptionsSlot({
  hasProject,
  cwd,
  workspaceHints,
  disabled = false,
  excludePluginIds,
  value,
  onChange,
}: DraftSessionOptionsSlotProps) {
  const lang = useLang()
  const ui = useUiContributions()

  const matchingOptions = useMemo(
    () =>
      ui.draftSessionOptions.filter((opt) =>
        (!excludePluginIds || !excludePluginIds.includes(opt.pluginId))
        && matchesDraftSessionOptionContext(opt, { hasProject, cwd, workspaceHints }),
      ),
    [ui.draftSessionOptions, excludePluginIds, hasProject, cwd, workspaceHints],
  )

  useEffect(() => {
    const merged = mergeDraftSessionOptionDefaults(matchingOptions, value, excludePluginIds)
    if (JSON.stringify(merged) !== JSON.stringify(value)) {
      onChange(merged)
    }
  }, [matchingOptions, value, excludePluginIds, onChange])

  if (matchingOptions.length === 0) return null

  const updateField = (pluginId: string, fieldKey: string, nextVal: unknown) => {
    onChange({
      ...value,
      [pluginId]: {
        ...(value[pluginId] ?? {}),
        [fieldKey]: nextVal,
      },
    })
  }

  return (
    <div className="draft-plugin-opts" data-testid="draft-session-options">
      {matchingOptions.map((opt) => {
        const vals = value[opt.pluginId] ?? {}
        return (
          <div
            key={`${opt.pluginId}:${opt.id}`}
            className="draft-plugin-opt-card"
            data-plugin-id={opt.pluginId}
            data-option-id={opt.id}
          >
            <div className="draft-plugin-opt-head">
              <PluginIcon name={opt.icon === 'git-fork' ? 'git-branch' : opt.icon} size={14} />
              <span className="draft-plugin-opt-title">{resolvePluginText(opt.label, lang)}</span>
              <span className="draft-plugin-opt-plugin">{opt.pluginId}</span>
            </div>
            <div className="draft-plugin-opt-fields">
              {Object.entries(opt.fields).map(([fieldKey, field]) => {
                const label = resolvePluginText(field.title, lang)
                const desc = field.description ? resolvePluginText(field.description, lang) : undefined
                const cur = vals[fieldKey] ?? field.default
                if (field.type === 'boolean' || field.uiWidget === 'toggle') {
                  return (
                    <label key={fieldKey} className="draft-plugin-opt-toggle" title={desc}>
                      <input
                        type="checkbox"
                        disabled={disabled}
                        checked={Boolean(cur)}
                        onChange={(e) => updateField(opt.pluginId, fieldKey, e.target.checked)}
                      />
                      <span>{label}</span>
                    </label>
                  )
                }
                if (Array.isArray(field.enum) && field.enum.length > 0) {
                  return (
                    <label key={fieldKey} className="draft-plugin-opt-input" title={desc}>
                      <span className="draft-plugin-opt-label">{label}</span>
                      <select
                        disabled={disabled}
                        value={String(cur ?? '')}
                        onChange={(e) => updateField(opt.pluginId, fieldKey, e.target.value)}
                      >
                        {field.enum.map((ev) => (
                          <option key={String(ev)} value={String(ev)}>{String(ev)}</option>
                        ))}
                      </select>
                    </label>
                  )
                }
                return (
                  <label key={fieldKey} className="draft-plugin-opt-input" title={desc}>
                    <span className="draft-plugin-opt-label">{label}</span>
                    <input
                      type={field.type === 'number' ? 'number' : 'text'}
                      disabled={disabled}
                      value={cur === undefined || cur === null ? '' : String(cur)}
                      placeholder={typeof field.default === 'string' ? field.default : ''}
                      onChange={(e) =>
                        updateField(
                          opt.pluginId,
                          fieldKey,
                          field.type === 'number'
                            ? (e.target.value === '' ? undefined : Number(e.target.value))
                            : e.target.value,
                        )
                      }
                    />
                  </label>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}
