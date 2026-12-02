#!/usr/bin/env node
/**
 * One-time safe cleanup utility for historical template-placeholder Markdown todos
 * (e.g. `- [ ] 第一项具体任务 @prio(high)`, `- [ ] 今天最重要的一件事`, `- [ ] 下次沟通要跟进的事`).
 *
 * Safety guarantees:
 *  - Default mode is `--dry-run` (read-only audit). Pass `--apply` to write changes.
 *  - Only removes lines matching the exact strict allowlist in `@anywhereai/docs`
 *    (`stripTemplatePlaceholderTodos`), never touching customized lines, agent-authored
 *    lines, lines with wikilinks/details/sessions/notes/due/project tags, or AGENTS.md guides.
 *  - Validates every modified document with `@anywhereai/docs` `validate()` before writing.
 *  - Uses atomic dot-prefixed temp file + rename so live Vault sync never sees a partial write.
 *  - Verifies after cleanup that EVERY non-placeholder real todo is preserved 1-for-1.
 *
 * Usage:
 *   # Local Vault mode (offline or when no active agent session is running):
 *   node scripts/cleanup-placeholder-todos.mjs --vault /path/to/Vault [--dry-run|--apply] [--report /path/to/report.json]
 *
 *   # Hub API mode (commits through /api/v1/docs/commit with a human client/admin token;
 *   # also auto-heals local VaultReplica E_GUIDE_UNREAD state once SSE delivers the new revision):
 *   node scripts/cleanup-placeholder-todos.mjs --hub http://127.0.0.1:8787 --token-env AA_TOKEN [--dry-run|--apply] [--report /path/to/report.json]
 */
import { readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseTodos, stripTemplatePlaceholderTodos, validate } from '../packages/docs/dist/index.js'

function parseArgs(argv) {
  let vault = ''
  let hub = ''
  let token = ''
  let tokenEnv = ''
  let apply = false
  let reportPath = ''
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--vault' && argv[i + 1]) vault = argv[++i]
    else if (a === '--hub' && argv[i + 1]) hub = argv[++i]
    else if (a === '--token' && argv[i + 1]) token = argv[++i]
    else if (a === '--token-env' && argv[i + 1]) tokenEnv = argv[++i]
    else if (a === '--apply') apply = true
    else if (a === '--dry-run') apply = false
    else if (a === '--report' && argv[i + 1]) reportPath = argv[++i]
    else if (a === '--help' || a === '-h') {
      console.log('Usage:')
      console.log('  node scripts/cleanup-placeholder-todos.mjs --vault <dir> [--dry-run|--apply] [--report <json-path>]')
      console.log('  node scripts/cleanup-placeholder-todos.mjs --hub <url> (--token <tok> | --token-env <VAR>) [--dry-run|--apply] [--report <json-path>]')
      process.exit(0)
    }
  }
  if ((vault ? 1 : 0) + (hub ? 1 : 0) !== 1) {
    console.error('Error: specify exactly one of --vault <dir> or --hub <url>')
    process.exit(2)
  }
  if (hub) {
    if (!token && tokenEnv) token = process.env[tokenEnv] ?? ''
    if (!token) {
      console.error('Error: --hub requires --token <tok> or --token-env <ENV_VAR>')
      process.exit(2)
    }
  }
  return {
    vault: vault ? resolve(vault) : '',
    hub: hub ? hub.replace(/\/+$/, '') : '',
    token,
    apply,
    reportPath: reportPath ? resolve(reportPath) : '',
  }
}

async function walkMarkdown(rootDir) {
  const out = []
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue
      const full = join(dir, ent.name)
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) await walk(full)
      else if (ent.isFile() && ent.name.endsWith('.md')) out.push(full)
    }
  }
  await walk(rootDir)
  return out
}

const docPathOf = (rootDir, fullPath) => {
  const rel = relative(rootDir, fullPath).split(sep).join('/')
  if (rel === 'AGENTS.md' || rel.endsWith('/AGENTS.md')) return rel
  return rel.endsWith('.md') ? rel.slice(0, -3) : rel
}

const isGuidePath = (docPath) => docPath === 'AGENTS.md' || docPath.endsWith('/AGENTS.md')

const SUSPICIOUS_PROSE_PATTERNS = [
  { id: 'project-goal-hint', text: '1–3 句话说明场景、核心问题与成功标准' },
  { id: 'project-next-hint', text: '当下最具体的第一步' },
  { id: 'project-seed-next-hint', text: '写下最具体的第一步' },
  { id: 'project-seed-challenge-hint', text: '核心假设与主要难点写在这里' },
  { id: 'note-summary-hint', text: '3 行内写清核心观点或解决什么问题' },
  { id: 'empty-wikilink', text: '- [[]]' },
  { id: 'daily-focus-hint', text: '今天最核心的一件事' },
  { id: 'starter-example-heading', text: '模板示例' },
]

function scanAmbiguousNonTodoHints(docPath, body) {
  if (isGuidePath(docPath) || docPath === 'memory') return []
  const hits = []
  const lines = body.split(/\r?\n/)
  let inFm = lines[0]?.trim() === '---'
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const t = raw.trim()
    if (inFm) {
      if (i > 0 && t === '---') inFm = false
      continue
    }
    if (/^`{3,}/.test(t)) { inFence = !inFence; continue }
    if (inFence || t.startsWith('>')) continue
    for (const p of SUSPICIOUS_PROSE_PATTERNS) {
      if (raw.includes(p.text)) {
        hits.push({ path: docPath, line: i + 1, kind: p.id, snippet: t.slice(0, 120) })
      }
    }
  }
  return hits
}

function summarizeTodos(filesData) {
  const items = []
  for (const f of filesData) {
    if (isGuidePath(f.docPath)) continue
    for (const t of parseTodos(f.docPath, f.body)) {
      items.push({
        path: f.docPath,
        line: t.doc?.line ?? 0,
        id: t.id,
        done: t.done,
        text: t.text,
        due: t.due ?? null,
        priority: t.priority ?? null,
        detailDoc: t.detailDoc ?? null,
      })
    }
  }
  return {
    total: items.length,
    open: items.filter((t) => !t.done).length,
    done: items.filter((t) => t.done).length,
    items,
  }
}

const todoFingerprint = (t) => `${t.path}\u0000${t.done ? 'x' : ' '}\u0000${t.text}\u0000${t.due ?? ''}\u0000${t.priority ?? ''}\u0000${t.detailDoc ?? ''}`

function multisetCounts(items) {
  const map = new Map()
  for (const it of items) {
    const k = todoFingerprint(it)
    map.set(k, (map.get(k) ?? 0) + 1)
  }
  return map
}

async function atomicWritePreservingMode(filePath, content) {
  const st = await stat(filePath)
  const mode = st.mode & 0o777
  const tmp = join(dirname(filePath), `.aa-cleanup-${randomUUID()}.tmp`)
  try {
    await writeFile(tmp, content, { encoding: 'utf8', mode, flag: 'wx' })
    await rename(tmp, filePath)
  } finally {
    await unlink(tmp).catch(() => {})
  }
}

const isHtmlDoc = (docPath) => /\.html?$/i.test(docPath)

async function loadDocsFromVault(vault) {
  const mdFiles = await walkMarkdown(vault)
  const docs = []
  for (const full of mdFiles) {
    docs.push({
      full,
      docPath: docPathOf(vault, full),
      body: await readFile(full, 'utf8'),
      revision: 0,
      lang: 'zh',
    })
  }
  return docs
}

async function loadDocsFromHub(hub, token) {
  const r = await fetch(`${hub}/api/v1/docs/sync`, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
  })
  const data = await r.json()
  if (!r.ok || !Array.isArray(data?.docs)) {
    throw new Error(`Hub sync failed (${r.status}): ${JSON.stringify(data)}`)
  }
  return data.docs
    .filter((d) => typeof d.path === 'string' && !isHtmlDoc(d.path) && typeof d.body === 'string')
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((d) => ({
      full: '',
      docPath: d.path,
      body: d.body,
      revision: d.revision ?? 0,
      lang: d.lang === 'en' ? 'en' : 'zh',
    }))
}

async function commitToHub(hub, token, planned) {
  if (planned.length === 0) return { ok: true, revisions: [] }
  const r = await fetch(`${hub}/api/v1/docs/commit`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      session: 'cleanup-placeholder-todos',
      lang: planned[0]?.lang ?? 'zh',
      description: 'cleanup historical template placeholder todos',
      writes: planned.map((p) => ({
        path: p.docPath,
        body: p.afterBody,
        base_revision: p.revision,
      })),
    }),
  })
  const data = await r.json()
  if (!r.ok || !data?.ok) {
    const code = data?.code ?? data?.error?.code ?? `HTTP_${r.status}`
    if (code === 'E_GUIDE_UNREAD') {
      throw new Error('Hub rejected commit with E_GUIDE_UNREAD: pass a human client/admin token (not a device/agent token).')
    }
    throw new Error(`Hub commit failed (${code}): ${JSON.stringify(data)}`)
  }
  return data
}

async function main() {
  const { vault, hub, token, apply, reportPath } = parseArgs(process.argv.slice(2))
  const sourceKind = hub ? 'hub' : 'vault'
  const beforeFiles = hub ? await loadDocsFromHub(hub, token) : await loadDocsFromVault(vault)

  const beforeSummary = summarizeTodos(beforeFiles)
  const planned = []
  const skippedValidation = []
  const ambiguousNonTodo = []

  for (const f of beforeFiles) {
    ambiguousNonTodo.push(...scanAmbiguousNonTodoHints(f.docPath, f.body))
    const res = stripTemplatePlaceholderTodos(f.body, f.docPath)
    if (res.removed.length === 0) continue

    const beforeIssues = validate(f.body)
    const afterIssues = validate(res.body)
    if (afterIssues.length > beforeIssues.length) {
      skippedValidation.push({
        path: f.docPath,
        reason: 'validation_regression',
        beforeIssues,
        afterIssues,
        removed: res.removed,
      })
      continue
    }

    planned.push({
      full: f.full,
      docPath: f.docPath,
      revision: f.revision,
      lang: f.lang,
      beforeBody: f.body,
      afterBody: res.body,
      removed: res.removed,
    })
  }

  let commitResult = null
  if (apply && planned.length > 0) {
    if (hub) {
      commitResult = await commitToHub(hub, token, planned)
    } else {
      for (const p of planned) {
        await atomicWritePreservingMode(p.full, p.afterBody)
      }
    }
  }

  // Re-read from source (or simulated post-state on dry-run) to verify 1-to-1 preservation of real todos.
  let afterFiles = []
  if (apply) {
    afterFiles = hub ? await loadDocsFromHub(hub, token) : await loadDocsFromVault(vault)
  } else {
    const planByPath = new Map(planned.map((p) => [p.docPath, p.afterBody]))
    for (const f of beforeFiles) {
      afterFiles.push({ ...f, body: planByPath.get(f.docPath) ?? f.body })
    }
  }
  const afterSummary = summarizeTodos(afterFiles)

  const removedFlat = planned.flatMap((p) =>
    p.removed.map((r) => ({
      path: p.docPath,
      line: r.line,
      done: r.done,
      ruleId: r.ruleId,
      origin: r.origin,
      raw: r.raw,
      text: r.text,
    })),
  )

  // Verify exact real-todo preservation: before - removed === after
  const beforeCounts = multisetCounts(beforeSummary.items)
  const afterCounts = multisetCounts(afterSummary.items)
  const removedKeys = new Set(removedFlat.map((r) => `${r.path}\u0000${r.done ? 'x' : ' '}\u0000${r.text}`))
  const unexpectedDiffs = []
  for (const [fp, cnt] of beforeCounts.entries()) {
    const afterCnt = afterCounts.get(fp) ?? 0
    if (afterCnt === cnt) continue
    const [path, chk, text] = fp.split('\u0000')
    const shortKey = `${path}\u0000${chk}\u0000${text}`
    if (!removedKeys.has(shortKey)) {
      unexpectedDiffs.push({ path, done: chk === 'x', text, before: cnt, after: afterCnt })
    }
  }
  for (const [fp, cnt] of afterCounts.entries()) {
    if (!beforeCounts.has(fp)) {
      const [path, chk, text] = fp.split('\u0000')
      unexpectedDiffs.push({ path, done: chk === 'x', text, before: 0, after: cnt })
    }
  }

  const report = {
    mode: apply ? 'apply' : 'dry-run',
    source: sourceKind,
    target: hub || vault,
    scannedMarkdownFiles: beforeFiles.length,
    before: { total: beforeSummary.total, open: beforeSummary.open, done: beforeSummary.done },
    after: { total: afterSummary.total, open: afterSummary.open, done: afterSummary.done },
    removedCount: removedFlat.length,
    touchedFilesCount: planned.length,
    touchedFiles: planned.map((p) => p.docPath),
    changesetId: commitResult?.changeset_id ?? null,
    removed: removedFlat,
    skippedValidation,
    realTodosPreservedExactly:
      unexpectedDiffs.length === 0 && beforeSummary.total - removedFlat.length === afterSummary.total,
    unexpectedDiffs,
    preservedTodos: afterSummary.items,
    ambiguousNonTodoPreserved: ambiguousNonTodo,
  }

  if (reportPath) {
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
  }

  console.log(`[cleanup-placeholder-todos] mode=${report.mode} source=${sourceKind} files=${report.scannedMarkdownFiles}`)
  console.log(`  todos before: total=${report.before.total} (open=${report.before.open}, done=${report.before.done})`)
  console.log(`  todos after : total=${report.after.total} (open=${report.after.open}, done=${report.after.done})`)
  console.log(`  removed     : ${report.removedCount} across ${report.touchedFilesCount} file(s)`)
  if (report.changesetId) console.log(`  changeset   : ${report.changesetId}`)
  console.log(`  real todos preserved 100%: ${report.realTodosPreservedExactly}`)
  for (const r of report.removed) {
    console.log(`    - [${r.done ? 'x' : ' '}] ${r.path}:${r.line} | ${r.raw}  (${r.ruleId})`)
  }
  if (report.skippedValidation.length > 0) {
    console.error(`  WARNING: skipped ${report.skippedValidation.length} file(s) due to validation regression`)
  }
  if (!report.realTodosPreservedExactly) {
    console.error('  ERROR: unexpected todo diff detected!', JSON.stringify(unexpectedDiffs))
    process.exit(1)
  }
}

await main()
