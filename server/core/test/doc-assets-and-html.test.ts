import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ADMIN, makeEnv, TestDevice } from './helpers.ts'
import { loadStructure } from '../src/extract/structure.ts'

// Valid 1x1 transparent PNG
const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)
const PNG_ALT = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
)

const GUIDE = '---\ntype: guide\ncreated: 2026-12-01\n---\n# Rules\nRead first.\n'
const SAMPLE_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>AnywhereAI 平台方案</title>
<style>body { background: #fff; font-size: 15px; } .secret-css-selector { color: red; }</style>
</head>
<body>
<h1>平台方案</h1>
<h2 id="s1">架构概览</h2>
<p>这是一份支持图文与交互的 HTML 设计文档，关键检索词：QuantumCanvas2026。</p>
<script>window.__demo = 1</script>
</body>
</html>`

test('document assets: vault disk ingest, relative & Obsidian basename lookup, HTTP upload/mirror/delete, sealed isolation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-doc-assets-'))
  const vault = join(root, 'vault')
  const env = await makeEnv({ AA_VAULT: vault, AA_DATA_DIR: join(root, 'data') })
  try {
    // 1. Place image directly into vault disk (as Chief / user would)
    await mkdir(join(vault, 'notes', 'assets'), { recursive: true })
    await writeFile(join(vault, 'notes', 'assets', 'v3-dark-desktop-chat3.png'), PNG_1X1)

    // On-demand serve BEFORE scan() runs
    const exactRes = await fetch(`${env.base}/api/v1/docs/assets/notes/assets/v3-dark-desktop-chat3.png`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    assert.equal(exactRes.status, 200)
    assert.equal(exactRes.headers.get('content-type'), 'image/png')
    assert.equal(exactRes.headers.get('x-content-type-options'), 'nosniff')
    assert.match(exactRes.headers.get('content-security-policy') ?? '', /default-src 'none'/)
    assert.deepEqual(Buffer.from(await exactRes.arrayBuffer()), PNG_1X1)
    const etag = exactRes.headers.get('etag')
    assert.ok(etag)

    // ETag 304 Not Modified
    const cachedRes = await fetch(`${env.base}/api/v1/docs/assets/notes/assets/v3-dark-desktop-chat3.png`, {
      headers: { authorization: `Bearer ${ADMIN}`, 'if-none-match': etag! },
    })
    assert.equal(cachedRes.status, 304)

    // Scan confirms asset-only directory `notes/assets` is NOT added as an empty document_folders entry
    await env.core.vault!.scan()
    const folders = await env.http('GET', '/api/v1/docs/folders')
    assert.ok(!folders.body.folders.includes('notes/assets'), 'asset-only dir should not clutter document_folders')

    // Doc-relative lookup (`assets/v3-dark-desktop-chat3.png` from `notes/image-test`)
    const relRes = await fetch(`${env.base}/api/v1/docs/assets/assets/v3-dark-desktop-chat3.png?from=${encodeURIComponent('notes/image-test')}`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    assert.equal(relRes.status, 200)
    assert.equal(decodeURIComponent(relRes.headers.get('x-doc-asset-path') ?? ''), 'notes/assets/v3-dark-desktop-chat3.png')

    // Obsidian short basename lookup (`v3-dark-desktop-chat3.png` from `projects/other`)
    const shortRes = await fetch(`${env.base}/api/v1/docs/assets/v3-dark-desktop-chat3.png?from=${encodeURIComponent('projects/other')}`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    assert.equal(shortRes.status, 200)
    assert.equal(decodeURIComponent(shortRes.headers.get('x-doc-asset-path') ?? ''), 'notes/assets/v3-dark-desktop-chat3.png')

    // 2. HTTP upload with X-Doc-Path + X-Asset-Name mirrors to vault disk
    const upRes = await fetch(`${env.base}/api/v1/docs/assets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ADMIN}`,
        'content-type': 'image/png',
        'x-doc-path': encodeURIComponent('projects/alpha/spec'),
        'x-asset-name': encodeURIComponent('系统架构图.png'),
      },
      body: PNG_ALT,
    })
    assert.equal(upRes.status, 201)
    const upJson = await upRes.json() as { asset: { path: string; url: string; mediaType: string; size: number } }
    assert.equal(upJson.asset.path, 'projects/alpha/assets/系统架构图.png')
    assert.equal(upJson.asset.mediaType, 'image/png')
    assert.deepEqual(await readFile(join(vault, 'projects/alpha/assets/系统架构图.png')), PNG_ALT)

    // 3. Sealed isolation: human can upload/read sealed asset; device/agent token cannot
    const sealedUp = await fetch(`${env.base}/api/v1/docs/assets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ADMIN}`,
        'content-type': 'image/png',
        'x-asset-path': encodeURIComponent('sealed/assets/private.png'),
      },
      body: PNG_1X1,
    })
    assert.equal(sealedUp.status, 201)

    const dev = await env.pairDevice('agent-dev')
    const devSealed = await fetch(`${env.base}/api/v1/docs/assets/sealed/assets/private.png`, {
      headers: { authorization: `Bearer ${dev.token}` },
    })
    assert.equal(devSealed.status, 404)
    const devList = await env.http('GET', '/api/v1/docs/assets', { token: dev.token })
    assert.ok(!devList.body.assets.some((a: { path: string }) => a.path.startsWith('sealed/')))

    // Agent cannot delete assets
    const devDel = await fetch(`${env.base}/api/v1/docs/assets/notes/assets/v3-dark-desktop-chat3.png`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${dev.token}` },
    })
    assert.equal(devDel.status, 403)

    // Human delete removes DB row + mirrored vault file
    const delRes = await fetch(`${env.base}/api/v1/docs/assets/${encodeURIComponent('projects/alpha/assets/系统架构图.png')}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    assert.equal(delRes.status, 200)
    await assert.rejects(access(join(vault, 'projects/alpha/assets/系统架构图.png')))
  } finally {
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('HTML documents: commit, vault mirror/scan, agent guide enforcement, search, structure, move, and revert', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-html-docs-'))
  const vault = join(root, 'vault')
  const env = await makeEnv({ AA_VAULT: vault, AA_DATA_DIR: join(root, 'data') })
  let dev: TestDevice | undefined
  try {
    // Seed root AGENTS.md + an HTML doc + a Markdown doc linking to the HTML doc
    const mdRef = '---\ntype: note\ncreated: 2026-12-01\n---\n# 索引\n\n参考 [[notes/architecture.html|平台方案]]。\n'
    const seed = await env.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'ui',
        lang: 'zh',
        writes: [
          { path: 'AGENTS.md', body: GUIDE },
          { path: 'notes/architecture.html', body: SAMPLE_HTML },
          { path: 'notes/index', body: mdRef },
        ],
      },
    })
    assert.equal(seed.body.ok, true, JSON.stringify(seed.body))

    // Mirrored on disk as .html (NOT .html.md!)
    assert.equal(await readFile(join(vault, 'notes/architecture.html'), 'utf8'), SAMPLE_HTML)
    await assert.rejects(access(join(vault, 'notes/architecture.html.md')))

    // system/*.html is rejected
    const sysHtml = await env.http('POST', '/api/v1/docs/commit', {
      body: { session: 'ui', lang: 'zh', writes: [{ path: 'system/bad.html', body: SAMPLE_HTML }] },
    })
    assert.equal(sysHtml.body.ok, false)

    // Search indexes readable HTML text and produces clean snippet (not raw CSS)
    const search = await env.http('GET', '/api/v1/docs/search?q=QuantumCanvas2026')
    assert.equal(search.status, 200)
    assert.ok(search.body.hits.some((h: { path: string }) => h.path === 'notes/architecture.html'))
    const hit = search.body.hits.find((h: { path: string }) => h.path === 'notes/architecture.html')
    assert.ok(!hit.snippet.includes('secret-css-selector'), `HTML search snippet should omit <style>: ${hit.snippet}`)

    // Structure / Memory Atlas extracts title & headings cleanly
    const struct = await loadStructure(env.core.db)
    const htmlInfo = struct.docs.find((d) => d.path === 'notes/architecture.html')
    assert.ok(htmlInfo)
    assert.equal(htmlInfo.type, 'html')
    assert.equal(htmlInfo.title, 'AnywhereAI 平台方案')
    assert.deepEqual(htmlInfo.headings, ['架构概览'])

    // Agent disk write + observe enforces AGENTS.md guide receipt
    const d = await env.pairDevice('html-agent')
    dev = new TestDevice(env, d.token, 'html-agent')
    await dev.connect()
    await dev.upsertSession('ses_html', { agentId: 'chief' })
    const diskHtml = '<!doctype html><html><head><title>磁盘报告</title></head><body><h1>OK</h1></body></html>'
    await writeFile(join(vault, 'notes', 'disk-report.html'), diskHtml)

    // Without guide receipt -> rejected with E_GUIDE_UNREAD
    await env.core.vault!.scan()
    assert.equal((await env.http('GET', '/api/v1/docs/notes/disk-report.html')).status, 404)
    assert.ok(env.core.vault!.diagnostics().some((i) => i.path === 'notes/disk-report.html' && i.code === 'E_GUIDE_UNREAD'))

    // With guide receipt -> accepted via observe()
    const obs = await dev.rpc('core.vault.observe', {
      sessionId: 'ses_html',
      reads: [{ path: 'AGENTS.md', body: GUIDE }],
      writes: [{ path: 'notes/disk-report.html', body: diskHtml }],
    })
    assert.equal(obs.accepted, 1)
    const fetched = await env.http('GET', '/api/v1/docs/notes/disk-report.html')
    assert.equal(fetched.status, 200)
    assert.equal(fetched.body.doc.body, diskHtml)

    // Move HTML doc -> rewrites wikilinks in Markdown + updates disk mirror + supports revert
    const moved = await env.http('POST', '/api/v1/docs/move', {
      body: { from: 'notes/architecture.html', to: 'projects/architecture.html', kind: 'doc', session: 'ui' },
    })
    assert.equal(moved.body.ok, true)
    assert.deepEqual(moved.body.updatedLinks, ['notes/index'])
    const updatedIdx = await env.http('GET', '/api/v1/docs/notes/index')
    assert.ok(updatedIdx.body.doc.body.includes('[[projects/architecture.html|平台方案]]'))
    assert.equal(await readFile(join(vault, 'projects/architecture.html'), 'utf8'), SAMPLE_HTML)

    // Revert the move changeset restores original path and disk file
    const rev = await env.http('POST', `/api/v1/docs/revert/${moved.body.changeset_id}`, { body: { session: 'ui' } })
    assert.equal(rev.body.ok, true)
    assert.equal(await readFile(join(vault, 'notes/architecture.html'), 'utf8'), SAMPLE_HTML)
  } finally {
    dev?.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('Wave 3 (C-R2): multimodal Vault assets (.pdf/.csv/.tsv/.mp4/.mp3) disk scan, Content-Type, Range 206/416, and no same-origin inline .svg/.html', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-doc-multimodal-'))
  const vault = join(root, 'vault')
  const env = await makeEnv({ AA_VAULT: vault, AA_DATA_DIR: join(root, 'data') })
  try {
    const mediaDir = join(vault, 'projects', 'media', 'assets')
    await mkdir(mediaDir, { recursive: true })
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n')
    const csvBytes = Buffer.from('name,score\nalpha,98\nbeta,95\n', 'utf8')
    const tsvBytes = Buffer.from('name\tscore\nalpha\t98\n', 'utf8')
    const mp4Bytes = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32000000086d646174', 'hex')
    const mp3Bytes = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.from('0123456789abcdef'.repeat(4))])
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>', 'utf8')
    const htmlBytes = Buffer.from('<!doctype html><html><body>not an asset</body></html>', 'utf8')

    await writeFile(join(mediaDir, 'spec.pdf'), pdfBytes)
    await writeFile(join(mediaDir, 'metrics.csv'), csvBytes)
    await writeFile(join(mediaDir, 'scores.tsv'), tsvBytes)
    await writeFile(join(mediaDir, 'demo.mp4'), mp4Bytes)
    await writeFile(join(mediaDir, 'clip.mp3'), mp3Bytes)
    await writeFile(join(mediaDir, 'icon.svg'), svgBytes)
    await writeFile(join(mediaDir, 'page.html'), htmlBytes)

    // 1) Vault scan ingests multimodal assets (.pdf/.csv/.tsv/.mp4/.mp3/.svg) while keeping .html out of document_assets
    await env.core.vault!.scan()
    const listed = await env.http('GET', '/api/v1/docs/assets')
    const paths = (listed.body.assets as Array<{ path: string }>).map((a) => a.path)
    for (const expected of [
      'projects/media/assets/spec.pdf',
      'projects/media/assets/metrics.csv',
      'projects/media/assets/scores.tsv',
      'projects/media/assets/demo.mp4',
      'projects/media/assets/clip.mp3',
      'projects/media/assets/icon.svg',
    ]) {
      assert.ok(paths.includes(expected), `expected ${expected} to be synced into document_assets`)
    }
    assert.ok(!paths.includes('projects/media/assets/page.html'), '.html must never enter document_assets')

    // 2) Correct Content-Type + X-Content-Type-Options: nosniff + Accept-Ranges: bytes
    const pdfRes = await fetch(`${env.base}/api/v1/docs/assets/projects/media/assets/spec.pdf`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    assert.equal(pdfRes.status, 200)
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf')
    assert.equal(pdfRes.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(pdfRes.headers.get('accept-ranges'), 'bytes')
    assert.deepEqual(Buffer.from(await pdfRes.arrayBuffer()), pdfBytes)

    const csvRes = await fetch(`${env.base}/api/v1/docs/assets/projects/media/assets/metrics.csv`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    assert.equal(csvRes.status, 200)
    assert.equal(csvRes.headers.get('content-type'), 'text/csv; charset=utf-8')
    assert.equal(csvRes.headers.get('x-content-type-options'), 'nosniff')

    const tsvRes = await fetch(`${env.base}/api/v1/docs/assets/projects/media/assets/scores.tsv`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    assert.equal(tsvRes.status, 200)
    assert.equal(tsvRes.headers.get('content-type'), 'text/tab-separated-values; charset=utf-8')

    // 3) Audio/Video HTTP Range (206 Partial Content + 416 Range Not Satisfiable)
    const mp4Full = await fetch(`${env.base}/api/v1/docs/assets/projects/media/assets/demo.mp4`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    assert.equal(mp4Full.status, 200)
    assert.equal(mp4Full.headers.get('content-type'), 'video/mp4')
    assert.equal(mp4Full.headers.get('accept-ranges'), 'bytes')

    const mp3Range = await fetch(`${env.base}/api/v1/docs/assets/projects/media/assets/clip.mp3`, {
      headers: { authorization: `Bearer ${ADMIN}`, range: 'bytes=0-15' },
    })
    assert.equal(mp3Range.status, 206)
    assert.equal(mp3Range.headers.get('content-type'), 'audio/mpeg')
    assert.equal(mp3Range.headers.get('content-range'), `bytes 0-15/${String(mp3Bytes.length)}`)
    assert.equal(mp3Range.headers.get('content-length'), '16')
    assert.equal(mp3Range.headers.get('x-content-type-options'), 'nosniff')
    assert.deepEqual(Buffer.from(await mp3Range.arrayBuffer()), mp3Bytes.subarray(0, 16))

    const mp3BadRange = await fetch(`${env.base}/api/v1/docs/assets/projects/media/assets/clip.mp3`, {
      headers: { authorization: `Bearer ${ADMIN}`, range: 'bytes=99999-100000' },
    })
    assert.equal(mp3BadRange.status, 416)
    assert.equal(mp3BadRange.headers.get('content-range'), `bytes */${String(mp3Bytes.length)}`)

    // 4) Security: .svg is NEVER served inline from the asset endpoint; .html is rejected on GET and POST
    const svgRes = await fetch(`${env.base}/api/v1/docs/assets/projects/media/assets/icon.svg`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    assert.equal(svgRes.status, 200)
    assert.equal(svgRes.headers.get('content-disposition'), 'attachment')
    assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff')
    assert.match(svgRes.headers.get('content-security-policy') ?? '', /sandbox/)

    const htmlAssetGet = await fetch(`${env.base}/api/v1/docs/assets/projects/media/assets/page.html`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    assert.equal(htmlAssetGet.status, 404)

    const htmlAssetPost = await fetch(`${env.base}/api/v1/docs/assets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ADMIN}`,
        'content-type': 'text/html',
        'x-asset-path': 'projects/media/assets/evil.html',
      },
      body: htmlBytes,
    })
    assert.equal(htmlAssetPost.status, 400)
  } finally {
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})
