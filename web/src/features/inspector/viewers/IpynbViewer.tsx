/**
 * Orca Jupyter Notebook (`.ipynb`) Viewer for the Right Sidebar.
 *
 * Adapted from Orca (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.):
 * `src/renderer/src/components/editor/notebook/document/ipynb-parse.ts` & `IpynbViewer.tsx`.
 */
import { useMemo } from 'react'
import Anser from 'anser'
import { CodeBlock, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { useT } from '../../../lib/i18n'

type IpynbOutputItem = { mime: string; value: unknown }
type IpynbOutput =
  | { kind: 'stream'; name: string; text: string }
  | { kind: 'error'; name: string; message: string; traceback: string }
  | { kind: 'display'; executionCount: number | null; items: IpynbOutputItem[] }

interface IpynbCell {
  id: string | null
  kind: 'code' | 'markdown' | 'raw'
  language: string
  source: string
  executionCount: number | null
  outputs: IpynbOutput[]
}

const DISPLAY_MIME_ORDER = [
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
  'text/html',
  'text/markdown',
  'application/json',
  'text/plain',
] as const

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function joinLines(value: unknown): string {
  if (Array.isArray(value)) {
    let out = ''
    for (let i = 0; i < value.length; i++) {
      const s = String(value[i] ?? '')
      out += i < value.length - 1 && !s.endsWith('\n') ? `${s}\n` : s
    }
    return out.replace(/\r\n/g, '\n')
  }
  return String(value ?? '').replace(/\r\n/g, '\n')
}

function parseIpynb(content: string): { language: string; cells: IpynbCell[] } {
  const parsed = JSON.parse(content) as unknown
  if (!isRecord(parsed) || !Array.isArray(parsed.cells)) {
    throw new Error('Invalid Jupyter notebook JSON')
  }
  const meta = isRecord(parsed.metadata) ? parsed.metadata : {}
  const langInfo = isRecord(meta.language_info) ? meta.language_info : {}
  const kernelSpec = isRecord(meta.kernelspec) ? meta.kernelspec : {}
  const language = typeof langInfo.name === 'string'
    ? langInfo.name.toLowerCase()
    : typeof kernelSpec.language === 'string'
      ? kernelSpec.language.toLowerCase()
      : 'python'

  const cells: IpynbCell[] = []
  for (const rawCell of parsed.cells) {
    if (!isRecord(rawCell)) continue
    const kind = rawCell.cell_type === 'code' || rawCell.cell_type === 'markdown' || rawCell.cell_type === 'raw'
      ? rawCell.cell_type
      : null
    if (!kind) continue
    const outputs: IpynbOutput[] = []
    if (Array.isArray(rawCell.outputs)) {
      for (const rawOut of rawCell.outputs) {
        if (!isRecord(rawOut) || typeof rawOut.output_type !== 'string') continue
        if (rawOut.output_type === 'stream') {
          outputs.push({ kind: 'stream', name: typeof rawOut.name === 'string' ? rawOut.name : 'stdout', text: joinLines(rawOut.text) })
        } else if (rawOut.output_type === 'error') {
          outputs.push({
            kind: 'error',
            name: typeof rawOut.ename === 'string' ? rawOut.ename : 'Error',
            message: typeof rawOut.evalue === 'string' ? rawOut.evalue : '',
            traceback: joinLines(rawOut.traceback),
          })
        } else if (isRecord(rawOut.data)) {
          const items = Object.entries(rawOut.data)
            .map(([mime, value]) => ({ mime, value }))
            .sort((a, b) => {
              const ai = DISPLAY_MIME_ORDER.indexOf(a.mime as (typeof DISPLAY_MIME_ORDER)[number])
              const bi = DISPLAY_MIME_ORDER.indexOf(b.mime as (typeof DISPLAY_MIME_ORDER)[number])
              return (ai < 0 ? 100 : ai) - (bi < 0 ? 100 : bi)
            })
          outputs.push({
            kind: 'display',
            executionCount: typeof rawOut.execution_count === 'number' ? rawOut.execution_count : null,
            items,
          })
        }
      }
    }
    cells.push({
      id: typeof rawCell.id === 'string' ? rawCell.id : null,
      kind,
      language,
      source: joinLines(rawCell.source),
      executionCount: typeof rawCell.execution_count === 'number' ? rawCell.execution_count : null,
      outputs,
    })
  }
  return { language, cells }
}

function AnsiPre({ text, isError = false }: { text: string; isError?: boolean }) {
  const parts = useMemo(() => Anser.ansiToJson(text, { use_classes: false }), [text])
  return (
    <pre className={isError ? 'orca-nb-pre is-error' : 'orca-nb-pre'}>
      {parts.map((p, idx) => (
        <span
          key={idx}
          style={{
            ...(p.fg ? { color: `rgb(${p.fg})` } : {}),
            ...(p.bg ? { backgroundColor: `rgb(${p.bg})` } : {}),
            ...(p.decorations?.includes('bold') ? { fontWeight: 600 } : {}),
          }}
        >
          {p.content}
        </span>
      ))}
    </pre>
  )
}

function renderDisplayItem(
  item: IpynbOutputItem,
  labels: { code: { copyLabel: string; copiedLabel: string }; footnotes: string },
) {
  const { mime, value } = item
  if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/gif' || mime === 'image/webp') {
    const b64 = joinLines(value).replace(/\s+/g, '')
    const normalizedMime = mime === 'image/jpg' ? 'image/jpeg' : mime
    return <img className="orca-nb-img" src={`data:${normalizedMime};base64,${b64}`} alt="Notebook output" />
  }
  if (mime === 'image/svg+xml') {
    const svg = joinLines(value)
    const encoded = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    return <img className="orca-nb-img" src={encoded} alt="SVG output" />
  }
  if (mime === 'text/html') {
    const html = joinLines(value)
    return (
      <iframe
        className="orca-nb-html"
        sandbox=""
        title="Notebook HTML output"
        srcDoc={`<!doctype html><html><head><style>body{margin:6px;font-family:system-ui,sans-serif;font-size:12px;color:#1f2328}table{border-collapse:collapse;font-size:11.5px}th,td{border:1px solid #d0d7de;padding:3px 7px;text-align:left}th{background:#f6f8fa}</style></head><body>${html}</body></html>`}
      />
    )
  }
  if (mime === 'text/markdown') {
    return <div className="orca-nb-md"><MarkdownText text={joinLines(value)} streaming={false} labels={labels} /></div>
  }
  if (mime === 'application/json') {
    const formatted = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    return <pre className="orca-nb-pre">{formatted}</pre>
  }
  return <AnsiPre text={joinLines(value)} />
}

export function IpynbViewer({ text }: { text: string }) {
  const t = useT()
  const labels = useMemo(() => ({ code: { copyLabel: t('cx.copy'), copiedLabel: t('cx.copied') }, footnotes: t('cx.footnotes') }), [t])
  const parsed = useMemo(() => {
    try {
      return { ok: true as const, data: parseIpynb(text) }
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : 'Invalid notebook' }
    }
  }, [text])

  if (!parsed.ok) {
    return (
      <div className="orca-viewer-empty" data-preview="ipynb">
        <p>{t('wb.preview.ipynbError')}</p>
        <span className="orca-viewer-sub">{parsed.error}</span>
      </div>
    )
  }

  return (
    <div className="orca-nb-shell" data-preview="ipynb">
      <div className="orca-nb-meta">
        <span>{parsed.data.language}</span>
        <span>·</span>
        <span>{t('wb.preview.ipynbCells', { n: parsed.data.cells.length })}</span>
      </div>
      <div className="orca-nb-cells">
        {parsed.data.cells.map((cell, idx) => (
          <div key={cell.id ?? idx} className={`orca-nb-cell is-${cell.kind}`}>
            {cell.kind === 'markdown' ? (
              <div className="orca-nb-md">
                <MarkdownText text={cell.source} streaming={false} labels={labels} />
              </div>
            ) : cell.kind === 'raw' ? (
              <pre className="orca-nb-pre">{cell.source}</pre>
            ) : (
              <>
                <div className="orca-nb-cell-head">
                  <span className="orca-nb-exec">In [{cell.executionCount ?? ' '}]</span>
                </div>
                <CodeBlock
                  code={cell.source}
                  lang={cell.language}
                  streaming={false}
                  lineNumbers
                  copyLabel={t('cx.copy')}
                  copiedLabel={t('cx.copied')}
                  className="cx-file-code"
                  toolbarLabels={{
                    codeLabel: cell.language || t('insp.files.codeLabel'),
                    wrapLabel: t('insp.files.wrap'),
                    unwrapLabel: t('insp.files.unwrap'),
                  }}
                />
                {cell.outputs.length > 0 && (
                  <div className="orca-nb-outputs">
                    {cell.outputs.map((out, oIdx) => {
                      if (out.kind === 'stream') {
                        return <AnsiPre key={oIdx} text={out.text} isError={out.name === 'stderr'} />
                      }
                      if (out.kind === 'error') {
                        return <AnsiPre key={oIdx} text={out.traceback || `${out.name}: ${out.message}`} isError />
                      }
                      const best = out.items[0]
                      if (!best) return null
                      return <div key={oIdx} className="orca-nb-display">{renderDisplayItem(best, labels)}</div>
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
