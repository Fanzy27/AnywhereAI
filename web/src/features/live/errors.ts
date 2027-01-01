import type { TFn } from '../../lib/i18n'

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024)
    if (mb % 1 === 0) return `${mb} MB`
    const roundedUp = Math.ceil(mb * 100) / 100
    return `${roundedUp} MB`
  }
  if (bytes >= 1024) {
    const kb = bytes / 1024
    if (kb % 1 === 0) return `${kb} KB`
    const roundedUp = Math.ceil(kb * 100) / 100
    return `${roundedUp} KB`
  }
  return `${Math.round(bytes)} B`
}

/** True when an error indicates the connected hub does not expose the requested route (older server version). */
export function isUnsupportedRouteError(err: { code?: string; message?: string; details?: unknown } | null | undefined): boolean {
  if (!err || err.code !== 'E_NOT_FOUND') return false
  const d = err.details && typeof err.details === 'object' ? (err.details as Record<string, unknown>) : undefined
  if (d?.reason === 'no_such_route') return true
  const msg = typeof err.message === 'string' ? err.message.trim() : ''
  return /^no such route$/i.test(msg)
}

function firstValidationDetail(d: Record<string, unknown> | undefined, rawMsg: string, code: string): string | undefined {
  if (Array.isArray(d?.issues) && d.issues.length > 0) {
    const first = d.issues[0] as Record<string, unknown> | undefined
    const pathParts = Array.isArray(first?.path) ? first.path.map(String).filter(Boolean) : []
    const issueMsg = typeof first?.message === 'string' ? first.message.trim() : ''
    if (pathParts.length > 0 && issueMsg) return `${pathParts.join('.')}: ${issueMsg}`
    if (issueMsg) return issueMsg
    if (pathParts.length > 0) return pathParts.join('.')
  }
  if (rawMsg && rawMsg !== code && !/^invalid request$/i.test(rawMsg)) {
    return rawMsg
  }
  return undefined
}

export type SessionConfigField = 'permissionMode' | 'model' | 'effort' | 'modeId' | 'planMode' | 'cwd'

const SESSION_CONFIG_FIELDS = new Set<SessionConfigField>(['permissionMode', 'model', 'effort', 'modeId', 'planMode', 'cwd'])

export function isSessionConfigField(v: unknown): v is SessionConfigField {
  return typeof v === 'string' && SESSION_CONFIG_FIELDS.has(v as SessionConfigField)
}

export function sessionConfigFieldLabel(t: TFn, field: SessionConfigField): string {
  return t(`live.err.turnActive.field.${field}`)
}

/** User-facing text for a hub error code: structured reason/message when available, else `live.err.<code>`, else generic. */
export function errText(t: TFn, code: string, details?: unknown, message?: string): string {
  const d = details && typeof details === 'object' ? (details as Record<string, unknown>) : undefined
  const reason = typeof d?.reason === 'string' ? d.reason : undefined
  const rawMsg = typeof message === 'string'
    ? message.trim()
    : (typeof d?.message === 'string' ? d.message.trim() : '')
  const isProject = d?.projectId !== undefined || d?.rootPath !== undefined || d?.deviceId !== undefined || d?.scope === 'project'
  const mime = typeof d?.mime === 'string' && d.mime
    ? d.mime
    : (typeof d?.mediaType === 'string' && d.mediaType ? d.mediaType : undefined)
  const fileName = typeof d?.fileName === 'string' && d.fileName.trim() ? d.fileName.trim() : undefined
  const detectedMime = typeof d?.detectedMediaType === 'string' && d.detectedMediaType.trim() ? d.detectedMediaType.trim() : undefined

  if (code === 'E_NOT_FOUND') {
    if (reason === 'no_such_route' || /^no such route$/i.test(rawMsg)) {
      return t('live.err.notFound.unsupportedRoute')
    }
    if (reason === 'attachment_not_found' || typeof d?.attachmentId === 'string' || /^attachment not found$/i.test(rawMsg)) {
      return t('live.err.notFound.attachment')
    }
    if (
      reason === 'file_not_found'
      || (typeof d?.path === 'string' && d?.deviceId === undefined && d?.projectId === undefined)
      || /^(?:remote )?(?:file|directory) does not exist$/i.test(rawMsg)
    ) {
      return t('live.err.file.notFound')
    }
    if (reason === 'device_not_found' || typeof d?.deviceId === 'string' || /^device not found$/i.test(rawMsg)) {
      return t('live.err.notFound.device')
    }
    if (reason === 'project_not_found' || typeof d?.projectId === 'string' || /^project not found$/i.test(rawMsg)) {
      return t('live.err.notFound.project')
    }
    if (reason === 'bot_not_found' || typeof d?.agentId === 'string' || /^unknown bot$/i.test(rawMsg)) {
      return t('live.err.notFound.bot')
    }
    if (rawMsg && rawMsg !== code && !/^(not found|http 404)$/i.test(rawMsg)) {
      return t('live.err.notFound.withDetail', { detail: rawMsg })
    }
  }
  if (code === 'E_NO_AGENT') {
    if (reason === 'no_bot_host' || /no online device can create bots/i.test(rawMsg)) {
      return t('live.err.project.noBotHost')
    }
    if (reason === 'agent_not_on_device' || (typeof d?.agentId === 'string' && (isProject || typeof d?.deviceId === 'string'))) {
      return t('live.err.project.agentNotOnDevice', { agent: String(d?.agentId ?? '') })
    }
  }
  if (code === 'E_MODEL_UNSUPPORTED' || (code === 'E_VALIDATION' && reason === 'E_MODEL_UNSUPPORTED')) {
    const model = typeof d?.model === 'string' && d.model.trim() ? d.model.trim() : undefined
    return model
      ? t('live.err.modelUnsupported.withModel', { model })
      : t('live.err.E_MODEL_UNSUPPORTED')
  }
  if (code === 'E_EFFORT_UNSUPPORTED' || (code === 'E_VALIDATION' && reason === 'E_EFFORT_UNSUPPORTED')) {
    const effort = typeof d?.effort === 'string' && d.effort.trim() ? d.effort.trim() : undefined
    return effort
      ? t('live.err.effortUnsupported.withEffort', { effort })
      : t('live.err.E_EFFORT_UNSUPPORTED')
  }
  if (code === 'E_CLI_VERSION_UNSUPPORTED') {
    const installedVersion = typeof d?.installedVersion === 'string' && d.installedVersion.trim() ? d.installedVersion.trim() : undefined
    const minimumVersion = typeof d?.minimumVersion === 'string' && d.minimumVersion.trim() ? d.minimumVersion.trim() : undefined
    const upgradeHint = typeof d?.upgradeHint === 'string' && d.upgradeHint.trim() ? d.upgradeHint.trim() : undefined
    const model = typeof d?.model === 'string' && d.model.trim() ? d.model.trim() : undefined
    let base: string
    if (model && installedVersion) {
      base = t('live.err.cliVersion.forModelWithInstalled', { model, installed: installedVersion })
    } else if (model) {
      base = t('live.err.cliVersion.forModel', { model })
    } else if (installedVersion && minimumVersion) {
      base = t('live.err.cliVersion.withVersions', { installed: installedVersion, minimum: minimumVersion })
    } else if (minimumVersion) {
      base = t('live.err.cliVersion.withMin', { minimum: minimumVersion })
    } else if (installedVersion) {
      base = t('live.err.cliVersion.withInstalled', { installed: installedVersion })
    } else if (rawMsg && rawMsg !== code) {
      base = rawMsg
    } else {
      base = t('live.err.E_CLI_VERSION_UNSUPPORTED')
    }
    return upgradeHint && !base.includes(upgradeHint)
      ? `${base}${t('live.err.cliVersion.upgradeSuffix', { hint: upgradeHint })}`
      : base
  }
  if (code === 'E_CLI_FLAG_UNSUPPORTED') {
    const flag = typeof d?.flag === 'string' && d.flag.trim() ? d.flag.trim() : undefined
    const upgradeHint = typeof d?.upgradeHint === 'string' && d.upgradeHint.trim() ? d.upgradeHint.trim() : undefined
    const base = flag
      ? t('live.err.cliFlag.withFlag', { flag })
      : (rawMsg && rawMsg !== code ? rawMsg : t('live.err.E_CLI_FLAG_UNSUPPORTED'))
    return upgradeHint && !base.includes(upgradeHint)
      ? `${base}${t('live.err.cliVersion.upgradeSuffix', { hint: upgradeHint })}`
      : base
  }
  if (code === 'E_CLI_PROTOCOL_INCOMPATIBLE') {
    const protocolVersion =
      typeof d?.protocolVersion === 'string' && d.protocolVersion.trim()
        ? d.protocolVersion.trim()
        : (typeof d?.protocolVersion === 'number' && Number.isFinite(d.protocolVersion) ? String(d.protocolVersion) : undefined)
    const minimumVersion = typeof d?.minimumVersion === 'string' && d.minimumVersion.trim() ? d.minimumVersion.trim() : undefined
    const upgradeHint = typeof d?.upgradeHint === 'string' && d.upgradeHint.trim() ? d.upgradeHint.trim() : undefined
    let base: string
    if (protocolVersion && minimumVersion) {
      base = t('live.err.cliProtocol.withVersions', { protocol: protocolVersion, minimum: minimumVersion })
    } else if (protocolVersion) {
      base = t('live.err.cliProtocol.withProtocol', { protocol: protocolVersion })
    } else if (minimumVersion) {
      base = t('live.err.cliProtocol.withMin', { minimum: minimumVersion })
    } else if (rawMsg && rawMsg !== code) {
      base = rawMsg
    } else {
      base = t('live.err.E_CLI_PROTOCOL_INCOMPATIBLE')
    }
    return upgradeHint && !base.includes(upgradeHint)
      ? `${base}${t('live.err.cliVersion.upgradeSuffix', { hint: upgradeHint })}`
      : base
  }
  if (code === 'E_UNSUPPORTED_MEDIA') {
    if (reason === 'mime_mismatch') {
      return t('live.err.attachment.mimeMismatch', {
        name: fileName || t('live.err.attachment.unnamed'),
        declared: mime ?? 'unknown',
        detected: detectedMime ?? 'unknown',
      })
    }
    if (reason === 'corrupt_image') {
      return t('live.err.attachment.corruptImage', {
        name: fileName || t('live.err.attachment.unnamed'),
        mime: mime ?? 'unknown',
      })
    }
    if (reason === 'transcode_unavailable') {
      return t('live.err.attachment.transcodeFailed', {
        name: fileName || t('live.err.attachment.unnamed'),
        mime: mime ?? 'unknown',
      })
    }
    if (reason === 'blocked_svg' || reason === 'svg_unsafe') {
      return t('live.err.attachment.svgUnsafe', { name: fileName || 'image.svg' })
    }
    if (fileName) {
      return t('live.err.attachment.unsupportedImageWithFile', {
        name: fileName,
        mime: detectedMime ?? mime ?? 'unknown',
      })
    }
    return t('live.err.E_UNSUPPORTED_MEDIA')
  }
  if (code === 'E_VALIDATION') {
    if (reason === 'svg_unsafe') return t('live.err.attachment.svgUnsafe', { name: fileName || 'image.svg' })
    if (reason === 'blocked_mime') {
      return fileName
        ? t('live.err.attachment.blockedMimeWithFile', { name: fileName, mime: mime ?? 'unknown' })
        : t('live.err.attachment.blockedMime', { mime: mime ?? 'unknown' })
    }
    if (reason === 'unsupported_mime' || reason === 'mime_too_long') {
      return fileName
        ? t('live.err.attachment.unsupportedMimeWithFile', { name: fileName, mime: mime ?? 'unknown' })
        : t('live.err.attachment.unsupportedMime', { mime: mime ?? 'unknown' })
    }
    if (reason === 'empty_body') return t('live.err.attachment.emptyBody')
    const dirPath = typeof d?.path === 'string' && d.path.trim() ? d.path.trim() : undefined
    if (
      reason === 'working_dir_not_found'
      || /^(?:remote )?(?:working )?directory does not exist(?:\s+or is not readable)?$/i.test(rawMsg)
    ) {
      return dirPath
        ? t('live.err.validation.workingDirNotFoundPath', { path: dirPath })
        : t('live.err.validation.workingDirNotFound')
    }
    if (
      reason === 'working_dir_not_directory'
      || /^(?:working directory is )?not a directory$/i.test(rawMsg)
      || /^a file with that name already exists$/i.test(rawMsg)
    ) {
      return dirPath
        ? t('live.err.validation.workingDirNotDirPath', { path: dirPath })
        : t('live.err.validation.workingDirNotDir')
    }
    if (
      reason === 'invalid_working_dir'
      || /^an absolute (?:working )?directory(?: path)? is required$/i.test(rawMsg)
      || /^a directory path must not contain '\.\.'$/i.test(rawMsg)
    ) {
      return t('live.err.validation.invalidWorkingDir')
    }
    if (reason === 'missing_cwd' || /^a write session needs a cwd$/i.test(rawMsg)) {
      return t('live.err.validation.missingCwd')
    }
    if (reason === 'invalid_project_name' || /^invalid project name$/i.test(rawMsg)) {
      return t('live.err.validation.invalidFolderName')
    }
    if (/^HTTP 4\d\d$/.test(rawMsg)) {
      return t('live.err.validation.http4xx', { status: rawMsg })
    }
    const detail = firstValidationDetail(d, rawMsg, code)
    if (detail) return t('live.err.validation.withDetail', { detail })
  }
  if (code === 'E_FORBIDDEN') {
    if (d?.code === 'not_cancellable') {
      return t('cx.queue.notCancellable')
    }
    if (reason === 'device_revoked' || /^device is revoked$/i.test(rawMsg)) {
      return t('live.err.file.deviceRevoked')
    }
    if (
      reason === 'sensitive_path'
      || reason === 'sensitive_home_path'
      || reason === 'sensitive_system_path'
      || reason === 'runtime_state_path'
      || reason === 'sealed_vault_path'
    ) {
      return t('live.err.file.sensitivePath')
    }
    if (reason === 'permission_denied' || /^(?:remote )?(?:file|directory )?permission denied$/i.test(rawMsg)) {
      return t('live.err.file.permissionDenied')
    }
    if (reason === 'device_scope_forbidden' || reason === 'token_forbidden') {
      return t('live.err.file.scopeForbidden')
    }
    if (reason === 'agent_other_device' || typeof d?.otherDeviceId === 'string') {
      return t('live.err.project.agentOtherDevice')
    }
    if (reason === 'forbidden_doc_path' || (isProject && typeof d?.docPath === 'string')) {
      return t('live.err.project.forbiddenDocPath', { path: String(d?.docPath ?? '') })
    }
  }
  if (code === 'E_CONFLICT') {
    if (reason === 'dsh_bot_binding_unavailable') return t('live.err.project.dshBotBindingUnavailable')
    if (reason === 'duplicate_project_root') return t('live.err.project.duplicateRoot')
    if (reason === 'bot_name_taken' || rawMsg === 'E_BOT_NAME_TAKEN') return t('live.err.project.botNameTaken')
    if (reason === 'template_doc_failed' || (isProject && typeof d?.docPath === 'string')) {
      return t('live.err.project.templateDocFailed', { path: String(d?.docPath ?? '') })
    }
    if (reason === 'project_archived' || /archived project/i.test(rawMsg)) return t('live.err.project.archived')
    if (reason === 'mcp_server_stale') return t('live.err.mcp.stale')
    if (reason === 'destination_changed') return t('live.err.mcp.destinationChanged')
    if (reason === 'saved_value_missing') return t('live.err.mcp.savedValueMissing')
    if (reason === 'reserved_slug') return t('live.err.mcp.reservedSlug')
    if (reason === 'duplicate_slug') {
      return t(isProject ? 'live.err.project.duplicateSlug' : 'live.err.mcp.duplicateSlug')
    }
    if (reason === 'duplicate_mcp_tool') {
      const toolName = typeof d?.publicName === 'string' ? d.publicName : typeof d?.tool === 'string' ? d.tool : ''
      return t('live.err.mcp.duplicateTool', { tool: toolName || 'mcp_tool' })
    }
    if (reason === 'fork_busy') return t('live.err.fork.busy')
    if (reason === 'fork_transcript_empty') return t('live.err.fork.empty')
    if (reason === 'session_archived' || /^(?:the )?session is archived$/i.test(rawMsg)) {
      return t('live.err.E_SESSION_ARCHIVED')
    }
    const rawField = isSessionConfigField(d?.field) ? d.field : undefined
    const isTurnActive = reason === 'turn_active'
      || /finish the active turn/i.test(rawMsg)
      || (reason === undefined && rawField !== undefined)
    if (isTurnActive) {
      const inferredField = rawField ?? (/changing permissions/i.test(rawMsg) ? 'permissionMode' : undefined)
      if (inferredField) {
        return t('live.err.turnActive.field', { field: sessionConfigFieldLabel(t, inferredField) })
      }
      return t('live.err.turnActive.generic')
    }
  }
  if (code === 'E_CAPABILITY_UNSUPPORTED') {
    const parity = d?.capabilityParity && typeof d.capabilityParity === 'object'
      ? (d.capabilityParity as { rejectedReasons?: unknown })
      : undefined
    const reasons = Array.isArray(parity?.rejectedReasons)
      ? parity!.rejectedReasons.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : []
    const hasPrefix = (p: string) => reasons.some((r) => r.startsWith(p))
    if (hasPrefix('cli_version_too_old')) {
      const matched = reasons.find((r) => r.startsWith('cli_version_too_old')) ?? ''
      const detail = matched.replace(/^cli_version_too_old\s*[:：]?\s*/i, '').trim()
      return detail
        ? t('live.err.cap.cliVersionTooOldWithDetail', { detail })
        : t('live.err.cap.cliVersionTooOld')
    }
    if (hasPrefix('ssh_relay_unsupported')) return t('live.err.cap.sshRelay')
    if (hasPrefix('dsh_awaiting_model')) return t('live.err.cap.dshAwaitingModel')
    if (hasPrefix('executor_not_authenticated')) return t('live.err.cap.notAuthenticated')
    if (hasPrefix('external_role_locked')) return t('live.err.E_EXTERNAL_ROLE_LOCKED')
    if (hasPrefix('executor_not_enabled')) {
      const matched = reasons.find((r) => r.startsWith('executor_not_enabled')) ?? ''
      const engineMatch = /「([^」]+)」|\(got "([^"]+)"\)|Cursor Agent/i.exec(matched)
      const engine = engineMatch?.[1] || engineMatch?.[2] || (/Cursor Agent/i.test(matched) ? 'Cursor Agent' : '')
      return engine
        ? t('live.err.cap.notEnabledWithEngine', { engine })
        : t('live.err.cap.notEnabled')
    }
    if (hasPrefix('isolation_required')) return t('live.err.cap.isolationRequired')
    if (hasPrefix('wake_delivery')) return t('live.err.cap.wakeDelivery')
    if (
      hasPrefix('session_inspect')
      || hasPrefix('tool_surface_enforcement')
      || hasPrefix('memory_read_write')
      || hasPrefix('task_dispatch')
      || hasPrefix('inbox_cards')
    ) {
      return t('live.err.cap.missingMcp')
    }
  }
  if (code === 'E_NO_ENGINE_REF') {
    if (reason === 'fork_no_engine_ref' || reason === 'fork_not_persisted') {
      return t('live.err.fork.notPersisted')
    }
  }
  if (code === 'E_FORK_UNSUPPORTED') {
    if (reason === 'historical_fork_unsupported') return t('live.err.fork.historicalUnsupported')
    if (reason === 'fork_point_unresolved') return t('live.err.fork.pointUnresolved')
  }
  if (code === 'E_PAYLOAD_TOO_LARGE' || reason === 'exceeds_max_bytes') {
    const maxBytes = typeof d?.maxBytes === 'number' && Number.isFinite(d.maxBytes) ? d.maxBytes : undefined
    const sizeBytes = typeof d?.sizeBytes === 'number' && Number.isFinite(d.sizeBytes) ? d.sizeBytes : undefined
    if (maxBytes !== undefined && sizeBytes !== undefined) {
      let sizeStr = formatBytes(sizeBytes)
      let maxStr = formatBytes(maxBytes)
      if (sizeBytes > maxBytes && sizeStr === maxStr) {
        sizeStr = `${sizeBytes} B`
        maxStr = `${maxBytes} B`
      }
      return t('live.err.attachment.tooLargeWithSize', { size: sizeStr, max: maxStr })
    }
    if (maxBytes !== undefined) {
      return t('live.err.attachment.tooLarge', { max: formatBytes(maxBytes) })
    }
  }
  const k = `live.err.${code}`
  const s = t(k)
  return s === k ? t('live.err.generic', { code }) : s
}

const SENSITIVE_PATH_REASONS = new Set([
  'sensitive_path',
  'sensitive_home_path',
  'sensitive_system_path',
  'runtime_state_path',
  'sealed_vault_path',
])

/**
 * Single-cause, user-facing error message for device/session file previews & directory reads.
 * Explicitly separates device offline, device unpaired/removed, permission/path denial, and file not found
 * so unrelated causes are never merged into one sentence.
 */
export function fileReadErrorText(t: TFn, code: string, details?: unknown, message?: string): string {
  const d = details && typeof details === 'object' ? (details as Record<string, unknown>) : undefined
  const reason = typeof d?.reason === 'string' ? d.reason : undefined
  const rawMsg = typeof message === 'string' ? message.trim() : ''

  if (code === 'E_FILE_UNREADABLE') {
    return t('insp.files.unreadable')
  }
  if (code === 'E_DEVICE_OFFLINE') {
    return t('live.err.file.deviceOffline')
  }
  if (code === 'E_NOT_FOUND') {
    if (reason === 'device_not_found' || typeof d?.deviceId === 'string' || /^device not found$/i.test(rawMsg) || /^session has no paired device$/i.test(rawMsg)) {
      return t('live.err.file.deviceNotPaired')
    }
    if (reason === 'attachment_not_found' || typeof d?.attachmentId === 'string') {
      return t('live.err.notFound.attachment')
    }
    if (reason === 'file_not_found' || typeof d?.path === 'string' || /^(?:remote )?(?:file|directory) does not exist$/i.test(rawMsg)) {
      return t('live.err.file.notFound')
    }
    return t('live.err.file.notFound')
  }
  if (code === 'E_FORBIDDEN') {
    if (reason === 'device_revoked' || /^device is revoked$/i.test(rawMsg)) {
      return t('live.err.file.deviceRevoked')
    }
    if (reason && SENSITIVE_PATH_REASONS.has(reason)) {
      return t('live.err.file.sensitivePath')
    }
    if (reason === 'permission_denied' || /^(?:remote )?(?:file|directory )?permission denied$/i.test(rawMsg)) {
      return t('live.err.file.permissionDenied')
    }
    return t('live.err.file.scopeForbidden')
  }
  return errText(t, code, details, message)
}

/**
 * User-facing error text for `POST /api/v1/sessions/:id/terminal-handoff` (e.g. "Fork in Antigravity CLI").
 * Translates legacy Hub 404 (`no such route`), outdated DeviceNode (`E_UNSUPPORTED_METHOD`), and CLI/runtime
 * failures into actionable guidance rather than surfacing raw protocol strings.
 */
export function terminalHandoffErrorText(t: TFn, reason: unknown): string {
  const errObj = reason && typeof reason === 'object' ? (reason as Record<string, unknown>) : undefined
  const code = typeof errObj?.code === 'string' ? errObj.code : undefined
  const rawMsg = typeof errObj?.message === 'string'
    ? errObj.message.trim()
    : (reason instanceof Error ? reason.message.trim() : '')
  const details = errObj?.details

  if (code) {
    if (
      isUnsupportedRouteError({ code, message: rawMsg, details })
      || (code === 'E_NOT_FOUND' && details === undefined && /^HTTP 404$/i.test(rawMsg))
    ) {
      return t('insp.terminal.handoffErrHubOutdated')
    }
    if (code === 'E_UNSUPPORTED_METHOD') {
      return t('insp.terminal.handoffErrNodeOutdated')
    }
    if (code === 'E_FORK_UNSUPPORTED') {
      return t('insp.terminal.handoffErrForkUnsupported')
    }
    if (code === 'E_NO_ENGINE_REF') {
      return t('insp.terminal.handoffErrNoConversation')
    }
    if (code === 'E_DEVICE_OFFLINE') {
      return t('insp.terminal.handoffErrOffline')
    }
    if (code === 'E_TIMEOUT') {
      return t('insp.terminal.handoffErrTimeout')
    }
    if (code === 'E_FORBIDDEN') {
      if (/\barchived\b/i.test(rawMsg)) return t('live.err.E_SESSION_ARCHIVED')
      if (/\bisolated\s+bot\b|\bbot\s+sessions?\b/i.test(rawMsg)) return t('insp.terminal.handoffErrBotForbidden')
      return errText(t, code, details, rawMsg)
    }
    if (code === 'E_NOT_FOUND') {
      if (/not found on disk|conversation\s+\S+\s+(?:(?:was\s+)?not found|disappeared)/i.test(rawMsg)) {
        return t('insp.terminal.handoffErrConversationMissing')
      }
      if (/^(?:unknown device|device not found)$/i.test(rawMsg)) {
        return t('live.err.notFound.device')
      }
      return errText(t, code, details, rawMsg)
    }
    if (code === 'E_UNAUTHENTICATED') {
      if (/antigravity|\bagy\b/i.test(rawMsg)) {
        return t('insp.terminal.handoffErrCliAuth')
      }
      return errText(t, code, details, rawMsg)
    }
    if (code === 'E_INTERNAL') {
      if (/concurrently while exporting/i.test(rawMsg)) {
        return t('insp.terminal.handoffErrBusy')
      }
      if (/\btimed?\s*out\b/i.test(rawMsg)) {
        return t('insp.terminal.handoffErrTimeout')
      }
      if (
        /\bspawn\b.*\bENOENT\b/i.test(rawMsg)
        || /\b(?:agy|antigravity(?:-cli)?)(?:\.exe|\.cmd)?:\s*not found\b/i.test(rawMsg)
        || (
          /^(?:[A-Za-z]:)?[^\s:]+:\s*not found(?:\s+on\s+\S.*)?$/i.test(rawMsg)
          && !/^(?:error|session|file|method|conversation|route|device):/i.test(rawMsg)
        )
      ) {
        return t('insp.terminal.handoffErrCliMissing')
      }
    }
    return errText(t, code, details, rawMsg)
  }

  if (errObj?.name === 'ZodError' && Array.isArray(errObj?.issues)) {
    return errText(t, 'E_INTERNAL')
  }
  if (/^no such route$/i.test(rawMsg)) {
    return t('insp.terminal.handoffErrHubOutdated')
  }
  return rawMsg || errText(t, 'E_INTERNAL')
}
