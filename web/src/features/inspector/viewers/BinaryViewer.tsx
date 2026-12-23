/**
 * Clean Orca fallback card for non-previewable binary files (installers, archives, office docs, weights) with
 * streaming download, progress feedback, explicit error reporting, and macOS Finder reveal/open actions.
 */
import { CheckCircle2, Download, ExternalLink, FolderOpen, Loader2 } from 'lucide-react'
import { useT } from '../../../lib/i18n'
import { resolveRevealOsPlatform, revealLabelKeyForOs } from '../../../lib/fileReveal'
import { FileTypeIcon } from '../fileIcons'
import { baseName } from '../model'
import { formatFileBytes } from './fileKind'
import { MAX_DOWNLOAD_BYTES } from './fileLoader'

export interface BinaryDownloadState {
  busy: boolean
  percent?: number
  received?: number
  total?: number
  error?: string
  savedPath?: string
  savedName?: string
}

export function BinaryViewer({
  filePath,
  mimeType,
  byteSize,
  tooLarge = false,
  downloadState,
  onDownload,
  onReveal,
  onOpenLocal,
  onRevealInOs,
  revealLabel,
  revealHint,
}: {
  filePath: string
  mimeType?: string
  byteSize?: number
  tooLarge?: boolean
  downloadState?: BinaryDownloadState
  onDownload?: () => void
  onReveal?: () => void
  onOpenLocal?: () => void
  onRevealInOs?: () => void
  revealLabel?: string
  revealHint?: string
}) {
  const t = useT()
  const osRevealLabel = revealLabel || t(revealLabelKeyForOs(resolveRevealOsPlatform({})))
  const name = baseName(filePath)
  const sizeText = byteSize !== undefined && byteSize > 0 ? formatFileBytes(byteSize) : ''
  const exceedsDownloadCap = byteSize !== undefined && byteSize > MAX_DOWNLOAD_BYTES
  const busy = downloadState?.busy === true
  const pct = downloadState?.percent

  return (
    <div className="orca-binary-shell" data-preview="binary">
      <div className="orca-binary-card">
        <div className="orca-binary-icon">
          <FileTypeIcon name={name} size={28} />
        </div>
        <div className="orca-binary-name" title={filePath}>{name}</div>
        <div className="orca-binary-meta">
          {sizeText && <span>{sizeText}</span>}
          {sizeText && mimeType && <span>·</span>}
          {mimeType && <span>{mimeType}</span>}
        </div>
        <p className="orca-binary-note">
          {exceedsDownloadCap
            ? t('wb.preview.downloadTooLarge', { size: sizeText || formatFileBytes(byteSize!) })
            : tooLarge
              ? t('wb.preview.tooLarge')
              : t('wb.preview.binaryUnsupported')}
        </p>
        {busy && (
          <div className="orca-binary-progress" role="status">
            <div className="orca-binary-progress-track">
              <div
                className="orca-binary-progress-bar"
                style={{ width: `${pct !== undefined ? Math.max(4, Math.min(100, pct)) : 35}%` }}
              />
            </div>
            <span className="orca-binary-progress-text">
              {pct !== undefined ? t('wb.preview.downloadingPct', { pct }) : t('wb.preview.downloading')}
            </span>
          </div>
        )}
        {downloadState?.error && (
          <p className="orca-binary-err" role="alert" data-testid="binary-download-error">
            {downloadState.error}
          </p>
        )}
        {downloadState?.savedPath && (
          <div className="orca-binary-saved" role="status" data-testid="binary-download-saved">
            <CheckCircle2 size={14} aria-hidden />
            <span>{t('wb.preview.downloadSaved', { name: downloadState.savedName || name })}</span>
          </div>
        )}
        <div className="orca-binary-actions">
          {onDownload && (
            <button
              type="button"
              className="orca-viewer-btn"
              data-testid="binary-download-btn"
              disabled={busy}
              onClick={onDownload}
            >
              {busy ? <Loader2 size={13} className="cx-spin" aria-hidden /> : <Download size={13} aria-hidden />}
              <span>
                {busy
                  ? (pct !== undefined ? t('wb.preview.downloadingPct', { pct }) : t('wb.preview.downloading'))
                  : t('wb.preview.download')}
              </span>
            </button>
          )}
          {downloadState?.savedPath && onReveal && (
            <button type="button" className="orca-viewer-btn" onClick={onReveal}>
              <FolderOpen size={13} aria-hidden />
              <span>{t(revealLabelKeyForOs(resolveRevealOsPlatform({})))}</span>
            </button>
          )}
          {!downloadState?.savedPath && onRevealInOs && (
            <button type="button" className="orca-viewer-btn" title={revealHint || osRevealLabel} onClick={onRevealInOs}>
              <FolderOpen size={13} aria-hidden />
              <span>{osRevealLabel}</span>
            </button>
          )}
          {downloadState?.savedPath && onOpenLocal && (
            <button type="button" className="orca-viewer-btn" onClick={onOpenLocal}>
              <ExternalLink size={13} aria-hidden />
              <span>{t('wb.preview.openLocal')}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
