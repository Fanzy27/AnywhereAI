/**
 * Clean Orca fallback card for non-previewable binary files (archives, office docs, model weights, etc.) with Download.
 */
import { Download } from 'lucide-react'
import { useT } from '../../../lib/i18n'
import { FileTypeIcon } from '../fileIcons'
import { baseName } from '../model'
import { formatFileBytes } from './fileKind'

export function BinaryViewer({
  filePath,
  mimeType,
  byteSize,
  tooLarge = false,
  onDownload,
}: {
  filePath: string
  mimeType?: string
  byteSize?: number
  tooLarge?: boolean
  onDownload?: () => void
}) {
  const t = useT()
  const name = baseName(filePath)
  const sizeText = byteSize !== undefined && byteSize > 0 ? formatFileBytes(byteSize) : ''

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
          {tooLarge ? t('wb.preview.tooLarge') : t('wb.preview.binaryUnsupported')}
        </p>
        {onDownload && (
          <button type="button" className="orca-viewer-btn" onClick={onDownload}>
            <Download size={13} aria-hidden />
            <span>{t('wb.preview.download')}</span>
          </button>
        )}
      </div>
    </div>
  )
}
