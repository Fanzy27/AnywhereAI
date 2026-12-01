/**
 * Postgres-safe UTF-8 text and JSON value sanitization (pure ES2023, zero deps).
 *
 * PostgreSQL rejects NUL bytes (`\u0000`) in both `text` (SQLSTATE `22021`) and `jsonb`
 * (SQLSTATE `22P05`, `\u0000 cannot be converted to text`), and lone UTF-16 surrogates
 * (`0xD800–0xDFFF` without a valid partner) fail UTF-8 encoding / JSONB parsing.
 * Build tools such as Vite/Rollup routinely print virtual module ids prefixed with `\u0000`
 * (e.g. `\u0000vite/preload-helper.js`) directly to stdout, which reaches tool outputs and
 * transcript imports.
 *
 * Sanitizing at the JS string/value layer (before `JSON.stringify`) removes actual U+0000
 * characters while preserving literal two-character `\\u0000` escape sequences inside source
 * code snippets, and preserves `===` object identity (zero allocations) for clean values.
 */

const PG_UNSAFE_RE = /[\u0000\uD800-\uDFFF]/

/**
 * Strip NUL bytes (`\u0000`) and replace unpaired UTF-16 surrogates with `U+FFFD`.
 * Returns the original string reference unchanged when already Postgres-safe.
 */
export function sanitizePgText(text: string): string {
  if (text.length === 0 || !PG_UNSAFE_RE.test(text)) return text
  let out = ''
  let lastCopy = 0
  let dirty = false
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 0) {
      if (i > lastCopy) out += text.slice(lastCopy, i)
      lastCopy = i + 1
      dirty = true
      continue
    }
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1
        continue
      }
      if (i > lastCopy) out += text.slice(lastCopy, i)
      out += '\uFFFD'
      lastCopy = i + 1
      dirty = true
      continue
    }
    if (c >= 0xdc00 && c <= 0xdfff) {
      if (i > lastCopy) out += text.slice(lastCopy, i)
      out += '\uFFFD'
      lastCopy = i + 1
      dirty = true
    }
  }
  if (!dirty) return text
  if (lastCopy < text.length) out += text.slice(lastCopy)
  return out
}

/**
 * Recursively sanitize all strings (and plain-object keys) inside a JSON-like value so it
 * can safely be serialized to PostgreSQL `text` and `jsonb` columns.
 * Returns the exact same reference (`===`) when nothing inside needed cleaning.
 */
export function sanitizePgValue<T>(value: T, depth = 0): T {
  if (depth > 64 || value === null || value === undefined) return value
  if (typeof value === 'string') return sanitizePgText(value) as unknown as T
  if (typeof value !== 'object') return value

  if (Array.isArray(value)) {
    let copy: unknown[] | undefined
    for (let i = 0; i < value.length; i++) {
      const rawItem = value[i]
      const cleanItem = sanitizePgValue(rawItem, depth + 1)
      if (copy === undefined) {
        if (cleanItem === rawItem) continue
        copy = value.slice(0, i)
      }
      copy.push(cleanItem)
    }
    return (copy ?? value) as unknown as T
  }

  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value

  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
  let copy: Record<string, unknown> | undefined
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!
    const rawVal = obj[k]
    const cleanKey = sanitizePgText(k)
    const cleanVal = sanitizePgValue(rawVal, depth + 1)
    if (copy === undefined) {
      if (cleanKey === k && cleanVal === rawVal) continue
      copy = {}
      for (let j = 0; j < i; j++) {
        const prevKey = keys[j]!
        copy[prevKey] = obj[prevKey]
      }
    }
    copy[cleanKey] = cleanVal
  }
  return (copy ?? value) as unknown as T
}
