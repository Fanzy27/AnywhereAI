/** Secret scrubbing for logs, digests, and handoffs: protocol `redact()` value patterns (Bearer / sk- / gh*_) plus `key=value` style assignments. */
import { redact, REDACTED } from '@anywhereai/protocol'

const ASSIGNMENT = /\b(api[_-]?key|secret|token|password|passwd|authorization)(\s*[:=]\s*)(["']?)[^\s"',;]{6,}\3/gi

export function scrubText(s: string): { text: string; changed: boolean } {
  let out = redact(s) as string
  out = out.replace(ASSIGNMENT, (_m, k: string, sep: string) => `${k}${sep}${REDACTED}`)
  return { text: out, changed: out !== s }
}
