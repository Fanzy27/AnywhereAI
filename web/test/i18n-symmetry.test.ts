import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(__dirname, '..')
const i18nDir = resolve(webDir, 'src/i18n')
const zhDir = join(i18nDir, 'zh')
const enDir = join(i18nDir, 'en')

async function loadLocale(dir: string) {
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts')).sort()
  const perFile = new Map<string, Record<string, string>>()
  const merged: Record<string, string> = {}
  const owners = new Map<string, string>()
  const crossFileCollisions: string[] = []
  const intraFileDuplicates: string[] = []

  for (const file of files) {
    const abs = join(dir, file)
    const raw = readFileSync(abs, 'utf8')
    const seen = new Set<string>()
    for (const m of raw.matchAll(/^\s*"([^"]+)"\s*:/gm)) {
      if (seen.has(m[1])) intraFileDuplicates.push(`${file}:${m[1]}`)
      seen.add(m[1])
    }
    const mod = (await import(pathToFileURL(abs).href)) as { default: Record<string, string> }
    perFile.set(file, mod.default)
    for (const [k, v] of Object.entries(mod.default)) {
      if (owners.has(k)) {
        crossFileCollisions.push(`${k} (${owners.get(k)} vs ${file})`)
      }
      owners.set(k, file)
      merged[k] = v
    }
  }
  return { files, perFile, merged, owners, crossFileCollisions, intraFileDuplicates }
}

function walkTs(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walkTs(p, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(p)
  }
  return out
}

test('i18n zh/en namespaces have identical keys with zero intra-file duplicates and zero cross-file collisions', async () => {
  const zh = await loadLocale(zhDir)
  const en = await loadLocale(enDir)

  assert.deepEqual(zh.files, en.files, 'zh and en must contain the exact same namespace files')
  assert.deepEqual(zh.intraFileDuplicates, [], `Intra-file duplicate keys in zh: ${zh.intraFileDuplicates.join(', ')}`)
  assert.deepEqual(en.intraFileDuplicates, [], `Intra-file duplicate keys in en: ${en.intraFileDuplicates.join(', ')}`)
  assert.deepEqual(zh.crossFileCollisions, [], `Cross-file key collisions in zh: ${zh.crossFileCollisions.join(', ')}`)
  assert.deepEqual(en.crossFileCollisions, [], `Cross-file key collisions in en: ${en.crossFileCollisions.join(', ')}`)

  for (const file of zh.files) {
    const zKeys = Object.keys(zh.perFile.get(file)!).sort()
    const eKeys = Object.keys(en.perFile.get(file)!).sort()
    assert.deepEqual(zKeys, eKeys, `Key set mismatch in ${file}`)
  }
})

test('i18n zh/en interpolation placeholders match for every key', async () => {
  const zh = await loadLocale(zhDir)
  const en = await loadLocale(enDir)
  const placeholderRe = /\{\{?[a-zA-Z0-9_.-]+\}?\}/g
  // `docs.err.E_SECTION_MISSING.msg` intentionally interpolates the localized heading ({zh} vs {en})
  const localizedPlaceholderAllowlist = new Set(['docs.err.E_SECTION_MISSING.msg'])

  const mismatches: string[] = []
  for (const [key, zv] of Object.entries(zh.merged)) {
    if (localizedPlaceholderAllowlist.has(key)) continue
    const ev = en.merged[key] ?? ''
    const zp = [...(zv.match(placeholderRe) ?? [])].sort()
    const ep = [...(ev.match(placeholderRe) ?? [])].sort()
    if (JSON.stringify(zp) !== JSON.stringify(ep)) {
      mismatches.push(`${key}: zh=${JSON.stringify(zp)} en=${JSON.stringify(ep)}`)
    }
  }
  assert.deepEqual(mismatches, [], `Placeholder mismatches:\n${mismatches.join('\n')}`)
})

test('i18n en dictionaries contain no leaked CJK characters or fullwidth CJK punctuation', async () => {
  const en = await loadLocale(enDir)
  // Native-script language option label is intentionally "中文"
  const allowNativeScript = new Set(['settings.look.lang.zh'])
  const cjkOrFullwidthRe = /[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef]/

  const leaks: string[] = []
  for (const [key, val] of Object.entries(en.merged)) {
    if (allowNativeScript.has(key)) continue
    if (cjkOrFullwidthRe.test(val)) {
      leaks.push(`${key} = ${JSON.stringify(val)}`)
    }
  }
  assert.deepEqual(leaks, [], `CJK / fullwidth punctuation leaked in en:\n${leaks.join('\n')}`)
})

test('all static t()/tr()/translate() keys referenced in web/src exist in both zh and en dictionaries', async () => {
  const zh = await loadLocale(zhDir)
  const en = await loadLocale(enDir)
  const srcFiles = walkTs(resolve(webDir, 'src')).filter((f) => !f.startsWith(i18nDir))

  const missing: string[] = []
  for (const file of srcFiles) {
    const rel = file.slice(webDir.length + 1)
    const text = readFileSync(file, 'utf8')
    const re = /\b(?:t|tr)\(\s*['"]([a-zA-Z0-9_.-]+)['"]\s*(?:,|\))/g
    for (const m of text.matchAll(re)) {
      const key = m[1]!
      if (!key.includes('.') || key.endsWith('.')) continue
      if (!(key in zh.merged) || !(key in en.merged)) {
        missing.push(`${rel}: ${key}`)
      }
    }
    const re2 = /\btranslate\([^,]+,\s*['"]([a-zA-Z0-9_.-]+)['"]\s*(?:,|\))/g
    for (const m of text.matchAll(re2)) {
      const key = m[1]!
      if (!key.includes('.') || key.endsWith('.')) continue
      if (!(key in zh.merged) || !(key in en.merged)) {
        missing.push(`${rel}: ${key}`)
      }
    }
  }
  assert.deepEqual(missing, [], `Missing i18n keys referenced in UI:\n${missing.join('\n')}`)
})

test('Shell.tsx uses i18n keys for Quick Capture hints and platform-aware submit shortcut', () => {
  const shellTsx = readFileSync(resolve(webDir, 'src/shell/Shell.tsx'), 'utf8')
  assert.doesNotMatch(shellTsx, /识别到日期|识别到时间|像是待办/, 'CaptureSheet hints must come from i18n keys, not hardcoded CJK')
  assert.match(shellTsx, /t\(['"]capture\.hint\.date['"]\)/)
  assert.match(shellTsx, /t\(['"]capture\.hint\.time['"]\)/)
  assert.match(shellTsx, /t\(['"]capture\.hint\.todo['"]\)/)
  assert.doesNotMatch(shellTsx, /<Kbd>⌘↵<\/Kbd>/, 'CaptureSheet submit shortcut must adapt to non-Apple platforms')
})
