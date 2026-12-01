import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizePgText, sanitizePgValue } from '../src/pg-safe.ts'

test('sanitizePgText strips U+0000, replaces lone surrogates, and preserves clean/emoji/escaped strings by identity', () => {
  const clean = 'transforming (1) src/main.tsx'
  assert.strictEqual(sanitizePgText(clean), clean)

  // Valid surrogate pairs (emoji) are preserved with zero allocation
  const emoji = 'deploy ok 🚀🔥 中文'
  assert.strictEqual(sanitizePgText(emoji), emoji)

  // Literal \u0000 in source code snippets (6 ASCII chars) is untouched
  const codeSnippet = 'const key = `${hub.url}\\u0000${hub.token}`'
  assert.strictEqual(sanitizePgText(codeSnippet), codeSnippet)

  // Real NUL byte from Vite virtual module id is stripped
  const viteOut = 'transforming (14) \u0000vite/preload-helper.js\u0000done'
  assert.equal(sanitizePgText(viteOut), 'transforming (14) vite/preload-helper.jsdone')

  // Lone high and low surrogates are replaced with U+FFFD while valid pairs remain intact
  const loneHigh = 'a\uD83Db'
  assert.equal(sanitizePgText(loneHigh), 'a\uFFFDb')
  const loneLow = 'a\uDE80b'
  assert.equal(sanitizePgText(loneLow), 'a\uFFFDb')
  const mixed = '\uD83D🚀\uDE80\u0000end'
  assert.equal(sanitizePgText(mixed), '\uFFFD🚀\uFFFDend')
})

test('sanitizePgValue recursively cleans nested arrays/objects and preserves === identity when clean', () => {
  const cleanObj = { a: 1, b: 'hello 🚀', nested: [{ text: 'ok \\u0000 literal' }] }
  assert.strictEqual(sanitizePgValue(cleanObj), cleanObj)

  const dirty = {
    keep: 'same',
    content: [
      { type: 'text', text: 'before \u0000vite/preload-helper.js after' },
      { type: 'text', text: 'clean' },
    ],
    'bad\u0000key': 'val\uD800',
  }
  const cleaned = sanitizePgValue(dirty)
  assert.notStrictEqual(cleaned, dirty)
  assert.strictEqual(cleaned.content[1], dirty.content[1], 'clean sibling sub-objects stay identical')
  assert.deepEqual(cleaned, {
    keep: 'same',
    content: [
      { type: 'text', text: 'before vite/preload-helper.js after' },
      { type: 'text', text: 'clean' },
    ],
    badkey: 'val\uFFFD',
  })
})
