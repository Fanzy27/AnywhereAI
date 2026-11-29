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

/** User-facing text for a hub error code: `live.err.<code>` when we have one, else a generic line carrying the code. */
export function errText(t: TFn, code: string, details?: unknown): string {
  if (details && typeof details === 'object') {
    const d = details as Record<string, unknown>
    const reason = typeof d.reason === 'string' ? d.reason : undefined
    const mime = typeof d.mime === 'string' && d.mime
      ? d.mime
      : (typeof d.mediaType === 'string' && d.mediaType ? d.mediaType : undefined)
    if (code === 'E_VALIDATION') {
      if (reason === 'blocked_mime') return t('live.err.attachment.blockedMime', { mime: mime ?? 'unknown' })
      if (reason === 'unsupported_mime' || reason === 'mime_too_long') return t('live.err.attachment.unsupportedMime', { mime: mime ?? 'unknown' })
      if (reason === 'empty_body') return t('live.err.attachment.emptyBody')
    }
    if (code === 'E_CONFLICT') {
      if (reason === 'duplicate_project_root') return t('live.err.project.duplicateRoot')
      if (reason === 'mcp_server_stale') return t('live.err.mcp.stale')
      if (reason === 'destination_changed') return t('live.err.mcp.destinationChanged')
      if (reason === 'saved_value_missing') return t('live.err.mcp.savedValueMissing')
      if (reason === 'reserved_slug') return t('live.err.mcp.reservedSlug')
      if (reason === 'duplicate_slug') {
        const isProject = d.projectId !== undefined || d.rootPath !== undefined || d.deviceId !== undefined || d.scope === 'project'
        return t(isProject ? 'live.err.project.duplicateSlug' : 'live.err.mcp.duplicateSlug')
      }
      if (reason === 'duplicate_mcp_tool') {
        const toolName = typeof d.publicName === 'string' ? d.publicName : typeof d.tool === 'string' ? d.tool : ''
        return t('live.err.mcp.duplicateTool', { tool: toolName || 'mcp_tool' })
      }
    }
    if (code === 'E_PAYLOAD_TOO_LARGE' || reason === 'exceeds_max_bytes') {
      const maxBytes = typeof d.maxBytes === 'number' && Number.isFinite(d.maxBytes) ? d.maxBytes : undefined
      const sizeBytes = typeof d.sizeBytes === 'number' && Number.isFinite(d.sizeBytes) ? d.sizeBytes : undefined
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
  }
  const k = `live.err.${code}`
  const s = t(k)
  return s === k ? t('live.err.generic', { code }) : s
}
