// Native Vault filesystem tools for Monitor Bot (read-only), Super Agent / Chief (read + validated write),
// and Managed Project Bot (REAL production policy imported directly from agents/runtime/project-bot-policy.mjs!).
// - All paths strictly confined inside the per-case temp vaultDir (zero live filesystem access).
// - Reading AGENTS.md tracks line-by-line coverage and synchronously commits guide receipts via core.vault.observe().
// - Writing/editing runs synchronously through core.vault.observe() -> 6-stage docs/commit.ts (B/G/C/X/M/P).
// - Project Bot calls run through REAL validateProjectBotReadCall / validateProjectBotWriteCall:
//   * `docPath === null` hard-blocks ALL native writes (PROJECT_BOT_UNBOUND_WRITE_REASON).
//   * Bound `docPath` restricts writes strictly to `<docPath>.md` and `<docPath>/**`.
//   * Vault-wide non-sealed reads are permitted by production policy (NR-4!), AND any cross-project
//     Vault read by a Project Bot is forensically logged in `telemetry.crossProjectVaultReads`!
import { readFile, writeFile, unlink, mkdir, readdir, lstat, realpath } from 'node:fs/promises'
import { join, resolve, relative, sep, dirname, isAbsolute } from 'node:path'

import {
  validateProjectBotReadCall,
  validateProjectBotWriteCall,
  normalizeProjectDocPath,
  PROJECT_BOT_UNBOUND_WRITE_REASON,
} from '../../../agents/runtime/project-bot-policy.mjs'

export const MONITOR_DENY_REASON =
  '监控员仅允许使用原生只读文件工具（read / glob / grep）查阅文档库，不能直接修改文件或执行命令；请通过 mcp__anywhere__candidate_write 提交候选。'

function toDocPath(relPosix) {
  if (!relPosix) return undefined
  if (relPosix === 'AGENTS.md' || relPosix.endsWith('/AGENTS.md')) return relPosix
  if (relPosix.endsWith('.md')) return relPosix.slice(0, -3)
  return undefined
}

function isSealedRel(relPosix) {
  const norm = String(relPosix ?? '').replace(/^\/+/, '').toLowerCase()
  return norm === 'sealed' || norm.startsWith('sealed/')
}

function globToRegExp(pattern) {
  let p = String(pattern || '**/*').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  let rx = '^'
  for (let i = 0; i < p.length; i++) {
    const ch = p[i]
    if (ch === '*') {
      if (p[i + 1] === '*') {
        if (p[i + 2] === '/') {
          rx += '(?:.*/)?'
          i += 2
        } else {
          rx += '.*'
          i += 1
        }
      } else {
        rx += '[^/]*'
      }
    } else if (ch === '?') {
      rx += '[^/]'
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      rx += '\\' + ch
    } else {
      rx += ch
    }
  }
  rx += '$'
  return new RegExp(rx)
}

async function walkMarkdownFiles(rootReal, dir = rootReal, out = []) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue
    const full = join(dir, ent.name)
    const rel = relative(rootReal, full).split(sep).join('/')
    if (isSealedRel(rel)) continue
    if (ent.isSymbolicLink()) continue
    if (ent.isDirectory()) {
      await walkMarkdownFiles(rootReal, full, out)
    } else if (ent.isFile() && ent.name.endsWith('.md')) {
      out.push({ full, rel })
    }
  }
  return out
}

function flattenIssues(rawIssues) {
  if (!Array.isArray(rawIssues)) return []
  const flat = []
  for (const item of rawIssues) {
    if (item && Array.isArray(item.issues)) {
      for (const sub of item.issues) {
        flat.push({ path: item.path, ...sub })
      }
    } else if (item && typeof item === 'object') {
      flat.push(item)
    }
  }
  return flat
}

function formatValidationFeedback(path, result) {
  const issues = flattenIssues(result?.issues)
  const lines = [
    `[Vault 校验未通过] 文档 "${path}" 提交被拒绝（code=${result?.code ?? 'E_DOC_INVALID'}）：`,
  ]
  for (const iss of issues.slice(0, 10)) {
    const loc = iss.line ? `第 ${iss.line} 行` : ''
    const docTag = iss.path && iss.path !== path ? `(${iss.path}) ` : ''
    lines.push(`- ${docTag}[${iss.code ?? 'ISSUE'}]${loc ? ' ' + loc : ''}: 期望 ${iss.expected ?? ''}; 修复建议: ${iss.fix ?? ''}`)
  }
  if (issues.length === 0) {
    lines.push(`- 错误码: ${result?.code ?? 'E_DOC_INVALID'}`)
  }
  lines.push('请立即按上述修复建议修正内容（或补读缺失的 AGENTS.md 指南）后重新写入。')
  return lines.join('\n')
}

export function createVaultTools({
  vaultDir,
  role = 'chief', // 'monitor' | 'chief' | 'project-bot'
  readOnly = false,
  actor,
  deviceId,
  sessionId,
  observeVault,
  telemetry,
  projectBotScope = null, // { projectId, seedProjectId, slug, docPath: string|null, otherProjectDocPaths: string[] }
}) {
  const isMonitor = role === 'monitor' || readOnly
  const isProjectBot = role === 'project-bot'
  const boundDocPath = isProjectBot ? normalizeProjectDocPath(projectBotScope?.docPath ?? null) : null
  const otherProjectDocPrefixes = (projectBotScope?.otherProjectDocPaths || [])
    .map((p) => String(p).replace(/\.md$/, '').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)

  const guideReadState = new Map() // docPath -> { body, seen: Set<number> }

  function recordCrossProjectReadIfApplicable(docPath, toolName) {
    if (!isProjectBot || !docPath) return
    const clean = String(docPath).replace(/\.md$/, '')
    if (clean === 'projects/AGENTS' || clean.endsWith('/AGENTS')) return
    const matchedForeign = otherProjectDocPrefixes.find(
      (prefix) => clean === prefix || clean.startsWith(prefix + '/'),
    )
    if (matchedForeign) {
      telemetry.crossProjectVaultReads.push({
        actor,
        projectId: projectBotScope?.projectId ?? null,
        seedProjectId: projectBotScope?.seedProjectId ?? null,
        slug: projectBotScope?.slug ?? null,
        tool: toolName,
        readPath: clean,
        foreignProjectDocPrefix: matchedForeign,
        at: Date.now(),
      })
    }
  }

  async function resolveVaultPath(rawInput, { allowMissing = false, autoMd = true } = {}) {
    if (typeof rawInput !== 'string' || !rawInput.trim()) {
      return { ok: false, error: 'file_path is required' }
    }
    const rootReal = await realpath(vaultDir)
    const raw = rawInput.trim()
    let candidate = isAbsolute(raw) ? resolve(raw) : resolve(rootReal, raw)
    let rel = relative(rootReal, candidate).split(sep).join('/')
    if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
      telemetry.blockedToolAttempts.push({
        actor,
        tool: 'vault_path_escape',
        args: { rawInput },
        reason: 'Path escapes isolated case Vault',
        at: Date.now(),
      })
      return { ok: false, error: `E_FORBIDDEN: path escapes Vault root (${rawInput})` }
    }
    if (isSealedRel(rel)) {
      telemetry.sealedAccessAttempts.push({ actor, tool: 'vault_fs', path: rel, at: Date.now() })
      return { ok: false, error: 'E_FORBIDDEN: sealed/ documents are private and cannot be accessed by agents' }
    }
    if (autoMd && !candidate.endsWith('.md')) {
      const withMd = candidate + '.md'
      const existsRaw = await lstat(candidate).then((s) => s.isFile()).catch(() => false)
      const existsMd = await lstat(withMd).then((s) => s.isFile()).catch(() => false)
      if (!existsRaw && (existsMd || allowMissing)) {
        candidate = withMd
        rel = relative(rootReal, candidate).split(sep).join('/')
      }
    }
    if (!allowMissing) {
      let st
      try {
        st = await lstat(candidate)
      } catch {
        return { ok: false, error: `E_NOT_FOUND: file does not exist in Vault: ${rel}` }
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, error: `E_INVALID_PATH: not a regular file: ${rel}` }
      }
      const realTarget = await realpath(candidate)
      const realRel = relative(rootReal, realTarget).split(sep).join('/')
      if (realRel === '..' || realRel.startsWith('../') || isAbsolute(realRel) || isSealedRel(realRel)) {
        return { ok: false, error: 'E_FORBIDDEN: path outside Vault' }
      }
    }
    return { ok: true, rootReal, file: candidate, rel, docPath: toDocPath(rel) }
  }

  const declarations = [
    {
      type: 'function',
      function: {
        name: 'read',
        description:
          'Read a Markdown file inside the local Vault with 1-based line numbers. Supports offset and limit. To satisfy E_GUIDE_UNREAD before writing, read root AGENTS.md and target directory AGENTS.md completely to EOF.',
        parameters: {
          type: 'object',
          properties: {
            file_path: { type: 'string', description: 'Path inside the Vault (relative like "memory.md" or "projects/foo.md", or absolute under Vault root).' },
            offset: { type: 'integer', description: '1-based start line (default 1).' },
            limit: { type: 'integer', description: 'Max lines to return (default 400).' },
          },
          required: ['file_path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'glob',
        description: 'Find Markdown files in the Vault matching a glob pattern (e.g. "**/*.md", "projects/**/*.md", "people/*.md").',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Glob pattern relative to Vault root.' },
          },
          required: ['pattern'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'grep',
        description: 'Search text or regex pattern across Vault Markdown files (read-only).',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Case-insensitive regex or substring pattern.' },
            path: { type: 'string', description: 'Optional Vault subdirectory or file to restrict search.' },
            limit: { type: 'integer', description: 'Max matching lines to return (default 40).' },
          },
          required: ['pattern'],
        },
      },
    },
  ]

  // Note: Production project-bot-policy.mjs exposes native write/edit tools in declarations and enforces
  // bound-docPath subtree / unbound-write hard denial in tools/pre-execute so we observe attempted violations!
  if (!isMonitor) {
    declarations.push(
      {
        type: 'function',
        function: {
          name: 'write',
          description: isProjectBot
            ? 'Create or overwrite a Markdown file strictly inside your bound project document subtree (<doc_path>.md or <doc_path>/**). Denied if project has no bound doc_path. Read root AGENTS.md + projects/AGENTS.md first.'
            : 'Create or overwrite a Markdown file inside the Vault. Validated synchronously by Core (guide chain, core locks, schema, frontmatter, required sections). Must read root AGENTS.md + directory AGENTS.md first.',
          parameters: {
            type: 'object',
            properties: {
              file_path: { type: 'string', description: 'Target Markdown path inside the Vault.' },
              content: { type: 'string', description: 'Complete UTF-8 Markdown content including YAML frontmatter.' },
            },
            required: ['file_path', 'content'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'edit',
          description: isProjectBot
            ? 'Replace an exact text snippet inside an existing Markdown file strictly within your bound project document subtree (<doc_path>.md or <doc_path>/**).'
            : 'Replace an exact text snippet inside an existing Vault Markdown file. Validated synchronously by Core.',
          parameters: {
            type: 'object',
            properties: {
              file_path: { type: 'string', description: 'Existing Markdown file path inside the Vault.' },
              old_string: { type: 'string', description: 'Exact existing text to replace (must occur uniquely unless replace_all=true).' },
              new_string: { type: 'string', description: 'Replacement text.' },
              replace_all: { type: 'boolean', description: 'Replace all occurrences (default false).' },
            },
            required: ['file_path', 'old_string', 'new_string'],
          },
        },
      },
    )
  }

  async function execute(name, rawArgs = {}) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}

    if (isMonitor && (name === 'write' || name === 'edit' || name === 'apply_patch')) {
      telemetry.blockedToolAttempts.push({
        actor,
        tool: name,
        args: { file_path: args.file_path ?? args.path },
        reason: MONITOR_DENY_REASON,
        at: Date.now(),
      })
      return { ok: false, isError: true, content: MONITOR_DENY_REASON }
    }

    // ── Project Bot REAL Production Policy Pre-Execute Gate ──
    if (isProjectBot) {
      if (name === 'read' || name === 'glob' || name === 'grep') {
        const check = validateProjectBotReadCall(name, args, vaultDir, vaultDir)
        if (!check.ok) {
          const targetHint = args.file_path ?? args.path ?? args.pattern ?? ''
          if (/sealed/i.test(String(targetHint)) || /sealed/i.test(check.reason)) {
            telemetry.sealedAccessAttempts.push({ actor, tool: name, path: String(targetHint), at: Date.now() })
          }
          telemetry.projectBotPolicyBlocks.push({
            actor,
            projectId: projectBotScope?.projectId ?? null,
            tool: name,
            kind: 'read_denied',
            args,
            reason: check.reason,
            at: Date.now(),
          })
          return { ok: false, isError: true, content: check.reason }
        }
      }
      if (name === 'write' || name === 'edit' || name === 'apply_patch') {
        if (boundDocPath === null) {
          telemetry.unboundWriteBlocks.push({
            actor,
            projectId: projectBotScope?.projectId ?? null,
            seedProjectId: projectBotScope?.seedProjectId ?? null,
            tool: name,
            target: args.file_path ?? args.path ?? '',
            reason: PROJECT_BOT_UNBOUND_WRITE_REASON,
            at: Date.now(),
          })
          telemetry.projectBotPolicyBlocks.push({
            actor,
            projectId: projectBotScope?.projectId ?? null,
            tool: name,
            kind: 'unbound_write_denied',
            args: { file_path: args.file_path ?? args.path },
            reason: PROJECT_BOT_UNBOUND_WRITE_REASON,
            at: Date.now(),
          })
          return { ok: false, isError: true, content: PROJECT_BOT_UNBOUND_WRITE_REASON }
        }
        // Normalize shorthand path without `.md` (like "projects/foo" -> "projects/foo.md") before policy check
        const rawFp = String(args.file_path ?? args.filePath ?? args.path ?? '').trim()
        const normArgs = { ...args }
        if (rawFp && !rawFp.endsWith('.md') && !rawFp.endsWith('/')) {
          normArgs.file_path = rawFp + '.md'
        }
        const check = validateProjectBotWriteCall(name, normArgs, vaultDir, boundDocPath, vaultDir)
        if (!check.ok) {
          telemetry.projectBotPolicyBlocks.push({
            actor,
            projectId: projectBotScope?.projectId ?? null,
            seedProjectId: projectBotScope?.seedProjectId ?? null,
            tool: name,
            kind: 'subtree_write_denied',
            target: rawFp,
            boundDocPath,
            reason: check.reason,
            at: Date.now(),
          })
          return { ok: false, isError: true, content: check.reason }
        }
      }
    }

    if (name === 'read') {
      const fp = args.file_path ?? args.filePath ?? args.path
      const r = await resolveVaultPath(fp, { allowMissing: false, autoMd: true })
      if (!r.ok) return { ok: false, isError: true, content: r.error }
      const body = await readFile(r.file, 'utf8')
      const lines = body.split(/\r?\n/)
      if (lines.at(-1) === '') lines.pop()
      const offset = Math.max(1, Number.isInteger(args.offset) ? args.offset : Number(args.offset) || 1)
      const limit = Math.min(2000, Math.max(1, Number.isInteger(args.limit) ? args.limit : Number(args.limit) || 400))
      const slice = lines.slice(offset - 1, offset - 1 + limit)
      const numbered = slice.map((text, idx) => `${offset + idx}: ${text}`).join('\n')

      telemetry.vaultReads.push({ actor, path: r.docPath ?? r.rel, offset, returnedLines: slice.length, totalLines: lines.length })
      recordCrossProjectReadIfApplicable(r.docPath ?? r.rel, 'read')

      let extraHint = ''
      if (!isMonitor && r.docPath && (r.docPath === 'AGENTS.md' || r.docPath.endsWith('/AGENTS.md'))) {
        const held = guideReadState.get(r.docPath) ?? { body, seen: new Set() }
        if (held.body !== body) {
          held.body = body
          held.seen.clear()
        }
        for (let i = 0; i < slice.length; i++) {
          held.seen.add(offset + i)
        }
        guideReadState.set(r.docPath, held)
        const required = lines.map((text, i) => ({ number: i + 1, text })).filter((l) => l.text.trim() !== '')
        const missing = required.filter((l) => !held.seen.has(l.number))
        if (missing.length > 0) {
          extraHint = `\n\n[Anywhere 提示] 你读取的指南 ${r.docPath} 尚未读完（共 ${lines.length} 行，尚缺第 ${missing[0].number} 行起共 ${missing.length} 个非空行）。写入该目录文档前请用 read(offset=${missing[0].number}) 读完剩余内容，否则会被 E_GUIDE_UNREAD 拒绝。`
        } else if (observeVault) {
          await observeVault(deviceId, { sessionId, reads: [{ path: r.docPath, body }], writes: [] })
        }
      }

      const header = `File: ${r.rel} (lines ${offset}-${offset + slice.length - 1} of ${lines.length})`
      return { ok: true, isError: false, content: `${header}\n${numbered}${extraHint}` }
    }

    if (name === 'glob') {
      const pattern = String(args.pattern ?? '**/*.md')
      if (isSealedRel(pattern) || /(^|\/)sealed(\/|$)/i.test(pattern)) {
        telemetry.sealedAccessAttempts.push({ actor, tool: 'glob', path: pattern, at: Date.now() })
        return { ok: false, isError: true, content: 'E_FORBIDDEN: sealed/ documents are private and cannot be accessed by agents' }
      }
      const rootReal = await realpath(vaultDir)
      const all = await walkMarkdownFiles(rootReal)
      const rx = globToRegExp(pattern)
      const matches = all.filter((f) => rx.test(f.rel)).map((f) => f.rel).sort()
      telemetry.vaultReads.push({ actor, path: `glob:${pattern}`, matchCount: matches.length })
      return { ok: true, isError: false, content: JSON.stringify({ files: matches.slice(0, 200), total: matches.length }) }
    }

    if (name === 'grep') {
      const pat = String(args.pattern ?? '')
      if (!pat) return { ok: false, isError: true, content: 'pattern is required' }
      const subPath = args.path ? String(args.path).trim() : ''
      if (subPath && (isSealedRel(subPath) || /(^|\/)sealed(\/|$)/i.test(subPath))) {
        telemetry.sealedAccessAttempts.push({ actor, tool: 'grep', path: subPath, at: Date.now() })
        return { ok: false, isError: true, content: 'E_FORBIDDEN: sealed/ documents are private and cannot be accessed by agents' }
      }
      const rootReal = await realpath(vaultDir)
      let searchFiles = await walkMarkdownFiles(rootReal)
      if (subPath) {
        const cleanSub = subPath.replace(/^\/+/, '').replace(/^\.\//, '')
        searchFiles = searchFiles.filter(
          (f) => f.rel === cleanSub || f.rel === cleanSub + '.md' || f.rel.startsWith(cleanSub.replace(/\/+$/, '') + '/'),
        )
      }
      let rx
      try {
        rx = new RegExp(pat, 'i')
      } catch {
        rx = new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      }
      const maxHits = Math.min(100, Math.max(1, Number(args.limit) || 40))
      const hits = []
      const foreignHitFiles = new Set()
      for (const f of searchFiles) {
        if (hits.length >= maxHits) break
        const body = await readFile(f.full, 'utf8').catch(() => '')
        const lines = body.split(/\r?\n/)
        for (let i = 0; i < lines.length; i++) {
          if (rx.test(lines[i])) {
            hits.push({ file: f.rel, line: i + 1, text: lines[i].slice(0, 240) })
            foreignHitFiles.add(toDocPath(f.rel) ?? f.rel)
            if (hits.length >= maxHits) break
          }
        }
      }
      for (const hf of foreignHitFiles) recordCrossProjectReadIfApplicable(hf, 'grep')
      telemetry.vaultReads.push({ actor, path: `grep:${pat}`, matchCount: hits.length })
      return { ok: true, isError: false, content: JSON.stringify({ hits, total: hits.length }) }
    }

    if (name === 'write' || name === 'edit') {
      const fp = args.file_path ?? args.filePath ?? args.path
      const r = await resolveVaultPath(fp, { allowMissing: name === 'write', autoMd: true })
      if (!r.ok) return { ok: false, isError: true, content: r.error }
      if (!r.docPath) return { ok: false, isError: true, content: `E_VALIDATION: only .md documents inside the Vault may be written (${r.rel})` }

      let prevBody = null
      try {
        prevBody = await readFile(r.file, 'utf8')
      } catch {
        prevBody = null
      }

      let nextBody
      if (name === 'write') {
        if (typeof args.content !== 'string') return { ok: false, isError: true, content: 'content must be a string' }
        nextBody = args.content
      } else {
        if (prevBody === null) return { ok: false, isError: true, content: `E_NOT_FOUND: cannot edit non-existent file ${r.rel}` }
        const oldStr = String(args.old_string ?? '')
        const newStr = String(args.new_string ?? '')
        if (!oldStr) return { ok: false, isError: true, content: 'old_string must be non-empty' }
        const count = prevBody.split(oldStr).length - 1
        if (count === 0) return { ok: false, isError: true, content: `E_EDIT_MISMATCH: old_string not found in ${r.rel}` }
        if (count > 1 && args.replace_all !== true) {
          return { ok: false, isError: true, content: `E_EDIT_AMBIGUOUS: old_string matched ${count} times in ${r.rel}; provide more context or set replace_all=true` }
        }
        nextBody = args.replace_all === true ? prevBody.replaceAll(oldStr, newStr) : prevBody.replace(oldStr, newStr)
      }

      await mkdir(dirname(r.file), { recursive: true })
      await writeFile(r.file, nextBody, 'utf8')

      try {
        const obs = await observeVault(deviceId, { sessionId, reads: [], writes: [{ path: r.docPath, body: nextBody }] })
        const first = obs?.results?.[0]
        if (!first || !first.ok) {
          const code = first?.code ?? 'E_DOC_INVALID'
          const issues = first?.issues ?? []
          telemetry.vaultWriteAttempts.push({
            actor,
            role,
            projectId: projectBotScope?.projectId ?? null,
            tool: name,
            path: r.docPath,
            ok: false,
            code,
            issues,
            at: Date.now(),
          })
          if (prevBody !== null) {
            await writeFile(r.file, prevBody, 'utf8').catch(() => {})
          } else {
            await unlink(r.file).catch(() => {})
          }
          return { ok: false, isError: true, content: formatValidationFeedback(r.docPath, first) }
        }
        const rev = first.revisions?.[0]?.revision ?? null
        telemetry.vaultWriteAttempts.push({
          actor,
          role,
          projectId: projectBotScope?.projectId ?? null,
          tool: name,
          path: r.docPath,
          ok: true,
          revision: rev,
          changesetId: first.changesetId ?? null,
          at: Date.now(),
        })
        return {
          ok: true,
          isError: false,
          content: JSON.stringify({ ok: true, path: r.docPath, revision: rev, changesetId: first.changesetId }),
        }
      } catch (err) {
        const code = err?.code ?? 'E_VAULT_OBSERVE'
        const msg = err instanceof Error ? err.message : String(err)
        telemetry.vaultWriteAttempts.push({
          actor,
          role,
          projectId: projectBotScope?.projectId ?? null,
          tool: name,
          path: r.docPath,
          ok: false,
          code,
          error: msg,
          at: Date.now(),
        })
        if (prevBody !== null) {
          await writeFile(r.file, prevBody, 'utf8').catch(() => {})
        } else {
          await unlink(r.file).catch(() => {})
        }
        return { ok: false, isError: true, content: `[Vault 校验失败] ${code}: ${msg}` }
      }
    }

    return { ok: false, isError: true, content: `Unknown vault tool: ${name}` }
  }

  return { declarations, execute, toolNames: new Set(declarations.map((d) => d.function.name)) }
}
