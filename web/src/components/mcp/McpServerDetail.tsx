import { useEffect, useMemo, useState } from 'react'
import { ChevronLeft, Lock, RefreshCw, Trash2 } from '../../ui/icons'
import { Button, ConfirmDialog, Pill, Skeleton, Switch } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import type { McpServerSummary, McpServerView } from '../../data/types'
import { hasMcpDestinationChanged, mcpAuthNeedsSignIn } from '../../lib/api/mcp'
import { getMcpStore, useMcpServerDetail, useMcpStore } from '../../features/mcp/mcpStore'
import { errText } from '../../features/live/errors'
import {
  McpServerForm,
  buildPayloadFromDraft,
  draftFromServerView,
  validateMcpDraft,
  type McpServerFormDraft,
} from './McpServerForm'
import { McpAppIcon } from './McpAppIcon'
import { McpToolsBrowser } from './McpToolsBrowser'
import { McpAgentBindingsPanel } from './McpAgentBindingsPanel'
import './mcp.css'

export function McpServerDetail({
  serverId,
  servers,
  onBack,
  onOpenOAuth,
}: {
  serverId: string
  servers: readonly McpServerSummary[]
  onBack: () => void
  onOpenOAuth: (server: McpServerView) => void
}) {
  const t = useT()
  const { toast } = useStore()
  const { server, bindings, loading, refresh } = useMcpServerDetail(serverId)
  const conflict = useMcpStore((s) => s.conflictByServer[serverId])

  const [draft, setDraft] = useState<McpServerFormDraft | null>(null)
  const [draftVersion, setDraftVersion] = useState<number>(0)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [saveErr, setSaveErr] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [signingOut, setSigningOut] = useState(false)

  useEffect(() => {
    if (!server) return
    if (!draft || (!dirty && draftVersion !== server.version)) {
      setDraft(draftFromServerView(server))
      setDraftVersion(server.version)
      setDirty(false)
      setSaveErr('')
    }
  }, [server, draft, dirty, draftVersion])

  const takenSlugs = useMemo(
    () => new Set(servers.filter((s) => s.id !== serverId).map((s) => s.slug.toLowerCase())),
    [serverId, servers],
  )

  const reloadLatest = async () => {
    setSaveErr('')
    getMcpStore().getState().clearConflict(serverId)
    const fresh = await refresh()
    if (fresh?.server) {
      setDraft(draftFromServerView(fresh.server))
      setDraftVersion(fresh.server.version)
      setDirty(false)
    }
  }

  const toggleEnabled = async (nextEnabled: boolean) => {
    if (!server || saving || toggling) return
    setToggling(true)
    try {
      const updated = await getMcpStore().getState().patchServer(server.id, {
        version: server.version,
        enabled: nextEnabled,
      })
      setDraftVersion(updated.version)
      setDraft((prev) => (prev ? { ...prev, enabled: updated.enabled } : prev))
      toast(t('mcp.form.saved'), { tone: 'ok' })
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('live.err.E_NETWORK'), { tone: 'danger' })
      void refresh()
    } finally {
      setToggling(false)
    }
  }

  const saveChanges = async () => {
    if (!server || !draft || saving || toggling) return
    const validationErr = validateMcpDraft(draft, t)
    if (validationErr) {
      setSaveErr(validationErr)
      return
    }
    const destChanged = hasMcpDestinationChanged(
      { transport: server.transport, url: server.url, command: server.command },
      { transport: draft.transport, url: draft.url, command: draft.command },
    )
    const payload = buildPayloadFromDraft(draft, true, destChanged)
    setSaving(true)
    setSaveErr('')
    try {
      const updated = await getMcpStore().getState().patchServer(server.id, {
        version: draftVersion || server.version,
        ...payload,
      })
      setDraft(draftFromServerView(updated))
      setDraftVersion(updated.version)
      setDirty(false)
      toast(t('mcp.form.saved'), { tone: 'ok' })
    } catch (e) {
      setSaveErr(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('live.err.E_NETWORK'))
    } finally {
      setSaving(false)
    }
  }

  const handleSignOut = async () => {
    if (!server || signingOut) return
    setSigningOut(true)
    try {
      await getMcpStore().getState().signOutOAuth(server.id)
      toast(t('mcp.detail.signedOut'), { tone: 'ok' })
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('live.err.E_NETWORK'), { tone: 'danger' })
    } finally {
      setSigningOut(false)
    }
  }

  const handleDelete = async () => {
    if (!server || deleting) return
    setDeleting(true)
    try {
      const name = server.name
      await getMcpStore().getState().deleteServer(server.id)
      toast(t('mcp.detail.deleted', { name }), { tone: 'ok' })
      onBack()
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('live.err.E_NETWORK'), { tone: 'danger' })
    } finally {
      setDeleting(false)
    }
  }

  if (loading && !server) {
    return (
      <div className="settings-stack">
        <Button type="button" variant="ghost" size="sm" icon={ChevronLeft} onClick={onBack}>
          {t('mcp.back')}
        </Button>
        <Skeleton h={96} />
        <Skeleton h={180} />
      </div>
    )
  }

  if (!server || !draft) {
    return (
      <div className="settings-stack">
        <Button type="button" variant="ghost" size="sm" icon={ChevronLeft} onClick={onBack}>
          {t('mcp.back')}
        </Button>
        <p className="settings-hint">{t('live.err.E_NOT_FOUND')}</p>
      </div>
    )
  }

  const needsSignIn = mcpAuthNeedsSignIn(server)
  const canSignOut =
    server.authStatus === 'authorized' ||
    server.authStatus === 'expired' ||
    server.authStatus === 'needs_reauth' ||
    server.credentials.hasAccessToken ||
    server.credentials.hasRefreshToken

  const authTone =
    server.authStatus === 'authorized'
      ? 'ok'
      : server.authStatus === 'error' || server.authStatus === 'needs_reauth' || server.authStatus === 'expired'
        ? 'warn'
        : 'info'

  return (
    <div className="settings-stack">
      <div className="mcp-detail-head">
        <div className="mcp-detail-title">
          <Button type="button" variant="ghost" size="sm" icon={ChevronLeft} onClick={onBack}>
            {t('mcp.back')}
          </Button>
          <McpAppIcon item={server} size="md" />
          <h3>{server.name}</h3>
          <code className="mcp-server-slug">{server.slug}</code>
          <Pill tone="info">{t(`mcp.transport.${server.transport}`)}</Pill>
        </div>

        <div className="mcp-detail-actions">
          <Switch
            checked={server.enabled}
            label={t('mcp.enableLabel', { name: server.name })}
            onChange={(next) => void toggleEnabled(next)}
          />
          <Button
            type="button"
            variant="danger"
            size="sm"
            icon={Trash2}
            disabled={deleting}
            onClick={() => setConfirmDelete(true)}
          >
            {t('mcp.detail.delete')}
          </Button>
        </div>
      </div>

      {server.authType === 'oauth2' && (
        <div className="settings-panel">
          <div className="row between gap-3 wrap">
            <div className="stack gap-1">
              <div className="row gap-2 wrap">
                <Lock size={15} aria-hidden />
                <strong>{t('mcp.detail.oauthTitle')}</strong>
                <Pill tone={authTone}>{t(`mcp.authStatus.${server.authStatus}`)}</Pill>
              </div>
              {server.lastError && server.authStatus === 'error' && (
                <span className="settings-err">{server.lastError}</span>
              )}
            </div>
            <div className="row gap-2 wrap">
              <Button
                type="button"
                variant={needsSignIn ? 'primary' : 'secondary'}
                size="sm"
                onClick={() => onOpenOAuth(server)}
              >
                {server.authStatus === 'authorized' ? t('mcp.detail.reauth') : t('mcp.detail.signIn')}
              </Button>
              {canSignOut && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={signingOut}
                  onClick={() => void handleSignOut()}
                >
                  {t('mcp.detail.signOut')}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      <McpToolsBrowser server={server} />

      <div className="settings-panel">
        <strong>{t('mcp.detail.configTitle')}</strong>

        {conflict?.reason === 'mcp_server_stale' && (
          <div className="mcp-warn-box" role="alert">
            <strong>{t('mcp.form.staleTitle')}</strong>
            <span>
              {t('mcp.form.staleBody', {
                got: conflict.gotVersion ?? draftVersion,
                expected: conflict.expectedVersion ?? server.version,
              })}
            </span>
            <div>
              <Button type="button" size="sm" variant="secondary" icon={RefreshCw} onClick={() => void reloadLatest()}>
                {t('mcp.form.reloadLatest')}
              </Button>
            </div>
          </div>
        )}

        <McpServerForm
          draft={draft}
          initialDestination={{ transport: server.transport, url: server.url, command: server.command }}
          takenSlugs={takenSlugs}
          isEdit
          disabled={saving}
          idPrefix={`mcp-edit-${server.id}`}
          onChange={(next) => { setDraft(next); setDirty(true) }}
        />

        {saveErr && <div className="mcp-err-box" role="alert">{saveErr}</div>}

        <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
          {dirty && (
            <Button type="button" variant="ghost" disabled={saving || toggling} onClick={() => void reloadLatest()}>
              {t('common.cancel')}
            </Button>
          )}
          <Button type="button" variant="primary" disabled={saving || toggling || !dirty} onClick={() => void saveChanges()}>
            {saving ? t('mcp.form.saving') : t('mcp.form.saveChanges')}
          </Button>
        </div>
      </div>

      <McpAgentBindingsPanel server={server} bindings={bindings} />

      <ConfirmDialog
        open={confirmDelete}
        danger
        title={t('mcp.detail.deleteTitle', { name: server.name })}
        body={t('mcp.detail.deleteBody', { name: server.name })}
        confirmLabel={t('mcp.detail.delete')}
        onConfirm={() => void handleDelete()}
        onClose={() => setConfirmDelete(false)}
      />
    </div>
  )
}
