import { useMemo, useState } from 'react'
import { ChevronDown, RefreshCw, Search } from '../../ui/icons'
import { Button, Pill, SelectField, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import type { McpServerView } from '../../data/types'
import { useLiveDevices } from '../../features/live/useLive'
import { getMcpStore, useMcpStore } from '../../features/mcp/mcpStore'
import { errText } from '../../features/live/errors'
import './mcp.css'

export function McpToolsBrowser({ server }: { server: McpServerView }) {
  const t = useT()
  const { toast } = useStore()
  const devices = useLiveDevices()
  const onlineDevices = useMemo(
    () => devices.data.filter((d) => d.state !== 'offline'),
    [devices.data],
  )

  const testing = useMcpStore((s) => Boolean(s.testingIds[server.id]))
  const lastTest = useMcpStore((s) => s.testResultsById[server.id])
  const ambiguous = useMcpStore((s) => s.ambiguousDevicesById[server.id])

  const [selectedDeviceId, setSelectedDeviceId] = useState('')
  const [query, setQuery] = useState('')
  const [showInstructions, setShowInstructions] = useState(false)
  const [expandedTool, setExpandedTool] = useState<string | null>(null)
  const [testErr, setTestErr] = useState('')

  const runTest = async (deviceOverride?: string) => {
    setTestErr('')
    const did = deviceOverride ?? (selectedDeviceId || undefined)
    try {
      const res = await getMcpStore().getState().testServer(server.id, did ? { deviceId: did } : undefined)
      if (res.ok) {
        toast(t('mcp.tools.testOk', { n: res.server.cachedTools.length, ms: res.latencyMs }), { tone: 'ok' })
      } else {
        const msg = res.error || res.server.lastError || 'E_UNAVAILABLE'
        setTestErr(t('mcp.tools.testFail', { error: msg }))
      }
    } catch (e) {
      const msg = isApiError(e) ? errText(t, e.code, e.details, e.message) : t('live.err.E_NETWORK')
      setTestErr(t('mcp.tools.testFail', { error: msg }))
    }
  }

  const tools = server.cachedTools ?? []
  const filteredTools = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return tools
    return tools.filter(
      (tool) =>
        tool.name.toLowerCase().includes(q) ||
        tool.publicName.toLowerCase().includes(q) ||
        (tool.description ?? '').toLowerCase().includes(q),
    )
  }, [query, tools])

  const infoText = [server.serverInfo?.title || server.serverInfo?.name, server.serverInfo?.version]
    .filter(Boolean)
    .join(' v')

  const testedLabel = server.lastTestedAt
    ? new Date(server.lastTestedAt).toLocaleString()
    : null

  return (
    <div className="settings-panel">
      <div className="row between gap-3 wrap">
        <div className="stack gap-1">
          <strong>{t('mcp.tools.title')}</strong>
          <div className="row gap-2 wrap settings-hint">
            <Pill tone={server.connectionStatus === 'connected' ? 'ok' : server.connectionStatus === 'error' ? 'danger' : 'info'}>
              {t(`mcp.connStatus.${server.connectionStatus}`)}
            </Pill>
            {typeof server.lastLatencyMs === 'number' && (
              <span>{t('mcp.latency', { ms: server.lastLatencyMs })}</span>
            )}
            {testedLabel && <span>{t('mcp.tools.lastTested', { when: testedLabel })}</span>}
          </div>
        </div>

        <Button
          type="button"
          variant="secondary"
          size="sm"
          icon={RefreshCw}
          disabled={testing}
          onClick={() => void runTest()}
        >
          {testing ? t('mcp.tools.testing') : t('mcp.tools.test')}
        </Button>
      </div>

      {server.transport === 'stdio' && onlineDevices.length > 1 && (
        <div className="mcp-field">
          <label className="field-label" htmlFor="mcp-test-device">{t('mcp.tools.deviceLabel')}</label>
          <SelectField
            id="mcp-test-device"
            value={selectedDeviceId}
            disabled={testing}
            ariaLabel={t('mcp.tools.deviceLabel')}
            sheetTitle={t('mcp.tools.deviceLabel')}
            options={[
              { value: '', label: t('mcp.tools.deviceAuto') },
              ...onlineDevices.map((d) => ({ value: d.id, label: d.name })),
            ]}
            onChange={setSelectedDeviceId}
          />
        </div>
      )}

      {ambiguous && ambiguous.length > 0 && (
        <div className="mcp-warn-box" role="alert">
          <span>{t('mcp.tools.deviceAmbiguous')}</span>
          <div className="row gap-2 wrap">
            {ambiguous.map((c) => (
              <Button
                key={c.deviceId}
                type="button"
                size="sm"
                variant="secondary"
                disabled={testing}
                onClick={() => {
                  setSelectedDeviceId(c.deviceId)
                  void runTest(c.deviceId)
                }}
              >
                {c.deviceName}
              </Button>
            ))}
          </div>
        </div>
      )}

      {(testErr || (server.connectionStatus === 'error' && server.lastError)) && (
        <div className="mcp-err-box" role="alert">
          <span>{testErr || server.lastError}</span>
        </div>
      )}

      {lastTest?.ok && (
        <div className="mcp-ok-box">
          <span>{t('mcp.tools.testOk', { n: lastTest.server.cachedTools.length, ms: lastTest.latencyMs })}</span>
        </div>
      )}

      {infoText && (
        <span className="settings-hint">{t('mcp.tools.serverInfo', { info: infoText })}</span>
      )}

      {server.instructions && (
        <div className="settings-collapse">
          <button
            type="button"
            className="settings-collapse-head"
            aria-expanded={showInstructions}
            onClick={() => setShowInstructions((v) => !v)}
          >
            <span className="grow">{t('mcp.tools.instructions')}</span>
            <ChevronDown size={16} aria-hidden className={cx('settings-chev', showInstructions && 'is-open')} />
          </button>
          {showInstructions && (
            <div className="settings-collapse-body">
              <pre className="mcp-tool-schema">{server.instructions}</pre>
            </div>
          )}
        </div>
      )}

      {tools.length > 0 && (
        <div className="mcp-search-wrap">
          <Search size={15} aria-hidden />
          <input
            className="input"
            value={query}
            placeholder={t('mcp.tools.searchPh')}
            aria-label={t('mcp.tools.searchPh')}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}

      {tools.length === 0 ? (
        <p className="settings-hint">{t('mcp.tools.empty')}</p>
      ) : filteredTools.length === 0 ? (
        <p className="settings-hint">{t('mcp.tools.noMatch')}</p>
      ) : (
        <div className="mcp-tools-list">
          {filteredTools.map((tool) => {
            const isOpen = expandedTool === tool.name
            return (
              <div key={tool.name} className="mcp-tool-item">
                <div className="mcp-tool-head">
                  <div className="row gap-2 wrap">
                    <strong>{tool.name}</strong>
                    <code className="mcp-tool-code" title={t('mcp.tools.publicName')}>{tool.publicName}</code>
                  </div>
                  {tool.inputSchema && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setExpandedTool(isOpen ? null : tool.name)}
                    >
                      {t('mcp.tools.schema')}
                    </Button>
                  )}
                </div>
                {tool.description && <p className="mcp-catalog-desc">{tool.description}</p>}
                {isOpen && tool.inputSchema && (
                  <pre className="mcp-tool-schema">{JSON.stringify(tool.inputSchema, null, 2)}</pre>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
