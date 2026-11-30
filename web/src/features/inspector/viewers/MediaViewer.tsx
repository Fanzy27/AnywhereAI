/**
 * Orca Audio & Video Media Viewer for the Right Sidebar.
 *
 * Adapted from Orca (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.):
 * `src/renderer/src/components/editor/document-media/MediaViewer.tsx`.
 */
import { useEffect, useMemo, useState } from 'react'
import { Download, Film, Music } from 'lucide-react'
import { useT } from '../../../lib/i18n'
import { baseName } from '../model'
import { formatFileBytes } from './fileKind'

export function MediaViewer({
  filePath,
  blobUrl,
  kind,
  mimeType,
  byteSize,
  onDownload,
}: {
  filePath: string
  blobUrl?: string
  kind: 'audio' | 'video'
  mimeType: string
  byteSize?: number
  onDownload?: () => void
}) {
  const t = useT()
  const [failed, setFailed] = useState(false)
  const filename = useMemo(() => baseName(filePath), [filePath])
  const sizeText = useMemo(() => (byteSize !== undefined && byteSize > 0 ? formatFileBytes(byteSize) : ''), [byteSize])

  useEffect(() => { setFailed(false) }, [blobUrl, filePath])

  return (
    <div className="orca-media-shell" data-preview={kind}>
      <div className="orca-media-stage">
        {failed || !blobUrl ? (
          <div className="orca-viewer-empty">
            {kind === 'audio' ? <Music size={28} strokeWidth={1.5} aria-hidden /> : <Film size={28} strokeWidth={1.5} aria-hidden />}
            <p>{failed ? t('wb.preview.mediaError') : t('insp.files.loading')}</p>
            <span className="orca-viewer-sub">{filename}</span>
          </div>
        ) : kind === 'audio' ? (
          <div className="orca-audio-card">
            <Music size={28} strokeWidth={1.5} aria-hidden />
            <span className="orca-audio-name">{filename}</span>
            <audio src={blobUrl} controls preload="metadata" className="orca-audio-el" aria-label={filename} onError={() => setFailed(true)} />
          </div>
        ) : (
          <video src={blobUrl} controls preload="metadata" className="orca-video-el" aria-label={filename} onError={() => setFailed(true)} />
        )}
      </div>

      <div className="orca-viewer-bar">
        <span className="orca-viewer-stat">{mimeType}</span>
        <div className="orca-viewer-spacer" />
        {sizeText && <span className="orca-viewer-stat">{sizeText}</span>}
        {onDownload && (
          <button type="button" className="orca-icon-btn" onClick={onDownload} title={t('wb.preview.download')} aria-label={t('wb.preview.download')}>
            <Download size={13} aria-hidden />
          </button>
        )}
      </div>
    </div>
  )
}
