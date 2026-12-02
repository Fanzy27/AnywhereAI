'use strict'
/**
 * Zero-dependency, XSS-safe Markdown renderer for the AnywhereAI Desktop Pet chat stream.
 *
 * Dual-export (CommonJS for `node:test` + `window.aaPetMarkdown` for `pet.html` sandboxed renderer):
 *  - Escapes ALL raw HTML before/during rendering (zero raw HTML passthrough, strict URL protocol allowlist).
 *  - Supports fenced code blocks (including unclosed streaming fences) with language label & copy button,
 *    headings, GFM tables (horizontally scrollable), ordered/unordered/task nested lists, blockquotes,
 *    horizontal rules, inline code, bold/italic/strikethrough, [links](url), bare URLs, and [[wikilinks]].
 */
;(function (root, factory) {
  const api = factory()
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api
  }
  if (root && typeof root === 'object') {
    root.aaPetMarkdown = api
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const MACHINE_COMMENT_RE = /\s*<!--\s*(?:todo|event|agent|from\s*:\s*project-bot):[\s\S]*?-->/gi

  function escHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]))
  }

  function safeExternalUrl(raw) {
    const trimmed = String(raw || '').trim()
    if (!trimmed || /[\x00-\x1f\s]/.test(trimmed)) return ''
    try {
      const u = new URL(trimmed)
      if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:') {
        return u.href
      }
    } catch { /* invalid URL */ }
    return ''
  }

  function safeDocHash(rawTarget) {
    const clean = String(rawTarget || '').trim().replace(/^\/+/, '').replace(/\.md$/i, '')
    if (!clean || clean.length > 240 || clean.includes('..') || /[\x00-\x1f]/.test(clean)) return ''
    return `#/docs/${encodeURIComponent(clean)}`
  }

  function stripMachineComments(line) {
    return String(line || '').replace(MACHINE_COMMENT_RE, '')
  }

  function renderInline(rawText, opts = {}) {
    const text = stripMachineComments(rawText).replace(/[\uE000\uE001]/g, '')
    if (!text) return ''

    // Protect tokens (inline code, links, wikilinks) with private-use placeholders so subsequent rules
    // (bold/italic/strikethrough/bare-URL) never corrupt code content or URL underscores.
    const slots = []
    const hold = (html) => {
      const idx = slots.length
      slots.push(html)
      return `\uE000${idx}\uE001`
    }

    // 1. Inline code spans (supports double-backtick ``code with ` tick`` and single-backtick `code`)
    let s = text.replace(/``([\s\S]+?)``|`([^`\n]+)`/g, (_m, dbl, sgl) => {
      const inner = dbl !== undefined ? dbl.trim() : sgl
      return hold(`<code class="md-inline-code">${escHtml(inner)}</code>`)
    })

    // 2. Markdown images ![alt](url) -> safe clickable pill (remote <img> is blocked by pet CSP)
    s = s.replace(/!\[([^\]]*)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)/g, (_m, alt, rawUrl) => {
      const label = alt.trim() || 'image'
      const href = safeExternalUrl(rawUrl)
      if (href) {
        return hold(`<a class="md-link" href="${escHtml(href)}" data-ext-url="${escHtml(href)}" rel="noopener noreferrer">🖼 ${escHtml(label)}</a>`)
      }
      return hold(`<span class="md-img-alt">🖼 ${escHtml(label)}</span>`)
    })

    // 3. Markdown links [label](url) (allows balanced parens in URL such as Wikipedia links)
    s = s.replace(/\[([^\]]+)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)/g, (_m, label, rawUrl) => {
      const href = safeExternalUrl(rawUrl)
      const labelHtml = renderInlineBasic(escHtml(label))
      if (!href) return hold(labelHtml)
      return hold(`<a class="md-link" href="${escHtml(href)}" data-ext-url="${escHtml(href)}" rel="noopener noreferrer">${labelHtml}</a>`)
    })

    // 4. AnywhereAI [[wikilinks]] (`[[path]]` or `[[path|label]]`)
    s = s.replace(/\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g, (_m, target, alias) => {
      const hash = safeDocHash(target)
      const label = (alias || target).trim()
      if (!hash) return hold(escHtml(label))
      return hold(`<button type="button" class="md-wikilink" data-nav="${escHtml(hash)}">${escHtml(label)}</button>`)
    })

    // 5. Bare URLs (http:// or https://)
    s = s.replace(/\bhttps?:\/\/[^\s<>"'`\uE000\uE001]+/g, (rawMatch) => {
      let url = rawMatch
      let trail = ''
      // Trim common sentence-ending punctuation while keeping balanced parens inside URLs
      while (url.length > 8) {
        const last = url[url.length - 1]
        if (/[.,;:!?。，；！？）】》"']/.test(last)) {
          trail = last + trail
          url = url.slice(0, -1)
        } else if (last === ')' && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) {
          trail = last + trail
          url = url.slice(0, -1)
        } else {
          break
        }
      }
      const href = safeExternalUrl(url)
      if (!href) return rawMatch
      return hold(`<a class="md-link" href="${escHtml(href)}" data-ext-url="${escHtml(href)}" rel="noopener noreferrer">${escHtml(url)}</a>`) + trail
    })

    // 6. Escape remaining raw HTML, then apply emphasis rules safely on escaped text
    let out = renderInlineBasic(escHtml(s), slots)

    // Restore placeholders (in case nested links held inline code placeholders)
    for (let pass = 0; pass < 3 && out.includes('\uE000'); pass++) {
      out = out.replace(/\uE000(\d+)\uE001/g, (_m, idx) => slots[Number(idx)] ?? '')
    }
    if (opts.streaming) {
      // Strip dangling unclosed `**` at very end while streaming so raw markers don't flash awkwardly
      out = out.replace(/\*\*$/, '')
    }
    return out
  }

  function renderInlineBasic(escaped) {
    let out = escaped
    // Bold + Italic
    out = out.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>')
    // Bold (**text** or __text__ with boundary check)
    out = out.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    out = out.replace(/(^|[\s(（\[「【>])__(.+?)__(?=$|[\s.,;:!?)）\]」】<])/g, '$1<strong>$2</strong>')
    // Strikethrough
    out = out.replace(/~~(.+?)~~/g, '<del>$1</del>')
    // Italic (*text* — avoid matching list bullets or stray spaces; _text_ with word-boundary protection)
    out = out.replace(/(^|[^*\\])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?!\*)/g, '$1<em>$2</em>')
    out = out.replace(/(^|[\s(（\[「【>])_([^\s_](?:[^_\n]*?[^\s_])?)_(?=$|[\s.,;:!?)）\]」】<])/g, '$1<em>$2</em>')
    return out
  }

  function parseFenceOpen(line) {
    const m = /^\s*(`{3,}|~{3,})\s*([^\s`~]*)\s*$/.exec(line)
    if (!m) return null
    return { char: m[1][0], len: m[1].length, lang: (m[2] || '').slice(0, 32) }
  }

  function isFenceClose(line, fence) {
    const re = fence.char === '`'
      ? new RegExp(`^\\s*\`{${fence.len},}\\s*$`)
      : new RegExp(`^\\s*~{${fence.len},}\\s*$`)
    return re.test(line)
  }

  function splitTableRow(line) {
    let s = line.trim()
    if (s.startsWith('|')) s = s.slice(1)
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
    const cells = []
    let cur = ''
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\' && s[i + 1] === '|') {
        cur += '|'
        i++
      } else if (s[i] === '|') {
        cells.push(cur.trim())
        cur = ''
      } else {
        cur += s[i]
      }
    }
    cells.push(cur.trim())
    return cells
  }

  function parseTableAlign(sepLine) {
    if (!sepLine || !sepLine.includes('-')) return null
    const rawCells = splitTableRow(sepLine)
    if (rawCells.length === 0) return null
    const aligns = []
    for (const c of rawCells) {
      if (!/^:?-{2,}:?$/.test(c)) return null
      const left = c.startsWith(':')
      const right = c.endsWith(':')
      aligns.push(left && right ? 'center' : right ? 'right' : left ? 'left' : '')
    }
    return aligns
  }

  const LIST_LINE_RE = /^([ \t]*)([-*+]|\d+[.)])\s+(.*)$/
  const HR_LINE_RE = /^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})\s*$/
  const HEADING_RE = /^\s*(#{1,6})\s+(.+?)\s*#*\s*$/

  function startsSpecialBlock(lines, idx) {
    const line = lines[idx]
    if (line === undefined) return false
    if (!line.trim()) return true
    if (parseFenceOpen(line)) return true
    if (HEADING_RE.test(line)) return true
    if (HR_LINE_RE.test(line)) return true
    if (/^\s*>/.test(line)) return true
    if (LIST_LINE_RE.test(line)) return true
    if (line.includes('|') && idx + 1 < lines.length && parseTableAlign(lines[idx + 1])) return true
    return false
  }

  function renderBlocks(lines, opts, depth = 0) {
    const out = []
    const copyLabel = opts.copyLabel || 'Copy'
    let i = 0

    while (i < lines.length) {
      const line = lines[i]
      if (!line.trim()) {
        i++
        continue
      }

      // 1. Fenced code block (handles unclosed fences cleanly during streaming)
      const fence = parseFenceOpen(line)
      if (fence) {
        i++
        const codeLines = []
        while (i < lines.length && !isFenceClose(lines[i], fence)) {
          codeLines.push(lines[i])
          i++
        }
        if (i < lines.length) i++ // consume closing fence
        const langHtml = fence.lang
          ? `<span class="md-code-lang">${escHtml(fence.lang)}</span>`
          : '<span class="md-code-lang">code</span>'
        out.push(
          `<div class="md-code-block">` +
            `<div class="md-code-head">${langHtml}<button type="button" class="md-code-copy" data-md-copy>${escHtml(copyLabel)}</button></div>` +
            `<pre class="md-pre"><code>${escHtml(codeLines.join('\n'))}</code></pre>` +
          `</div>`,
        )
        continue
      }

      // 2. Heading
      const hm = HEADING_RE.exec(line)
      if (hm) {
        const level = hm[1].length
        out.push(`<h${level} class="md-h md-h${level}">${renderInline(hm[2], opts)}</h${level}>`)
        i++
        continue
      }

      // 3. Horizontal rule
      if (HR_LINE_RE.test(line)) {
        out.push('<hr class="md-hr" />')
        i++
        continue
      }

      // 4. GFM Table
      if (line.includes('|') && i + 1 < lines.length) {
        const aligns = parseTableAlign(lines[i + 1])
        if (aligns) {
          const headCells = splitTableRow(line)
          i += 2
          const bodyRows = []
          while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !parseFenceOpen(lines[i])) {
            bodyRows.push(splitTableRow(lines[i]))
            i++
          }
          const colCount = Math.max(headCells.length, aligns.length)
          const ths = Array.from({ length: colCount }, (_, c) => {
            const al = aligns[c] ? ` style="text-align:${aligns[c]}"` : ''
            return `<th${al}>${renderInline(headCells[c] || '', opts)}</th>`
          }).join('')
          const trs = bodyRows.map((row) => {
            const tds = Array.from({ length: colCount }, (_, c) => {
              const al = aligns[c] ? ` style="text-align:${aligns[c]}"` : ''
              return `<td${al}>${renderInline(row[c] || '', opts)}</td>`
            }).join('')
            return `<tr>${tds}</tr>`
          }).join('')
          out.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${ths}</tr></thead>${trs ? `<tbody>${trs}</tbody>` : ''}</table></div>`)
          continue
        }
      }

      // 5. Blockquote
      if (/^\s*>/.test(line)) {
        const qLines = []
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ''))
          i++
        }
        const inner = depth < 3
          ? renderBlocks(qLines, opts, depth + 1)
          : `<p class="md-p">${qLines.map((l) => renderInline(l, opts)).join('<br />')}</p>`
        out.push(`<blockquote class="md-quote">${inner}</blockquote>`)
        continue
      }

      // 6. Ordered / Unordered / Task List (supports nesting by indent)
      if (LIST_LINE_RE.test(line)) {
        const items = []
        while (i < lines.length) {
          const lm = LIST_LINE_RE.exec(lines[i])
          if (lm) {
            const indent = lm[1].replace(/\t/g, '  ').length
            const ordered = /^\d/.test(lm[2])
            let content = lm[3]
            let task = false
            let checked = false
            const tm = /^\[( |x|X)\]\s+(.*)$/.exec(content)
            if (tm) {
              task = true
              checked = tm[1].toLowerCase() === 'x'
              content = tm[2]
            }
            items.push({ indent, ordered, task, checked, lines: [content] })
            i++
            continue
          }
          // Indented continuation line for previous list item
          if (items.length > 0 && /^[ \t]{2,}\S/.test(lines[i]) && !parseFenceOpen(lines[i])) {
            items[items.length - 1].lines.push(lines[i].trim())
            i++
            continue
          }
          break
        }
        out.push(renderListItems(items, opts))
        continue
      }

      // 7. Paragraph
      const pLines = []
      while (i < lines.length) {
        if (pLines.length > 0 && startsSpecialBlock(lines, i)) break
        const cleaned = stripMachineComments(lines[i])
        if (cleaned.trim()) pLines.push(cleaned)
        i++
        if (i < lines.length && !lines[i].trim()) break
      }
      if (pLines.length > 0) {
        const isLastPara = i >= lines.length
        const pHtml = pLines.map((pl, idx) =>
          renderInline(pl, { ...opts, streaming: opts.streaming && isLastPara && idx === pLines.length - 1 }),
        ).join('<br />')
        out.push(`<p class="md-p">${pHtml}</p>`)
      }
    }

    return out.join('')
  }

  function renderListItems(items, opts) {
    if (!items.length) return ''
    const baseIndent = items[0].indent
    const ordered = items[0].ordered
    const tag = ordered ? 'ol' : 'ul'
    const hasTasks = items.some((it) => it.task && it.indent <= baseIndent + 1)
    let html = `<${tag} class="md-list${ordered ? ' is-ol' : ' is-ul'}${hasTasks ? ' is-task-list' : ''}">`

    let idx = 0
    while (idx < items.length) {
      const cur = items[idx]
      idx++
      const children = []
      while (idx < items.length && items[idx].indent > cur.indent + 1) {
        children.push(items[idx])
        idx++
      }
      const bodyHtml = cur.lines.map((l) => renderInline(l, opts)).join('<br />')
      const subHtml = children.length ? renderListItems(children, opts) : ''
      if (cur.task) {
        html += `<li class="md-li is-task${cur.checked ? ' is-checked' : ''}"><span class="md-task-box" aria-hidden="true">${cur.checked ? '✓' : ''}</span><span class="md-task-text">${bodyHtml}</span>${subHtml}</li>`
      } else {
        html += `<li class="md-li">${bodyHtml}${subHtml}</li>`
      }
    }
    html += `</${tag}>`
    return html
  }

  /**
   * Render Markdown string to sanitized HTML suitable for `.chat-bubble.is-md`.
   */
  function renderMarkdown(markdown, opts = {}) {
    const raw = String(markdown || '').replace(/\r\n?/g, '\n')
    if (!raw.trim()) return ''
    const lines = raw.split('\n')
    return renderBlocks(lines, opts, 0)
  }

  return {
    escHtml,
    safeExternalUrl,
    renderInline,
    renderMarkdown,
  }
})
