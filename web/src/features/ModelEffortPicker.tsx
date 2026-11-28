import { useEffect, useRef } from 'react'
import { useT } from '../lib/i18n'
import { useAgentCatalog, effortsOf, modelOf, type AgentCatalog } from '../lib/api/catalog'
import './model-effort.css'

export interface ModelEffortValue { model?: string; effort?: string }

/**
 * Model + reasoning-effort choice for work that is about to be dispatched (todo launch, proposal approval).
 * The options are read from the device that will run the agent (`GET /agents/:id/catalog`, the same source as the chat
 * composer); nothing is hard-coded. "Default" means: send nothing and let the agent use its own configuration.
 * If the device did not publish a model list the picker says so instead of inventing choices.
 */
export function ModelEffortPicker({ agentId, deviceId, value, onChange, disabled, idPrefix = 'mep' }: {
  /** wire or UI agent id (the `<device>:` prefix is stripped) */
  agentId: string | undefined
  deviceId?: string | null
  value: ModelEffortValue
  onChange: (v: ModelEffortValue) => void
  disabled?: boolean
  idPrefix?: string
}) {
  const t = useT()
  const { data, loading, error } = useAgentCatalog(agentId, deviceId)
  const reported = useRef<string>('')

  // A model/effort chosen for another agent (or no longer offered) must not be sent: drop it as soon as the catalogue disagrees.
  useEffect(() => {
    if (!data || data.models.length === 0) return
    const stale = (value.model !== undefined && !data.models.some((m) => m.id === value.model))
      || (value.effort !== undefined && !effortsOf(data, value.model).some((e) => e.id === value.effort))
    const sig = `${data.agentId}|${value.model ?? ''}|${value.effort ?? ''}`
    if (stale && reported.current !== sig) {
      reported.current = sig
      onChange({ ...(value.model !== undefined && data.models.some((m) => m.id === value.model) ? { model: value.model } : {}) })
    }
  }, [data, value.model, value.effort, onChange, value])

  if (!agentId) return null
  if (loading && !data) return <div className="mep mep-note">{t('pick.loading')}</div>
  if (error || !data || data.models.length === 0) {
    return <div className="mep mep-note" role="status">{t(error?.code === 'E_DEVICE_OFFLINE' ? 'pick.offline' : 'pick.unavailable')}</div>
  }

  const shown = modelOf(data, value.model)
  const efforts = effortsOf(data, value.model)
  const defaultModelLabel = labelOf(data, data.model)

  return (
    <div className="mep">
      <label className="mep-field" htmlFor={`${idPrefix}-model`}>
        <span className="mep-label">{t('pick.model')}</span>
        <select id={`${idPrefix}-model`} className="select mep-select" disabled={disabled} value={value.model ?? ''}
          onChange={(e) => onChange(e.target.value ? { model: e.target.value } : {})}>
          <option value="">{t('pick.default')}{defaultModelLabel ? ` · ${defaultModelLabel}` : ''}</option>
          {data.models.map((m) => <option key={m.id} value={m.id}>{m.name ?? m.id}</option>)}
        </select>
      </label>
      {efforts.length > 0 && (
        <label className="mep-field" htmlFor={`${idPrefix}-effort`}>
          <span className="mep-label">{t('pick.effort')}</span>
          <select id={`${idPrefix}-effort`} className="select mep-select" disabled={disabled} value={value.effort ?? ''}
            onChange={(e) => onChange({ ...(value.model !== undefined ? { model: value.model } : {}), ...(e.target.value ? { effort: e.target.value } : {}) })}>
            <option value="">{t('pick.default')}{shown?.defaultEffort ? ` · ${effortLabel(shown, shown.defaultEffort)}` : ''}</option>
            {efforts.map((x) => <option key={x.id} value={x.id}>{x.name ?? x.id}</option>)}
          </select>
        </label>
      )}
    </div>
  )
}

function labelOf(c: AgentCatalog, id: string | undefined): string {
  if (!id) return ''
  return c.models.find((m) => m.id === id)?.name ?? id
}
function effortLabel(m: { efforts?: { id: string; name?: string }[] }, id: string): string {
  return m.efforts?.find((e) => e.id === id)?.name ?? id
}
