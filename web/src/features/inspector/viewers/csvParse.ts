/**
 * Pure RFC 4180 CSV/TSV parser & delimiter detector.
 *
 * Adapted from Orca (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.):
 * `src/renderer/src/components/editor/csv/document/csv-parse.ts` & `csv-delimiter-detection.ts`.
 */
import { fileExtensionOf } from './fileKind.ts'

export const MAX_CSV_DISPLAY_ROWS = 2_000
const MAX_CELLS = 250_000

export function detectCsvDelimiter(source: string, filePath: string): ',' | '\t' | ';' {
  if (fileExtensionOf(filePath) === '.tsv') return '\t'
  const sample = source.slice(0, 4_096).split(/\r?\n/).slice(0, 8).join('\n')
  const counts: Record<',' | '\t' | ';', number> = { ',': 0, '\t': 0, ';': 0 }
  let inQuotes = false
  for (let i = 0; i < sample.length; i++) {
    const ch = sample[i]
    if (ch === '"') { inQuotes = !inQuotes; continue }
    if (!inQuotes && (ch === ',' || ch === '\t' || ch === ';')) counts[ch]++
  }
  if (counts['\t'] > counts[','] && counts['\t'] >= counts[';']) return '\t'
  if (counts[';'] > counts[','] && counts[';'] > counts['\t']) return ';'
  return ','
}

export function parseCsvTable(source: string, delimiter: string): { rows: string[][]; maxColumns: number; truncated: boolean } {
  const rows: string[][] = []
  let row: string[] = []
  let start = source.charCodeAt(0) === 0xfeff ? 1 : 0
  let parts: string[] = []
  let fieldLen = 0
  let inQuotes = false
  let hasContent = false
  let maxColumns = 0
  let cells = 0
  let truncated = false

  const appendSpan = (end: number) => {
    if (end > start) {
      parts.push(source.slice(start, end))
      fieldLen += end - start
    }
  }
  const pushField = (end: number): boolean => {
    if (++cells > MAX_CELLS) {
      truncated = true
      return false
    }
    if (parts.length) {
      appendSpan(end)
      row.push(parts.join(''))
    } else {
      row.push(source.slice(start, end))
    }
    parts = []
    fieldLen = 0
    start = end + 1
    return true
  }
  const pushRow = (end: number, next: number): boolean => {
    if (!pushField(end)) return false
    maxColumns = Math.max(maxColumns, row.length)
    rows.push(row)
    row = []
    hasContent = false
    start = next
    if (rows.length >= MAX_CSV_DISPLAY_ROWS + 1) {
      truncated = true
      return false
    }
    return true
  }

  for (let i = start; i < source.length; i++) {
    const ch = source[i]
    if (inQuotes) {
      if (ch === '"') {
        appendSpan(i)
        if (source[i + 1] === '"') {
          parts.push('"')
          fieldLen++
          i++
        } else {
          inQuotes = false
        }
        start = i + 1
      }
      continue
    }
    if (ch === '"' && fieldLen + i - start === 0) {
      inQuotes = true
      hasContent = true
      start = i + 1
    } else if (ch === delimiter) {
      if (!pushField(i)) break
      hasContent = true
    } else if (ch === '\r' || ch === '\n') {
      const end = i
      if (ch === '\r' && source[i + 1] === '\n') i++
      if (!pushRow(end, i + 1)) break
    } else {
      hasContent = true
    }
  }
  if (!truncated && (hasContent || row.length)) {
    pushRow(source.length, source.length)
  }
  return { rows, maxColumns, truncated }
}
