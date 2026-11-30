#!/usr/bin/env node
/**
 * Pure-Node ripgrep-compatible fallback CLI for DSH (`@deepseek-ai/dsh-tool-fs-search` `glob` / `grep`
 * and workspace file search) when neither `@vscode/ripgrep-<platform>-<arch>` nor system `rg` is available
 * (for example, a Chief runtime payload built on macOS and extracted on Linux without Linux optionalDependencies).
 *
 * Implements the exact ripgrep CLI surface used by DSH:
 *   - `--files`, `--null`/`-0`, `--json`, `--no-config`, `--no-ignore`, `--hidden`
 *   - `--glob=<pattern>` / `-g <pattern>` (ordered positive/negative globs, last match wins, `{a,b}` braces, `**`)
 *   - `--sort=modified` / `--sortr=modified`
 *   - `--regexp=<re>` / `-e <re>`, `--ignore-case` / `-i`, `--fixed-strings` / `-F`
 *   - `--` separator and explicit file/directory paths
 *   - Exit codes: 0 (matches), 1 (no matches), 2 (invalid regex/glob or inaccessible target)
 */
import { lstatSync, opendirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_GREP_FILE_BYTES = 16 * 1024 * 1024
const DEFAULT_IGNORE_DIRS = new Set(['.git', '.svn', '.hg', '.bzr', '.jj', '.sl'])

/** Expand top-level and nested `{a,b}` brace alternations up to a safe branch cap. */
function expandBraces(pattern, maxBranches = 64) {
  let list = [pattern]
  for (;;) {
    let changed = false
    const next = []
    for (const item of list) {
      const stack = []
      let open = -1
      let close = -1
      let parts = null
      for (let i = 0; i < item.length; i++) {
        if (item[i] === '\\') {
          i++
          continue
        }
        if (item[i] === '{') stack.push(i)
        else if (item[i] === '}' && stack.length > 0) {
          const start = stack.pop()
          const body = item.slice(start + 1, i)
          const alts = []
          let depth = 0
          let segStart = 0
          for (let j = 0; j < body.length; j++) {
            if (body[j] === '\\') { j++; continue }
            if (body[j] === '{') depth++
            else if (body[j] === '}' && depth > 0) depth--
            else if (body[j] === ',' && depth === 0) {
              alts.push(body.slice(segStart, j))
              segStart = j + 1
            }
          }
          alts.push(body.slice(segStart))
          if (alts.length > 1) {
            open = start
            close = i
            parts = alts
            break
          }
        }
      }
      if (open === -1 || close === -1 || !parts) {
        next.push(item)
        continue
      }
      changed = true
      const pre = item.slice(0, open)
      const suf = item.slice(close + 1)
      for (const p of parts) {
        next.push(pre + p + suf)
        if (next.length > maxBranches) return list
      }
    }
    list = next
    if (!changed) return list
  }
}

function escapeRegexChar(ch) {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function globBranchToRegexSource(raw) {
  let pat = raw.replace(/\\/g, '/')
  if (pat.startsWith('/')) pat = pat.slice(1)
  if (pat.startsWith('./')) pat = pat.slice(2)
  const dirOnly = pat.endsWith('/')
  if (dirOnly) pat = pat.slice(0, -1)
  const anchored = pat.includes('/')
  let src = anchored ? '^' : '(?:^|/)'
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i]
    if (ch === '*') {
      if (pat[i + 1] === '*') {
        if (pat[i + 2] === '/') {
          src += '(?:.*/)?'
          i += 2
        } else {
          src += '.*'
          i += 1
        }
      } else {
        src += '[^/]*'
      }
    } else if (ch === '?') {
      src += '[^/]'
    } else if (ch === '[') {
      let end = i + 1
      if (end < pat.length && (pat[end] === '!' || pat[end] === '^')) end++
      if (end < pat.length && pat[end] === ']') end++
      while (end < pat.length && pat[end] !== ']') end++
      if (end < pat.length) {
        let cls = pat.slice(i + 1, end)
        if (cls.startsWith('!')) cls = '^' + cls.slice(1)
        src += `[${cls}]`
        i = end
      } else {
        src += '\\['
      }
    } else {
      src += escapeRegexChar(ch)
    }
  }
  src += '$'
  return { src, dirOnly }
}

/** Compile one ripgrep `--glob` rule (`!foo` = negated, trailing `/` = directory-only). */
function compileGlobRule(rawPattern, caseInsensitive = false) {
  let pat = rawPattern
  let negated = false
  if (pat.startsWith('!')) {
    negated = true
    pat = pat.slice(1)
  }
  const branches = expandBraces(pat)
  const regexes = []
  let dirOnly = false
  for (const branch of branches) {
    const compiled = globBranchToRegexSource(branch)
    if (compiled.dirOnly) dirOnly = true
    try {
      regexes.push(new RegExp(compiled.src, caseInsensitive ? 'i' : ''))
    } catch (error) {
      throw new Error(`error parsing glob '${rawPattern}': ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { raw: rawPattern, negated, dirOnly, regexes }
}

function ruleMatches(rule, relPosixPath) {
  for (const re of rule.regexes) {
    if (re.test(relPosixPath)) return true
  }
  return false
}

/** Evaluate ripgrep-ordered glob rules on a candidate file path (last matching rule wins). */
function matchesFileGlobs(rules, relPosixPath) {
  const fileRules = rules.filter((r) => !r.dirOnly)
  if (fileRules.length === 0) return true
  const hasPositive = fileRules.some((r) => !r.negated)
  let included = !hasPositive
  for (const rule of fileRules) {
    if (ruleMatches(rule, relPosixPath)) {
      included = !rule.negated
    }
  }
  return included
}

/** Return true iff an explicit trailing negated rule unconditionally excludes this directory subtree. */
function isDirExcluded(rules, relPosixPath) {
  let excluded = false
  for (const rule of rules) {
    if (ruleMatches(rule, relPosixPath)) {
      excluded = rule.negated
    }
  }
  // Only prune a directory if a negated rule matched it AND no later positive rule can match descendants.
  if (!excluded) return false
  let lastMatchedIdx = -1
  for (let i = 0; i < rules.length; i++) {
    if (ruleMatches(rules[i], relPosixPath)) lastMatchedIdx = i
  }
  if (lastMatchedIdx < 0 || !rules[lastMatchedIdx].negated) return false
  for (let i = lastMatchedIdx + 1; i < rules.length; i++) {
    if (!rules[i].negated) return false
  }
  return true
}

function escapeRegExpLiteral(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compileSearchRegex(patterns, { ignoreCase, fixedStrings }) {
  if (patterns.length === 0) return null
  const sources = []
  let flags = ignoreCase ? 'i' : ''
  for (const raw of patterns) {
    if (fixedStrings) {
      sources.push(escapeRegExpLiteral(raw))
      continue
    }
    let body = raw
    // Translate leading inline ripgrep flags such as `(?i)` / `(?m)` / `(?s)` / `(?im)`.
    const inlineFlag = /^\(\?([ims]+)\)/.exec(body)
    if (inlineFlag) {
      for (const f of inlineFlag[1]) {
        if (!flags.includes(f)) flags += f
      }
      body = body.slice(inlineFlag[0].length)
    }
    sources.push(body)
  }
  const combined = sources.length === 1 ? sources[0] : sources.map((s) => `(?:${s})`).join('|')
  try {
    return new RegExp(combined, flags)
  } catch (error) {
    throw new Error(`regex parse error: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function parseArgv(argv) {
  const opts = {
    filesMode: false,
    jsonMode: false,
    nullSep: false,
    hidden: false,
    noIgnore: false,
    ignoreCase: false,
    fixedStrings: false,
    followSymlinks: false,
    sortMode: null,
    sortReverse: false,
    globs: [],
    regexps: [],
    paths: [],
  }
  let positionalOnly = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (positionalOnly) {
      opts.paths.push(arg)
      continue
    }
    if (arg === '--') {
      positionalOnly = true
      continue
    }
    if (arg === '--no-config' || arg === '--color=never' || arg === '--no-heading' || arg === '--line-number' || arg === '-n') {
      continue
    }
    if (arg === '--files') { opts.filesMode = true; continue }
    if (arg === '--json') { opts.jsonMode = true; continue }
    if (arg === '--null' || arg === '-0') { opts.nullSep = true; continue }
    if (arg === '--hidden' || arg === '-.') { opts.hidden = true; continue }
    if (arg === '--no-ignore' || arg === '--no-ignore-vcs' || arg === '--no-ignore-dot') { opts.noIgnore = true; continue }
    if (arg === '--ignore-case' || arg === '-i') { opts.ignoreCase = true; continue }
    if (arg === '--fixed-strings' || arg === '-F') { opts.fixedStrings = true; continue }
    if (arg === '--follow' || arg === '-L') { opts.followSymlinks = true; continue }
    if (arg.startsWith('--glob=')) { opts.globs.push({ pattern: arg.slice(7), iglob: false }); continue }
    if (arg === '--glob' || arg === '-g') {
      if (i + 1 < argv.length) opts.globs.push({ pattern: argv[++i], iglob: false })
      continue
    }
    if (arg.startsWith('--iglob=')) { opts.globs.push({ pattern: arg.slice(8), iglob: true }); continue }
    if (arg === '--iglob') {
      if (i + 1 < argv.length) opts.globs.push({ pattern: argv[++i], iglob: true })
      continue
    }
    if (arg.startsWith('--regexp=')) { opts.regexps.push(arg.slice(9)); continue }
    if (arg === '--regexp' || arg === '-e') {
      if (i + 1 < argv.length) opts.regexps.push(argv[++i])
      continue
    }
    if (arg.startsWith('--sort=')) { opts.sortMode = arg.slice(7); opts.sortReverse = false; continue }
    if (arg.startsWith('--sortr=')) { opts.sortMode = arg.slice(8); opts.sortReverse = true; continue }
    if (arg.startsWith('-')) {
      // Ignore unknown non-value flags defensively.
      continue
    }
    if (!opts.filesMode && opts.regexps.length === 0) {
      opts.regexps.push(arg)
    } else {
      opts.paths.push(arg)
    }
  }
  return opts
}

function toPosix(p) {
  return sep === '/' ? p : p.split(sep).join('/')
}

function formatDisplayPath(rawTarget, explicitTarget, fullPath, cwd) {
  if (!explicitTarget) {
    const rel = relative(cwd, fullPath)
    return rel || basename(fullPath)
  }
  const absRoot = resolve(cwd, rawTarget)
  if (fullPath === absRoot) return rawTarget
  const rel = relative(absRoot, fullPath)
  if (rawTarget === '.') return rel
  const trimmed = rawTarget.endsWith(sep) || rawTarget.endsWith('/') ? rawTarget.slice(0, -1) : rawTarget
  return trimmed === '' ? `${sep}${rel}` : `${trimmed}${sep}${rel}`
}

function collectFiles(roots, cwd, rules, opts) {
  const results = []
  const explicit = roots.length > 0
  const targets = explicit ? roots : ['.']
  const visitedDirs = new Set()

  for (const rawTarget of targets) {
    const absTarget = resolve(cwd, rawTarget)
    let st
    try {
      st = opts.followSymlinks ? statSync(absTarget) : lstatSync(absTarget)
      if (st.isSymbolicLink()) {
        // Explicit symlink target is followed by ripgrep.
        st = statSync(absTarget)
      }
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : ''
      throw new Error(`${rawTarget}: ${code || (error instanceof Error ? error.message : String(error))}`)
    }
    if (st.isFile()) {
      const relPosix = toPosix(basename(absTarget))
      if (matchesFileGlobs(rules, relPosix)) {
        results.push({
          absPath: absTarget,
          displayPath: formatDisplayPath(rawTarget, explicit, absTarget, cwd),
          mtimeMs: st.mtimeMs,
          size: st.size,
        })
      }
      continue
    }
    if (!st.isDirectory()) continue

    const walk = (dirAbs, relPrefix) => {
      let dirSt
      try {
        dirSt = statSync(dirAbs)
      } catch {
        return
      }
      const key = `${dirSt.dev}:${dirSt.ino}`
      if (visitedDirs.has(key)) return
      visitedDirs.add(key)

      let dir
      try {
        dir = opendirSync(dirAbs)
      } catch {
        return
      }
      try {
        let entry
        while ((entry = dir.readSync()) !== null) {
          const name = entry.name
          if (!opts.hidden && name.startsWith('.')) continue
          const full = join(dirAbs, name)
          const relPosix = relPrefix ? `${relPrefix}/${name}` : name
          let isDir = entry.isDirectory()
          let isFile = entry.isFile()
          let isSym = entry.isSymbolicLink()
          if (isSym && opts.followSymlinks) {
            try {
              const targetSt = statSync(full)
              isDir = targetSt.isDirectory()
              isFile = targetSt.isFile()
            } catch {
              continue
            }
          } else if (isSym) {
            // Ripgrep does not traverse symlinked directories unless --follow is passed.
            continue
          }
          if (isDir) {
            if (!opts.noIgnore && DEFAULT_IGNORE_DIRS.has(name)) continue
            if (isDirExcluded(rules, relPosix)) continue
            walk(full, relPosix)
          } else if (isFile) {
            if (!matchesFileGlobs(rules, relPosix)) continue
            let mtimeMs = 0
            let size = 0
            if (opts.sortMode === 'modified' || !opts.filesMode) {
              try {
                const fst = statSync(full)
                mtimeMs = fst.mtimeMs
                size = fst.size
              } catch {
                continue
              }
            }
            results.push({
              absPath: full,
              displayPath: formatDisplayPath(rawTarget, explicit, full, cwd),
              mtimeMs,
              size,
            })
          }
        }
      } finally {
        dir.closeSync()
      }
    }

    walk(absTarget, '')
  }

  if (opts.sortMode === 'modified') {
    results.sort((a, b) => (opts.sortReverse ? b.mtimeMs - a.mtimeMs : a.mtimeMs - b.mtimeMs) || a.displayPath.localeCompare(b.displayPath))
  }
  return results
}

function isBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 8192)
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

export function runRgFallback(argv, cwd = process.cwd()) {
  const opts = parseArgv(argv)
  const rules = opts.globs.map((g) => compileGlobRule(g.pattern, g.iglob))

  if (opts.filesMode) {
    const files = collectFiles(opts.paths, cwd, rules, opts)
    const sepChar = opts.nullSep ? '\0' : '\n'
    const stdout = files.length === 0 ? '' : files.map((f) => f.displayPath).join(sepChar) + sepChar
    return { exitCode: files.length > 0 ? 0 : 1, stdout, stderr: '' }
  }

  let regex
  try {
    regex = compileSearchRegex(opts.regexps, {
      ignoreCase: opts.ignoreCase,
      fixedStrings: opts.fixedStrings,
    })
  } catch (error) {
    return {
      exitCode: 2,
      stdout: '',
      stderr: `${error instanceof Error ? error.message : String(error)}\n`,
    }
  }
  if (regex === null) {
    return { exitCode: 2, stdout: '', stderr: 'rg-fallback: missing search pattern\n' }
  }

  const files = collectFiles(opts.paths, cwd, rules, opts)
  const outLines = []
  let matchedCount = 0

  for (const file of files) {
    if (file.size > MAX_GREP_FILE_BYTES) continue
    let buf
    try {
      buf = readFileSync(file.absPath)
    } catch {
      continue
    }
    if (isBinaryBuffer(buf)) continue
    const text = buf.toString('utf8')
    const lines = text.split(/\n/)
    // Avoid trailing empty element when file ends with \n
    const lineCount = text.endsWith('\n') ? lines.length - 1 : lines.length
    for (let idx = 0; idx < lineCount; idx++) {
      const rawLine = lines[idx]
      const cleanLine = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      regex.lastIndex = 0
      if (!regex.test(cleanLine)) continue
      matchedCount++
      if (opts.jsonMode) {
        const submatches = []
        const scanFlags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`
        const scanRe = new RegExp(regex.source, scanFlags)
        let m
        while ((m = scanRe.exec(cleanLine)) !== null) {
          const matchedText = m[0]
          const start = Buffer.byteLength(cleanLine.slice(0, m.index), 'utf8')
          const end = start + Buffer.byteLength(matchedText, 'utf8')
          submatches.push({ match: { text: matchedText }, start, end })
          if (matchedText.length === 0) scanRe.lastIndex++
        }
        outLines.push(JSON.stringify({
          type: 'match',
          data: {
            path: { text: file.displayPath },
            lines: { text: `${cleanLine}\n` },
            line_number: idx + 1,
            absolute_offset: 0,
            submatches,
          },
        }))
      } else {
        outLines.push(`${file.displayPath}:${idx + 1}:${cleanLine}`)
      }
    }
  }

  const stdout = outLines.length === 0 ? '' : outLines.join('\n') + '\n'
  return { exitCode: matchedCount > 0 ? 0 : 1, stdout, stderr: '' }
}

// Direct CLI entrypoint when spawned by `attachRipgrepSubprocessFallback`.
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    const res = runRgFallback(process.argv.slice(2), process.cwd())
    if (res.stdout) process.stdout.write(res.stdout)
    if (res.stderr) process.stderr.write(res.stderr)
    process.exit(res.exitCode)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(2)
  }
}
