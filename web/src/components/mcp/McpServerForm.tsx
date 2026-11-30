import { useState } from 'react'
import { ChevronDown, Lock } from '../../ui/icons'
import { AutoGrowTextarea, Button, SelectField, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import type { McpAuthType, McpOAuthMode, McpSecretRowView, McpServerView, McpTransport } from '../../data/types'
import {
  buildMcpPatchCredentials,
  countLostKeptSecretsOnDestinationChange,
  hasMcpDestinationChanged,
  isValidMcpHttpUrl,
  slugifyMcpName,
  validateMcpSlug,
  type McpSecretDraftRow,
} from '../../lib/api/mcp'
import { McpSecretRows } from './McpSecretRows'
import './mcp.css'

export interface McpServerFormDraft {
  name: string
  slug: string
  slugTouched: boolean
  enabled: boolean
  transport: McpTransport
  url: string
  command: string
  argsText: string
  cwd: string
  authType: McpAuthType
  apiKeyHeader: string
  apiKeyPrefix: string
  apiKeyValue: string
  apiKeyKeep: boolean
  apiKeyReplacing: boolean
  bearerValue: string
  bearerKeep: boolean
  bearerReplacing: boolean
  headers: McpSecretDraftRow[]
  env: McpSecretDraftRow[]
  oauthMode: McpOAuthMode
  clientId: string
  clientSecretValue: string
  clientSecretKeep: boolean
  scopesText: string
  authorizationServer: string
  resource: string
  toolCallTimeoutMs: string
}

function rowsFromViews(views: readonly McpSecretRowView[] | undefined, prefix: string): McpSecretDraftRow[] {
  return (views ?? []).map((r, i) => ({
    id: `${prefix}_${i}_${r.key}`,
    key: r.key,
    value: '',
    configured: r.configured,
    dirty: false,
  }))
}

function shellQuoteArg(arg: string): string {
  if (arg === '' || /[\s"'\\]/.test(arg)) {
    return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  }
  return arg
}

export function formatArgsText(args: readonly string[] | undefined | null): string {
  const list = args ?? []
  if (list.length === 0) return ''
  if (
    list.length > 1 &&
    list.some((a) => /\s/.test(a)) &&
    list.every((a) => !/[\r\n"'\\]/.test(a) && a.length > 0 && a.trim() === a)
  ) {
    return list.join('\n')
  }
  return list.map(shellQuoteArg).join(' ')
}

export function draftFromServerView(s: McpServerView): McpServerFormDraft {
  return {
    name: s.name,
    slug: s.slug,
    slugTouched: true,
    enabled: s.enabled,
    transport: s.transport,
    url: s.url ?? '',
    command: s.command ?? '',
    argsText: formatArgsText(s.args),
    cwd: s.cwd ?? '',
    authType: s.authType,
    apiKeyHeader: s.authConfig?.apiKeyHeader ?? 'X-API-Key',
    apiKeyPrefix: s.authConfig?.apiKeyPrefix ?? '',
    apiKeyValue: '',
    apiKeyKeep: Boolean(s.credentials?.hasApiKey),
    apiKeyReplacing: false,
    bearerValue: '',
    bearerKeep: Boolean(s.credentials?.hasBearerToken),
    bearerReplacing: false,
    headers: rowsFromViews(s.credentials?.headers, 'hdr'),
    env: rowsFromViews(s.credentials?.env, 'env'),
    oauthMode: s.authConfig?.oauthMode ?? 'auto',
    clientId: s.authConfig?.clientId ?? '',
    clientSecretValue: '',
    clientSecretKeep: Boolean(s.credentials?.hasClientSecret),
    scopesText: (s.authConfig?.scopes ?? []).join(' '),
    authorizationServer: s.authConfig?.authorizationServer ?? '',
    resource: s.authConfig?.resource ?? '',
    toolCallTimeoutMs: s.toolCallTimeoutMs ? String(s.toolCallTimeoutMs) : '',
  }
}

export function emptyMcpFormDraft(overrides?: Partial<McpServerFormDraft>): McpServerFormDraft {
  return {
    name: '',
    slug: '',
    slugTouched: false,
    enabled: true,
    transport: 'streamable-http',
    url: '',
    command: '',
    argsText: '',
    cwd: '',
    authType: 'none',
    apiKeyHeader: 'X-API-Key',
    apiKeyPrefix: '',
    apiKeyValue: '',
    apiKeyKeep: false,
    apiKeyReplacing: false,
    bearerValue: '',
    bearerKeep: false,
    bearerReplacing: false,
    headers: [],
    env: [],
    oauthMode: 'auto',
    clientId: '',
    clientSecretValue: '',
    clientSecretKeep: false,
    scopesText: '',
    authorizationServer: '',
    resource: '',
    toolCallTimeoutMs: '',
    ...overrides,
  }
}

function hasQuoteSpanningNewline(input: string): boolean {
  let quote: '"' | "'" | null = null
  let crossedNewline = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (quote) {
      if (ch === quote) {
        if (crossedNewline) return true
        quote = null
        crossedNewline = false
      } else if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        const next = input[++i]!
        if (next === '\n' || next === '\r') crossedNewline = true
      } else if (ch === '\n' || ch === '\r') {
        crossedNewline = true
      }
    } else if ((ch === '"' || ch === "'") && (i === 0 || /[\s=]/.test(input[i - 1]!))) {
      quote = ch
      crossedNewline = false
    } else if (ch === '\\' && i + 1 < input.length) {
      i++
    }
  }
  return false
}

export function parseArgsText(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  if (trimmed.includes('\n') && !hasQuoteSpanningNewline(trimmed)) {
    return trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
  }
  const out: string[] = []
  let cur = ''
  let hasToken = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (quote) {
      if (ch === quote) quote = null
      else if (ch === '\\' && quote === '"' && i + 1 < trimmed.length) cur += trimmed[++i]!
      else cur += ch
    } else if ((ch === '"' || ch === "'") && (i === 0 || /[\s=]/.test(trimmed[i - 1]!))) {
      quote = ch
      hasToken = true
    } else if (ch === '\\' && i + 1 < trimmed.length) {
      cur += trimmed[++i]!
      hasToken = true
    } else if (/\s/.test(ch)) {
      if (hasToken || cur) { out.push(cur); cur = ''; hasToken = false }
    } else {
      cur += ch
      hasToken = true
    }
  }
  if (hasToken || cur) out.push(cur)
  return out
}

export function validateMcpDraft(
  draft: McpServerFormDraft,
  t: (k: string, vars?: Record<string, string | number>) => string,
): string | null {
  if (!draft.name.trim()) return t('mcp.form.name')
  const slugRes = validateMcpSlug(draft.slug.trim())
  if (!slugRes.ok) {
    return slugRes.reason === 'reserved' ? t('mcp.form.slugReserved') : t('mcp.form.slugInvalid')
  }
  if (draft.transport === 'stdio') {
    if (!draft.command.trim()) return t('mcp.form.command')
  } else {
    if (!isValidMcpHttpUrl(draft.url.trim())) return t('mcp.form.urlInvalid')
  }
  const timeoutTrim = draft.toolCallTimeoutMs.trim()
  if (timeoutTrim) {
    const num = Number(timeoutTrim)
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1000 || num > 600000) {
      return t('mcp.form.timeoutInvalid')
    }
  }
  return null
}

export function buildPayloadFromDraft(
  draft: McpServerFormDraft,
  isEdit: boolean,
  destinationChanged: boolean,
) {
  const scopes = draft.scopesText
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const authType: McpAuthType = draft.transport === 'stdio' ? 'none' : draft.authType
  const authConfig =
    authType === 'api_key'
      ? {
          ...(draft.apiKeyHeader.trim() ? { apiKeyHeader: draft.apiKeyHeader.trim() } : {}),
          ...(draft.apiKeyPrefix.trim() ? { apiKeyPrefix: draft.apiKeyPrefix.trim() } : {}),
        }
      : authType === 'oauth2'
        ? {
            oauthMode: draft.oauthMode,
            ...(draft.clientId.trim() ? { clientId: draft.clientId.trim() } : {}),
            ...(scopes.length > 0 ? { scopes } : {}),
            ...(draft.authorizationServer.trim() ? { authorizationServer: draft.authorizationServer.trim() } : {}),
            ...(draft.resource.trim() ? { resource: draft.resource.trim() } : {}),
          }
        : {}

  const credentials = buildMcpPatchCredentials({
    isEdit,
    destinationChanged,
    transport: draft.transport,
    authType,
    apiKey: { value: draft.apiKeyValue, keep: draft.apiKeyKeep },
    bearerToken: { value: draft.bearerValue, keep: draft.bearerKeep },
    oauthClientSecret: { value: draft.clientSecretValue, keep: draft.clientSecretKeep },
    headers: draft.headers,
    env: draft.env,
  })

  const timeoutTrim = draft.toolCallTimeoutMs.trim()
  const timeoutRaw = Number(timeoutTrim)
  const toolCallTimeoutMs: number | null | undefined =
    timeoutTrim && Number.isFinite(timeoutRaw) && timeoutRaw >= 1000 && timeoutRaw <= 600000
      ? Math.round(timeoutRaw)
      : isEdit && !timeoutTrim
        ? null
        : undefined

  return {
    slug: draft.slug.trim(),
    name: draft.name.trim(),
    enabled: draft.enabled,
    transport: draft.transport,
    ...(draft.transport === 'stdio'
      ? {
          command: draft.command.trim(),
          args: parseArgsText(draft.argsText),
          ...(draft.cwd.trim() ? { cwd: draft.cwd.trim() } : isEdit ? { cwd: null } : {}),
        }
      : {
          url: draft.url.trim(),
          args: [],
        }),
    authType,
    authConfig,
    ...(credentials ? { credentials } : {}),
    ...(toolCallTimeoutMs !== undefined ? { toolCallTimeoutMs } : {}),
  }
}

export function McpServerForm({
  draft,
  initialDestination,
  takenSlugs,
  isEdit,
  disabled,
  idPrefix,
  onChange,
}: {
  draft: McpServerFormDraft
  initialDestination?: { transport: McpTransport; url?: string | null; command?: string | null }
  takenSlugs?: ReadonlySet<string>
  isEdit: boolean
  disabled?: boolean
  idPrefix: string
  onChange: (next: McpServerFormDraft) => void
}) {
  const t = useT()
  const [oauthAdvOpen, setOauthAdvOpen] = useState(
    Boolean(draft.clientId || draft.clientSecretKeep || draft.scopesText || draft.authorizationServer || draft.resource),
  )

  const destinationChanged =
    isEdit && initialDestination
      ? hasMcpDestinationChanged(initialDestination, {
          transport: draft.transport,
          url: draft.url,
          command: draft.command,
        })
      : false

  const lostKeptCount = destinationChanged
    ? countLostKeptSecretsOnDestinationChange({
        transport: draft.transport,
        authType: draft.authType,
        apiKeyKeep: draft.apiKeyKeep,
        apiKeyValue: draft.apiKeyValue,
        bearerKeep: draft.bearerKeep,
        bearerValue: draft.bearerValue,
        oauthSecretKeep: draft.clientSecretKeep,
        oauthSecretValue: draft.clientSecretValue,
        headers: draft.headers,
        env: draft.env,
      })
    : 0

  const setField = <K extends keyof McpServerFormDraft>(key: K, value: McpServerFormDraft[K]) => {
    onChange({ ...draft, [key]: value })
  }

  const onNameChange = (value: string) => {
    const next: McpServerFormDraft = { ...draft, name: value }
    if (!draft.slugTouched && !isEdit) {
      next.slug = value.trim() ? slugifyMcpName(value, takenSlugs) : ''
    }
    onChange(next)
  }

  const slugCheck = draft.slug.trim() ? validateMcpSlug(draft.slug.trim()) : null

  return (
    <div className="mcp-form-grid">
      <div className="mcp-field">
        <label className="field-label" htmlFor={`${idPrefix}-name`}>{t('mcp.form.name')}</label>
        <input
          id={`${idPrefix}-name`}
          className="input"
          value={draft.name}
          disabled={disabled}
          placeholder={t('mcp.form.namePh')}
          onChange={(e) => onNameChange(e.target.value)}
        />
      </div>

      <div className="mcp-field">
        <label className="field-label" htmlFor={`${idPrefix}-slug`}>{t('mcp.form.slug')}</label>
        <input
          id={`${idPrefix}-slug`}
          className="input"
          value={draft.slug}
          disabled={disabled}
          placeholder={t('mcp.form.slugPh')}
          onChange={(e) => onChange({ ...draft, slug: e.target.value, slugTouched: true })}
        />
        {slugCheck && !slugCheck.ok ? (
          <span className="settings-err">{slugCheck.reason === 'reserved' ? t('mcp.form.slugReserved') : t('mcp.form.slugInvalid')}</span>
        ) : (
          <span className="field-hint">{t('mcp.form.slugHint')}</span>
        )}
      </div>

      <div className="mcp-field">
        <label className="field-label" htmlFor={`${idPrefix}-transport`}>{t('mcp.form.transport')}</label>
        <SelectField
          id={`${idPrefix}-transport`}
          value={draft.transport}
          disabled={disabled}
          ariaLabel={t('mcp.form.transport')}
          sheetTitle={t('mcp.form.transport')}
          options={[
            { value: 'streamable-http', label: t('mcp.transport.streamable-http') },
            { value: 'sse', label: t('mcp.transport.sse') },
            { value: 'stdio', label: t('mcp.transport.stdio') },
          ]}
          onChange={(v) => {
            const transport = v as McpTransport
            onChange({
              ...draft,
              transport,
              ...(transport === 'stdio' ? { authType: 'none' } : {}),
            })
          }}
        />
      </div>

      {draft.transport !== 'stdio' ? (
        <div className="mcp-field">
          <label className="field-label" htmlFor={`${idPrefix}-auth`}>{t('mcp.form.authType')}</label>
          <SelectField
            id={`${idPrefix}-auth`}
            value={draft.authType}
            disabled={disabled}
            ariaLabel={t('mcp.form.authType')}
            sheetTitle={t('mcp.form.authType')}
            options={[
              { value: 'none', label: t('mcp.auth.none') },
              { value: 'oauth2', label: t('mcp.auth.oauth2') },
              { value: 'bearer', label: t('mcp.auth.bearer') },
              { value: 'api_key', label: t('mcp.auth.api_key') },
              { value: 'headers', label: t('mcp.auth.headers') },
            ]}
            onChange={(v) => setField('authType', v as McpAuthType)}
          />
        </div>
      ) : (
        <div className="mcp-field">
          <span className="field-label">{t('mcp.form.authType')}</span>
          <span className="field-hint">{t('mcp.form.stdioNoAuth')}</span>
        </div>
      )}

      {draft.transport !== 'stdio' ? (
        <div className="mcp-field is-wide">
          <label className="field-label" htmlFor={`${idPrefix}-url`}>{t('mcp.form.url')}</label>
          <input
            id={`${idPrefix}-url`}
            className="input"
            type="url"
            value={draft.url}
            disabled={disabled}
            placeholder={t('mcp.form.urlPh')}
            onChange={(e) => setField('url', e.target.value)}
          />
          {draft.url.trim() && !isValidMcpHttpUrl(draft.url.trim()) && (
            <span className="settings-err">{t('mcp.form.urlInvalid')}</span>
          )}
        </div>
      ) : (
        <>
          <div className="mcp-field">
            <label className="field-label" htmlFor={`${idPrefix}-cmd`}>{t('mcp.form.command')}</label>
            <input
              id={`${idPrefix}-cmd`}
              className="input"
              value={draft.command}
              disabled={disabled}
              placeholder={t('mcp.form.commandPh')}
              onChange={(e) => setField('command', e.target.value)}
            />
          </div>
          <div className="mcp-field">
            <label className="field-label" htmlFor={`${idPrefix}-cwd`}>{t('mcp.form.cwd')}</label>
            <input
              id={`${idPrefix}-cwd`}
              className="input"
              value={draft.cwd}
              disabled={disabled}
              placeholder={t('mcp.form.cwdPh')}
              onChange={(e) => setField('cwd', e.target.value)}
            />
          </div>
          <div className="mcp-field is-wide">
            <label className="field-label" htmlFor={`${idPrefix}-args`}>{t('mcp.form.args')}</label>
            <AutoGrowTextarea
              id={`${idPrefix}-args`}
              className="textarea"
              minRows={2}
              value={draft.argsText}
              disabled={disabled}
              placeholder={t('mcp.form.argsPh')}
              onChange={(e) => setField('argsText', e.target.value)}
            />
          </div>
          <McpSecretRows
            label={t('mcp.form.env')}
            rows={draft.env}
            keyPlaceholder="ENV_NAME"
            disabled={disabled}
            onChange={(env) => setField('env', env)}
          />
        </>
      )}

      {destinationChanged && lostKeptCount > 0 && (
        <div className="mcp-warn-box is-wide" role="status">
          <span>{t('mcp.form.destWarn', { n: lostKeptCount })}</span>
        </div>
      )}

      {draft.transport !== 'stdio' && draft.authType === 'api_key' && (
        <>
          <div className="mcp-field">
            <label className="field-label" htmlFor={`${idPrefix}-ak-header`}>{t('mcp.form.apiKeyHeader')}</label>
            <input
              id={`${idPrefix}-ak-header`}
              className="input"
              value={draft.apiKeyHeader}
              disabled={disabled}
              placeholder="X-API-Key"
              onChange={(e) => setField('apiKeyHeader', e.target.value)}
            />
          </div>
          <div className="mcp-field">
            <label className="field-label" htmlFor={`${idPrefix}-ak-prefix`}>{t('mcp.form.apiKeyPrefix')}</label>
            <input
              id={`${idPrefix}-ak-prefix`}
              className="input"
              value={draft.apiKeyPrefix}
              disabled={disabled}
              placeholder="ApiKey "
              onChange={(e) => setField('apiKeyPrefix', e.target.value)}
            />
          </div>
          <div className="mcp-field is-wide">
            <div className="row between gap-2">
              <label className="field-label" htmlFor={`${idPrefix}-ak-val`}>{t('mcp.form.apiKeyValue')}</label>
              {isEdit && draft.apiKeyKeep && !destinationChanged && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  onClick={() =>
                    onChange({
                      ...draft,
                      apiKeyReplacing: !draft.apiKeyReplacing,
                      apiKeyValue: '',
                    })
                  }
                >
                  {draft.apiKeyReplacing ? t('mcp.form.secretCancelReplace') : t('mcp.form.secretReplace')}
                </Button>
              )}
            </div>
            <div className="mcp-secret-input-wrap">
              <input
                id={`${idPrefix}-ak-val`}
                className="input"
                type="password"
                autoComplete="off"
                value={draft.apiKeyValue}
                disabled={disabled}
                placeholder={
                  isEdit && draft.apiKeyKeep && !destinationChanged && !draft.apiKeyReplacing
                    ? t('mcp.form.secretSavedPh')
                    : t('mcp.form.secretNewPh')
                }
                onChange={(e) => setField('apiKeyValue', e.target.value)}
              />
              {isEdit && draft.apiKeyKeep && !destinationChanged && !draft.apiKeyReplacing && !draft.apiKeyValue && (
                <Lock size={14} className="mcp-secret-lock" aria-hidden />
              )}
            </div>
            {isEdit && draft.apiKeyKeep && !destinationChanged && (
              <span className="field-hint">{t('mcp.form.secretSingleHint')}</span>
            )}
          </div>
        </>
      )}

      {draft.transport !== 'stdio' && draft.authType === 'bearer' && (
        <div className="mcp-field is-wide">
          <div className="row between gap-2">
            <label className="field-label" htmlFor={`${idPrefix}-bearer`}>{t('mcp.form.bearerToken')}</label>
            {isEdit && draft.bearerKeep && !destinationChanged && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                onClick={() =>
                  onChange({
                    ...draft,
                    bearerReplacing: !draft.bearerReplacing,
                    bearerValue: '',
                  })
                }
              >
                {draft.bearerReplacing ? t('mcp.form.secretCancelReplace') : t('mcp.form.secretReplace')}
              </Button>
            )}
          </div>
          <div className="mcp-secret-input-wrap">
            <input
              id={`${idPrefix}-bearer`}
              className="input"
              type="password"
              autoComplete="off"
              value={draft.bearerValue}
              disabled={disabled}
              placeholder={
                isEdit && draft.bearerKeep && !destinationChanged && !draft.bearerReplacing
                  ? t('mcp.form.secretSavedPh')
                  : t('mcp.form.secretNewPh')
              }
              onChange={(e) => setField('bearerValue', e.target.value)}
            />
            {isEdit && draft.bearerKeep && !destinationChanged && !draft.bearerReplacing && !draft.bearerValue && (
              <Lock size={14} className="mcp-secret-lock" aria-hidden />
            )}
          </div>
          {isEdit && draft.bearerKeep && !destinationChanged && (
            <span className="field-hint">{t('mcp.form.secretSingleHint')}</span>
          )}
        </div>
      )}

      {draft.transport !== 'stdio' && draft.authType === 'headers' && (
        <McpSecretRows
          label={t('mcp.form.headers')}
          rows={draft.headers}
          keyPlaceholder="X-Custom-Header"
          disabled={disabled}
          onChange={(headers) => setField('headers', headers)}
        />
      )}

      {draft.transport !== 'stdio' && draft.authType === 'oauth2' && (
        <>
          <div className="mcp-field is-wide">
            <label className="field-label" htmlFor={`${idPrefix}-oauth-mode`}>{t('mcp.form.oauthMode')}</label>
            <SelectField
              id={`${idPrefix}-oauth-mode`}
              value={draft.oauthMode}
              disabled={disabled}
              ariaLabel={t('mcp.form.oauthMode')}
              sheetTitle={t('mcp.form.oauthMode')}
              options={[
                { value: 'auto', label: t('mcp.form.oauthMode.auto') },
                { value: 'dcr', label: t('mcp.form.oauthMode.dcr') },
                { value: 'cimd', label: t('mcp.form.oauthMode.cimd') },
                { value: 'preconfigured', label: t('mcp.form.oauthMode.preconfigured') },
              ]}
              onChange={(v) => setField('oauthMode', v as McpOAuthMode)}
            />
          </div>
          <div className="settings-collapse is-wide">
            <button
              type="button"
              className="settings-collapse-head"
              aria-expanded={oauthAdvOpen}
              onClick={() => setOauthAdvOpen((v) => !v)}
            >
              <span className="grow">{t('mcp.form.oauthAdvanced')}</span>
              <ChevronDown size={16} aria-hidden className={cx('settings-chev', oauthAdvOpen && 'is-open')} />
            </button>
            {oauthAdvOpen && (
              <div className="settings-collapse-body mcp-form-grid">
                <div className="mcp-field">
                  <label className="field-label" htmlFor={`${idPrefix}-cid`}>{t('mcp.form.clientId')}</label>
                  <input
                    id={`${idPrefix}-cid`}
                    className="input"
                    value={draft.clientId}
                    disabled={disabled}
                    onChange={(e) => setField('clientId', e.target.value)}
                  />
                </div>
                <div className="mcp-field">
                  <label className="field-label" htmlFor={`${idPrefix}-csec`}>{t('mcp.form.clientSecret')}</label>
                  <div className="mcp-secret-input-wrap">
                    <input
                      id={`${idPrefix}-csec`}
                      className="input"
                      type="password"
                      autoComplete="off"
                      value={draft.clientSecretValue}
                      disabled={disabled}
                      placeholder={isEdit && draft.clientSecretKeep && !destinationChanged ? t('mcp.form.secretSavedPh') : t('mcp.form.secretNewPh')}
                      onChange={(e) => setField('clientSecretValue', e.target.value)}
                    />
                    {isEdit && draft.clientSecretKeep && !destinationChanged && !draft.clientSecretValue && (
                      <Lock size={14} className="mcp-secret-lock" aria-hidden />
                    )}
                  </div>
                </div>
                <div className="mcp-field is-wide">
                  <label className="field-label" htmlFor={`${idPrefix}-scopes`}>{t('mcp.form.scopes')}</label>
                  <input
                    id={`${idPrefix}-scopes`}
                    className="input"
                    value={draft.scopesText}
                    disabled={disabled}
                    placeholder="read write"
                    onChange={(e) => setField('scopesText', e.target.value)}
                  />
                </div>
                <div className="mcp-field">
                  <label className="field-label" htmlFor={`${idPrefix}-authsrv`}>{t('mcp.form.authServer')}</label>
                  <input
                    id={`${idPrefix}-authsrv`}
                    className="input"
                    type="url"
                    value={draft.authorizationServer}
                    disabled={disabled}
                    onChange={(e) => setField('authorizationServer', e.target.value)}
                  />
                </div>
                <div className="mcp-field">
                  <label className="field-label" htmlFor={`${idPrefix}-res`}>{t('mcp.form.resource')}</label>
                  <input
                    id={`${idPrefix}-res`}
                    className="input"
                    type="url"
                    value={draft.resource}
                    disabled={disabled}
                    onChange={(e) => setField('resource', e.target.value)}
                  />
                </div>
              </div>
            )}
          </div>
        </>
      )}

      <div className="mcp-field">
        <label className="field-label" htmlFor={`${idPrefix}-timeout`}>{t('mcp.form.timeout')}</label>
        <input
          id={`${idPrefix}-timeout`}
          className="input"
          type="number"
          min={1000}
          max={600000}
          step={1000}
          value={draft.toolCallTimeoutMs}
          disabled={disabled}
          placeholder="30000"
          onChange={(e) => setField('toolCallTimeoutMs', e.target.value)}
        />
        {draft.toolCallTimeoutMs.trim() &&
          (() => {
            const n = Number(draft.toolCallTimeoutMs.trim())
            return !Number.isFinite(n) || !Number.isInteger(n) || n < 1000 || n > 600000
          })() && <span className="settings-err">{t('mcp.form.timeoutInvalid')}</span>}
      </div>
    </div>
  )
}
