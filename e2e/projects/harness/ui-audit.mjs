import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
}

export function resolveBrowserManifest() {
  return (
    process.env.AA_BROWSER_TOOLS_MANIFEST ||
    fileURLToPath(new URL('../../../node_modules/playwright-core/package.json', import.meta.url))
  )
}

export function resolveChromeBinary(executablePath) {
  const manifest = resolveBrowserManifest()
  assert.ok(existsSync(manifest), `Missing playwright-core manifest at ${manifest}`)
  const { chromium } = createRequire(manifest)('playwright-core')

  const defaultMacChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const pwPath = (() => {
    try {
      const p = chromium.executablePath()
      return p && existsSync(p) ? p : undefined
    } catch {
      return undefined
    }
  })()

  const resolvedBin =
    executablePath ??
    process.env.AA_CHROME_BIN ??
    pwPath ??
    (existsSync(defaultMacChrome) ? defaultMacChrome : undefined)

  return { chromium, resolvedBin }
}

export async function startWebProxy(corePort, cleanup, opts = {}) {
  const distDir = opts.distDir ?? fileURLToPath(new URL('../../../web/dist', import.meta.url))
  assert.ok(existsSync(join(distDir, 'index.html')), `Missing web dist at ${distDir}`)

  let proxyPort = 0
  const server = createServer((req, res) => {
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (urlObj.pathname.startsWith('/api/') || urlObj.pathname === '/healthz') {
      const upstream = httpRequest(
        {
          hostname: '127.0.0.1',
          port: corePort,
          path: req.url,
          method: req.method,
          headers: {
            ...req.headers,
            host: `127.0.0.1:${corePort}`,
            'x-forwarded-host': req.headers.host ?? `127.0.0.1:${proxyPort}`,
            'x-forwarded-proto': 'http',
          },
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
          upstreamRes.pipe(res)
        },
      )
      upstream.on('error', () => res.destroy())
      res.on('close', () => upstream.destroy())
      req.pipe(upstream)
      return
    }

    const relPath = urlObj.pathname === '/' ? 'index.html' : urlObj.pathname.replace(/^\/+/, '')
    const resolved = resolve(distDir, relPath)
    if (!resolved.startsWith(distDir + '/') && resolved !== distDir) {
      res.writeHead(403)
      res.end('Forbidden')
      return
    }
    try {
      const buf = readFileSync(resolved)
      res.writeHead(200, { 'content-type': MIME_TYPES[extname(resolved)] ?? 'application/octet-stream' })
      res.end(buf)
    } catch {
      res.writeHead(404)
      res.end('Not found')
    }
  })

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  proxyPort = server.address().port
  const url = `http://127.0.0.1:${proxyPort}`

  const close = async () => {
    server.closeAllConnections?.()
    await new Promise((resolveClose) => server.close(resolveClose))
  }
  cleanup?.register?.(close)

  return { server, port: proxyPort, url, close }
}

export async function launchBrowser(cleanup, { root, executablePath } = {}) {
  let ownedRoot = null
  const workRoot = root ?? (ownedRoot = realpathSync(mkdtempSync(join(tmpdir(), 'aa-projects-browser-'))))
  const { chromium, resolvedBin } = resolveChromeBinary(executablePath)

  const browser = await chromium.launch({
    ...(resolvedBin ? { executablePath: resolvedBin } : {}),
    headless: true,
    args: ['--no-proxy-server'],
    env: {
      PATH: process.env.PATH ?? '',
      HOME: workRoot,
      TMPDIR: workRoot,
    },
  })

  const close = async () => {
    try {
      await browser.close().catch(() => {})
    } finally {
      if (ownedRoot) rmSync(ownedRoot, { recursive: true, force: true })
    }
  }
  cleanup?.register?.(close)
  return browser
}

export async function openSeededPage(browser, webUrl, token, cleanup, opts = {}) {
  const viewport = opts.viewport ?? (opts.phone ? { width: 390, height: 844 } : { width: 1440, height: 900 })
  const phone = opts.phone ?? viewport.width < 720
  const lang = opts.lang ?? 'zh'
  const theme = opts.theme ?? 'light'
  const reducedMotion = opts.reducedMotion ?? 'reduce'
  const hash = opts.hash ?? ''
  const path = opts.path ?? '/'

  const context = await browser.newContext({
    viewport,
    reducedMotion,
    isMobile: phone,
    hasTouch: phone,
    ...(phone ? { deviceScaleFactor: 2 } : {}),
  })

  await context.addInitScript(
    ({ tok, lng, thm }) => {
      if (tok) {
        localStorage.setItem('aa.hub', JSON.stringify({ url: location.origin, token: tok }))
      }
      localStorage.setItem(
        'aa.settings.v1',
        JSON.stringify({ onboardingDone: true, packApplied: true, lang: lng, theme: thm }),
      )
      localStorage.setItem('aa.lang', lng)
      localStorage.setItem('aa.theme', thm)
    },
    { tok: token, lng: lang, thm: theme },
  )

  const page = await context.newPage()
  const pageErrors = []
  const consoleErrors = []
  const cspErrors = []

  page.on('pageerror', (err) => pageErrors.push(err?.message ?? String(err)))
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text()
      if (/content security policy|csp/i.test(txt)) cspErrors.push(txt)
      else consoleErrors.push(txt)
    }
  })

  if (opts.navigate !== false) {
    const sep = path.includes('?') ? '&' : '?'
    const target = opts.url ?? `${webUrl}${path}${sep}lang=${encodeURIComponent(lang)}&theme=${encodeURIComponent(theme)}${hash}`
    await page.goto(target, { waitUntil: 'domcontentloaded' })
    if (opts.waitForMain !== false) {
      await page.waitForSelector('#main', { timeout: opts.timeoutMs ?? 15_000 })
      await page.waitForTimeout(opts.settleMs ?? 300)
    }
  }

  const close = async () => {
    await context.close().catch(() => {})
  }
  cleanup?.register?.(close)

  return {
    browser,
    context,
    page,
    viewport,
    phone,
    lang,
    theme,
    pageErrors,
    consoleErrors,
    cspErrors,
    close,
  }
}

export function assertNoPageErrors(pageWrap, label = 'browser page') {
  assert.equal(pageWrap.pageErrors.length, 0, `${label} pageErrors: ${JSON.stringify(pageWrap.pageErrors)}`)
  assert.equal(pageWrap.consoleErrors.length, 0, `${label} consoleErrors: ${JSON.stringify(pageWrap.consoleErrors)}`)
  assert.equal(pageWrap.cspErrors.length, 0, `${label} cspErrors: ${JSON.stringify(pageWrap.cspErrors)}`)
}

export async function auditNoiseBudget(page, { maxBoxes = 20, maxAccent = 6, maxStatusDots = 10 } = {}) {
  const m = await page.evaluate(() => {
    const parse = (s) => {
      const x = s.match(/rgba?\(([^)]+)\)/)
      if (!x) return null
      const p = x[1].split(/[ ,\/]+/).filter(Boolean).map(Number)
      return { c: p.slice(0, 3), a: p[3] ?? 1 }
    }
    const pageBg = parse(getComputedStyle(document.body).backgroundColor)?.c ?? [255, 255, 255]
    const same = (c) =>
      c && Math.abs(c[0] - pageBg[0]) + Math.abs(c[1] - pageBg[1]) + Math.abs(c[2] - pageBg[2]) < 6

    const out = { boxes: 0, tinted: 0, accent: 0, bordered: 0, small: 0, statusDots: 0, kinds: {} }
    for (const el of document.querySelectorAll('body *')) {
      const b = el.getBoundingClientRect()
      if (b.bottom < 0 || b.top > innerHeight || b.right < 0 || b.left > innerWidth) continue
      const s = getComputedStyle(el)
      if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') continue

      const bg = parse(s.backgroundColor)
      // Count tiny circular status dots separately from structural boxes
      const isDotClass = el.classList?.contains('status-dot') || el.classList?.contains('dot') || el.hasAttribute('data-status-dot')
      const isTinyDot =
        (isDotClass || (b.width > 0 && b.width <= 12 && b.height > 0 && b.height <= 12 && parseFloat(s.borderRadius) >= 4)) &&
        bg && bg.a > 0.2 && !same(bg.c)
      if (isTinyDot && b.width <= 12 && b.height <= 12) {
        out.statusDots++
      }

      if (b.width < 8 || b.height < 8) continue
      const tinted = bg && bg.a > 0.05 && !same(bg.c)
      const bw = ['Top', 'Right', 'Bottom', 'Left'].filter(
        (k) => parseFloat(s[`border${k}Width`]) > 0 && s[`border${k}Style`] !== 'none',
      ).length
      const bordered = bw >= 3
      if (!tinted && !bordered) continue
      out.boxes++
      if (tinted) out.tinted++
      if (bordered) out.bordered++
      if (bordered && b.height < 30) out.small++
      if (tinted && bg.c[2] > bg.c[1] + 12) out.accent++
      const k =
        (el.className && typeof el.className === 'string' ? el.className.split(' ')[0] : el.tagName.toLowerCase()) ||
        el.tagName
      out.kinds[k] = (out.kinds[k] || 0) + 1
    }
    return out
  })

  assert.ok(m.boxes <= maxBoxes, `Noise budget exceeded: boxes=${m.boxes} > ${maxBoxes} (kinds=${JSON.stringify(m.kinds)})`)
  assert.ok(m.accent <= maxAccent, `Noise budget exceeded: accent=${m.accent} > ${maxAccent}`)
  assert.ok(m.statusDots <= maxStatusDots, `Noise budget exceeded: statusDots=${m.statusDots} > ${maxStatusDots}`)
  return m
}

export async function auditHorizontalOverflow(page) {
  const issues = await page.evaluate(() => {
    const errors = []
    const vis = (el) => {
      const s = getComputedStyle(el)
      const b = el.getBoundingClientRect()
      return s.visibility !== 'hidden' && s.display !== 'none' && b.width > 0 && b.height > 0 && s.opacity !== '0'
    }
    const labelOf = (el) =>
      (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40)

    const doc = document.documentElement
    if (doc.scrollWidth > doc.clientWidth + 1) {
      errors.push(`horizontal overflow: page scrollWidth ${doc.scrollWidth} > ${doc.clientWidth}`)
    }
    document.querySelectorAll('body *').forEach((el) => {
      if (!vis(el)) return
      const b = el.getBoundingClientRect()
      const clipped = (() => {
        let e = el.parentElement
        while (e && e !== document.body) {
          const cs = getComputedStyle(e)
          if (/(hidden|clip|auto|scroll)/.test(cs.overflowX) && e.getBoundingClientRect().right <= window.innerWidth + 1) {
            return true
          }
          e = e.parentElement
        }
        return false
      })()
      if (b.right > window.innerWidth + 1 && !clipped && !el.closest('.pc-diff, pre, .scroll-x, [data-allow-overflow]')) {
        errors.push(
          `element overflows viewport: <${el.tagName.toLowerCase()} class="${(el.className || '').toString().slice(0, 40)}"> "${labelOf(el)}" right=${Math.round(b.right)} > ${window.innerWidth}`,
        )
      }
    })
    return errors
  })
  assert.equal(issues.length, 0, `Horizontal overflow errors: ${issues.join('; ')}`)
  return issues
}

export async function auditMobileTapTargets(page, { minPx = 44, failOnIssue = true } = {}) {
  const issues = await page.evaluate(({ min }) => {
    const errors = []
    const vis = (el) => {
      const s = getComputedStyle(el)
      const b = el.getBoundingClientRect()
      return s.visibility !== 'hidden' && s.display !== 'none' && b.width > 0 && b.height > 0 && s.opacity !== '0'
    }
    const isAriaHidden = (el) =>
      el.getAttribute('aria-hidden') === 'true' || Boolean(el.closest('[aria-hidden="true"]'))
    const labelOf = (el) =>
      (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40)

    const seen = new Set()
    document
      .querySelectorAll(
        'button, a[href], [role="button"], [role="checkbox"], [role="switch"], [role="tab"], input:not([type=hidden]), select, textarea',
      )
      .forEach((el) => {
        if (!vis(el) || isAriaHidden(el) || seen.has(el)) return
        seen.add(el)
        const b = el.getBoundingClientRect()
        const pseudo = getComputedStyle(el, '::before')
        const grow =
          pseudo.content !== 'none' && pseudo.position === 'absolute'
            ? Math.abs(parseFloat(pseudo.top) || 0) * 2
            : 0
        const wEff = b.width + grow
        const hEff = b.height + grow
        if (Math.min(wEff, hEff) < min - 0.5) {
          errors.push(
            `small tap target ${Math.round(b.width)}x${Math.round(b.height)} (<${min}): ${el.tagName.toLowerCase()} "${labelOf(el)}"`,
          )
        }
      })
    return errors
  }, { min: minPx })
  if (failOnIssue) {
    assert.equal(issues.length, 0, `Mobile tap target errors: ${issues.join('; ')}`)
  }
  return issues
}

export async function auditAccessibleNames(page) {
  const issues = await page.evaluate(() => {
    const errors = []
    const vis = (el) => {
      const s = getComputedStyle(el)
      const b = el.getBoundingClientRect()
      return s.visibility !== 'hidden' && s.display !== 'none' && b.width > 0 && b.height > 0 && s.opacity !== '0'
    }
    const isAriaHidden = (el) =>
      el.getAttribute('aria-hidden') === 'true' || Boolean(el.closest('[aria-hidden="true"]'))
    document.querySelectorAll('button, a[href], [role="button"], [role="tab"]').forEach((el) => {
      if (!vis(el) || isAriaHidden(el)) return
      if (!(el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent.trim())) {
        errors.push(`unnamed control: <${el.tagName.toLowerCase()} class="${(el.className || '').toString().slice(0, 40)}">`)
      }
    })
    document.querySelectorAll('input:not([type=hidden]), textarea, select').forEach((el) => {
      if (!vis(el) || isAriaHidden(el)) return
      const hasLabel =
        el.getAttribute('aria-label') ||
        (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) ||
        el.closest('label')
      if (!hasLabel) {
        errors.push(
          `input without label: ${el.tagName.toLowerCase()} placeholder="${el.getAttribute('placeholder') || ''}"`,
        )
      }
    })
    return errors
  })
  assert.equal(issues.length, 0, `Accessible name errors: ${issues.join('; ')}`)
  return issues
}

export async function auditThemeAndI18n(page, { theme, lang }) {
  const res = await page.evaluate(({ expectedTheme, expectedLang }) => {
    const issues = []
    const actualTheme = document.documentElement.dataset.theme
    if (expectedTheme && actualTheme !== expectedTheme) {
      issues.push(`expected data-theme=${expectedTheme}, got ${actualTheme}`)
    }
    const actualLang = document.documentElement.lang || ''
    if (expectedLang === 'zh' && !/^zh/i.test(actualLang)) {
      issues.push(`expected zh lang attribute, got ${actualLang}`)
    } else if (expectedLang === 'en' && !/^en/i.test(actualLang)) {
      issues.push(`expected en lang attribute, got ${actualLang}`)
    }
    const vis = (el) => {
      const s = getComputedStyle(el)
      const b = el.getBoundingClientRect()
      return s.visibility !== 'hidden' && s.display !== 'none' && b.width > 0 && b.height > 0 && s.opacity !== '0'
    }
    document.querySelectorAll('#main .card').forEach((c, idx) => {
      const primaryCount = [...c.querySelectorAll(':scope .btn-primary')].filter(vis).length
      if (primaryCount > 1) {
        issues.push(`card[${idx}] has ${primaryCount} visible .btn-primary (max 1)`)
      }
    })
    const mainText = document.querySelector('#main')?.innerText ?? ''
    if (/\b(?:projects|chat|inspector|today|inbox)\.[a-z0-9_.]+\b/i.test(mainText)) {
      issues.push(`possible leaked raw i18n key in #main`)
    }
    return { actualTheme, actualLang, issues }
  }, { expectedTheme: theme, expectedLang: lang })

  assert.equal(res.issues.length, 0, `Theme/i18n audit failed: ${res.issues.join('; ')}`)
  return res
}

export async function auditDesignChecklist(
  pageWrap,
  { phone, theme, lang, maxBoxes = 20, maxAccent = 6, maxStatusDots = 10, checkNoise = false } = {},
) {
  assertNoPageErrors(pageWrap)
  await auditHorizontalOverflow(pageWrap.page)
  await auditAccessibleNames(pageWrap.page)
  await auditThemeAndI18n(pageWrap.page, {
    theme: theme ?? pageWrap.theme,
    lang: lang ?? pageWrap.lang,
  })
  if (phone ?? pageWrap.phone) {
    await auditMobileTapTargets(pageWrap.page)
  }
  if (checkNoise) {
    await auditNoiseBudget(pageWrap.page, { maxBoxes, maxAccent, maxStatusDots })
  }
}
