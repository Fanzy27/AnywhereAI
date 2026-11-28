/**
 * Native session title writeback helpers so sessions renamed in AnywhereAI show the same title
 * in native desktop/CLI tools (Claude Code / Claude Desktop JSONL `custom-title`).
 */
import { appendFileSync } from 'node:fs'
import { findClaudeTranscriptFile } from './transcript-import.ts'

/**
 * Append a native `custom-title` record to an existing Claude Code JSONL transcript so Claude Desktop & CLI
 * display the updated conversation title. Never creates a new file or corrupts existing lines.
 */
export function writeClaudeCustomTitle(claudeRoot: string, engineRef: string, title: string): boolean {
  const clean = title.replace(/[\r\n\0]+/g, ' ').trim().slice(0, 200)
  if (!clean) return false
  const file = findClaudeTranscriptFile(claudeRoot, engineRef)
  if (!file) return false
  try {
    const line = JSON.stringify({
      type: 'custom-title',
      customTitle: clean,
      sessionId: engineRef,
      timestamp: new Date().toISOString(),
    })
    appendFileSync(file, `\n${line}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}
