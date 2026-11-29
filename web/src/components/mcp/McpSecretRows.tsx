import { Lock, Plus, Trash2 } from '../../ui/icons'
import { Button, IconButton } from '../../ui'
import { useT } from '../../lib/i18n'
import type { McpSecretDraftRow } from '../../lib/api/mcp'
import './mcp.css'

export function McpSecretRows({
  label,
  rows,
  keyPlaceholder,
  disabled,
  onChange,
}: {
  label: string
  rows: McpSecretDraftRow[]
  keyPlaceholder: string
  disabled?: boolean
  onChange: (next: McpSecretDraftRow[]) => void
}) {
  const t = useT()

  const addRow = () => {
    onChange([
      ...rows,
      {
        id: `row_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        key: '',
        value: '',
        configured: false,
        dirty: false,
      },
    ])
  }

  const updateRow = (id: string, patch: Partial<McpSecretDraftRow>) => {
    onChange(
      rows.map((r) => {
        if (r.id !== id) return r
        const next = { ...r, ...patch }
        if (patch.key !== undefined && patch.key !== r.key) {
          next.configured = false
        }
        return next
      }),
    )
  }

  const removeRow = (id: string) => {
    onChange(rows.filter((r) => r.id !== id))
  }

  return (
    <div className="mcp-field is-wide">
      <div className="row between gap-2">
        <span className="field-label">{label}</span>
        <Button type="button" variant="ghost" size="sm" icon={Plus} disabled={disabled} onClick={addRow}>
          {t('mcp.form.secretAdd')}
        </Button>
      </div>
      <div className="mcp-secret-list">
        {rows.map((row) => {
          const isKept = row.configured && !row.dirty && row.value.length === 0
          return (
            <div key={row.id} className="mcp-secret-row">
              <input
                className="input"
                value={row.key}
                disabled={disabled}
                placeholder={keyPlaceholder}
                aria-label={`${label} ${t('mcp.form.secretRowKey')}`}
                onChange={(e) => updateRow(row.id, { key: e.target.value })}
              />
              <div className="mcp-secret-input-wrap">
                <input
                  className="input"
                  type="password"
                  autoComplete="off"
                  value={row.value}
                  disabled={disabled}
                  placeholder={isKept ? t('mcp.form.secretSavedPh') : t('mcp.form.secretNewPh')}
                  aria-label={`${label} ${t('mcp.form.secretRowVal')}`}
                  onChange={(e) => updateRow(row.id, { value: e.target.value, dirty: true })}
                />
                {isKept && <Lock size={14} className="mcp-secret-lock" aria-hidden />}
              </div>
              <IconButton
                type="button"
                icon={Trash2}
                label={t('mcp.form.secretRemove')}
                disabled={disabled}
                onClick={() => removeRow(row.id)}
              />
            </div>
          )
        })}
      </div>
    </div>
  )
}
