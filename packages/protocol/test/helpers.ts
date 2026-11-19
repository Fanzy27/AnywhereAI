import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

export const here = dirname(fileURLToPath(import.meta.url))
export const fixture = (rel: string): unknown => JSON.parse(readFileSync(join(here, 'fixtures', rel), 'utf8'))

/** Golden compare. `UPDATE_GOLDEN=1 npm test` (re)writes the golden file; review the diff before committing. */
export function golden(rel: string, actual: unknown): void {
  const file = join(here, 'fixtures', rel)
  const text = `${JSON.stringify(actual, null, 1)}\n`
  if (process.env.UPDATE_GOLDEN === '1' || !existsSync(file)) { writeFileSync(file, text); return }
  assert.deepStrictEqual(JSON.parse(text), JSON.parse(readFileSync(file, 'utf8')), `golden mismatch: ${rel}`)
}

export function deepFreeze<T>(o: T): T {
  if (o !== null && typeof o === 'object') { for (const v of Object.values(o)) deepFreeze(v); Object.freeze(o) }
  return o
}
