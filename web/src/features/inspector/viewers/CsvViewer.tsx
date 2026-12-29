/**
 * Orca CSV / TSV Table Viewer for the Right Sidebar.
 *
 * RFC 4180 parser adapted from Orca (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.):
 * `src/renderer/src/components/editor/csv/document/csv-parse.ts` & `csv-delimiter-detection.ts`.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Search, X } from 'lucide-react'
import { useT } from '../../../lib/i18n'
import { MAX_CSV_DISPLAY_ROWS, detectCsvDelimiter, parseCsvTable } from './csvParse'

export { detectCsvDelimiter, parseCsvTable }

export function CsvViewer({ filePath, text, findTriggerTick = 0 }: { filePath: string; text: string; findTriggerTick?: number }) {
  const t = useT()
  const detected = useMemo(() => detectCsvDelimiter(text, filePath), [text, filePath])
  const [delimiter, setDelimiter] = useState<',' | '\t' | ';'>(detected)
  const [filter, setFilter] = useState('')
  const [sort, setSort] = useState<{ col: number; dir: 'asc' | 'desc' } | null>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const lastFindTriggerRef = useRef(findTriggerTick)

  useEffect(() => {
    if (findTriggerTick > lastFindTriggerRef.current) {
      lastFindTriggerRef.current = findTriggerTick
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      })
    }
  }, [findTriggerTick])

  const parsed = useMemo(() => parseCsvTable(text, delimiter), [text, delimiter])
  const header = parsed.rows[0] ?? []
  const colCount = Math.max(parsed.maxColumns, header.length)
  const bodyRows = useMemo(() => parsed.rows.slice(1), [parsed.rows])

  const visibleRows = useMemo(() => {
    const q = filter.trim().toLowerCase()
    let list = bodyRows.map((cells, idx) => ({ idx: idx + 1, cells }))
    if (q) {
      list = list.filter((r) => r.cells.some((c) => c.toLowerCase().includes(q)))
    }
    if (sort !== null) {
      const { col, dir } = sort
      list = [...list].sort((a, b) => {
        const av = a.cells[col] ?? ''
        const bv = b.cells[col] ?? ''
        const an = Number(av)
        const bn = Number(bv)
        const cmp = av !== '' && bv !== '' && Number.isFinite(an) && Number.isFinite(bn)
          ? an - bn
          : av.localeCompare(bv, undefined, { numeric: true, sensitivity: 'base' })
        return dir === 'asc' ? cmp : -cmp
      })
    }
    return list
  }, [bodyRows, filter, sort])

  const toggleSort = (col: number) => {
    setSort((cur) => {
      if (!cur || cur.col !== col) return { col, dir: 'asc' }
      if (cur.dir === 'asc') return { col, dir: 'desc' }
      return null
    })
  }

  return (
    <div className="orca-csv-shell" data-preview="csv">
      <div className="orca-csv-toolbar">
        <div className="orca-csv-search">
          <Search size={12} aria-hidden />
          <input
            ref={searchInputRef}
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t('wb.preview.csvFilter')}
            aria-label={t('wb.preview.csvFilter')}
          />
          {filter && (
            <button type="button" className="orca-icon-btn" onClick={() => setFilter('')} aria-label={t('wb.fe.clearFilter')}>
              <X size={11} aria-hidden />
            </button>
          )}
        </div>
        <select
          className="orca-csv-delim"
          aria-label={t('wb.preview.csvDelimiter')}
          value={delimiter}
          onChange={(e) => setDelimiter(e.target.value as ',' | '\t' | ';')}
        >
          <option value=",">CSV (,)</option>
          <option value={'\t'}>TSV (Tab)</option>
          <option value=";">Semi (;)</option>
        </select>
        <span className="orca-viewer-stat">
          {visibleRows.length} × {colCount}
        </span>
      </div>

      {parsed.truncated && (
        <p className="orca-fe-notice">{t('wb.preview.csvTruncated', { n: MAX_CSV_DISPLAY_ROWS })}</p>
      )}

      <div className="orca-csv-scroll">
        <table className="orca-csv-table">
          <thead>
            <tr>
              <th className="orca-csv-rn">#</th>
              {Array.from({ length: colCount }, (_, c) => {
                const label = header[c] || `Col ${c + 1}`
                const active = sort?.col === c
                return (
                  <th key={c}>
                    <button type="button" className="orca-csv-th-btn" onClick={() => toggleSort(c)}>
                      <span>{label}</span>
                      {active && (sort.dir === 'asc' ? <ArrowUp size={11} aria-hidden /> : <ArrowDown size={11} aria-hidden />)}
                    </button>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row) => (
              <tr key={row.idx}>
                <td className="orca-csv-rn">{row.idx}</td>
                {Array.from({ length: colCount }, (_, c) => (
                  <td key={c} title={row.cells[c] ?? ''}>{row.cells[c] ?? ''}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
