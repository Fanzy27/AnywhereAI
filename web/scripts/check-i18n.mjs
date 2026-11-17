// Verifies zh and en have identical keys per namespace file. Format: one `"a.b": "text",` per line.
import { readdirSync, readFileSync, existsSync } from 'node:fs'
const dir = new URL('../src/i18n/', import.meta.url).pathname
const keys = (f) => existsSync(f) ? [...readFileSync(f, 'utf8').matchAll(/^\s*"([^"]+)"\s*:/gm)].map((m) => m[1]) : []
let bad = 0
const names = new Set([...readdirSync(dir + 'zh'), ...readdirSync(dir + 'en')])
for (const n of names) {
  const z = keys(dir + 'zh/' + n), e = keys(dir + 'en/' + n)
  const miss = z.filter((k) => !e.includes(k)), extra = e.filter((k) => !z.includes(k))
  const dup = z.filter((k, i) => z.indexOf(k) !== i)
  if (miss.length || extra.length || dup.length) { bad++; console.log(`✗ ${n}\n  missing in en: ${miss.join(', ') || '-'}\n  missing in zh: ${extra.join(', ') || '-'}\n  duplicate: ${dup.join(', ') || '-'}`) }
  else console.log(`✓ ${n} (${z.length} keys)`)
}
process.exit(bad ? 1 : 0)
