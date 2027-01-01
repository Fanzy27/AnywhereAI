import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BLOCKED_PLUGIN_LINK_SCHEMES,
  ERROR_REGISTRY,
  LinkSchemeContributionSchema,
  PluginContentPartSchema,
  PluginSelectionRefSchema,
  ReplacesCoreTabSchema,
  WorkspaceViewerContributionSchema,
  isSafePluginLinkScheme,
  parsePluginLinkUri,
} from '../src/index.ts'

describe('0.2.0 Phase 3 protocol contracts', () => {
  test('PluginContentPartSchema validates multimodal text, image, attachment_ref, citation, and file_ref parts', () => {
    assert.equal(PluginContentPartSchema.safeParse({ type: 'text', text: 'Hello paper' }).success, true)

    const validPngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
    const validImg = PluginContentPartSchema.safeParse({
      type: 'image',
      mimeType: 'image/png',
      base64: validPngBytes.toString('base64'),
      width: 640,
      height: 480,
      alt: 'Figure 1',
    })
    assert.equal(validImg.success, true)

    // Review Finding D4-P1-1: Block HTML/SVG polyglot spoofed as image/png (magic-byte mismatch)
    const spoofedPng = PluginContentPartSchema.safeParse({
      type: 'image',
      mimeType: 'image/png',
      base64: Buffer.from('<html><script>alert(1)</script></html>').toString('base64'),
    })
    assert.equal(spoofedPng.success, false)

    // Block SVG XSS in image MIME
    const svgImg = PluginContentPartSchema.safeParse({
      type: 'image',
      mimeType: 'image/svg+xml',
      base64: Buffer.from('<svg onload="alert(1)"/>').toString('base64'),
    })
    assert.equal(svgImg.success, false)

    // Review Finding D4-P0-5: Block active HTML/SVG MIME on attachment_ref & absolute host path on file_ref
    assert.equal(
      PluginContentPartSchema.safeParse({
        type: 'attachment_ref',
        attachmentId: 'att_html',
        mimeType: 'text/html',
      }).success,
      false,
    )
    assert.equal(
      PluginContentPartSchema.safeParse({
        type: 'file_ref',
        path: '/etc/passwd',
      }).success,
      false,
    )

    // Block oversized base64 image (> 5 MiB decoded)
    const hugeImg = PluginContentPartSchema.safeParse({
      type: 'image',
      mimeType: 'image/png',
      base64: 'A'.repeat(7_500_000),
    })
    assert.equal(hugeImg.success, false)

    assert.equal(
      PluginContentPartSchema.safeParse({
        type: 'attachment_ref',
        attachmentId: 'att_123',
        mimeType: 'application/pdf',
        caption: 'paper.pdf',
      }).success,
      true,
    )

    assert.equal(
      PluginContentPartSchema.safeParse({
        type: 'citation',
        scheme: 'paper',
        resourceId: 'vaswani-2017',
        label: 'Attention Is All You Need (p.3)',
        quote: 'Scaled Dot-Product Attention',
        locator: { page: 3, rect: { x: 10, y: 20, width: 100, height: 15 } },
      }).success,
      true,
    )

    // Block XSS scheme inside citation part
    assert.equal(
      PluginContentPartSchema.safeParse({
        type: 'citation',
        scheme: 'javascript',
        resourceId: 'alert(1)',
        label: 'Bad link',
      }).success,
      false,
    )

    assert.equal(
      PluginContentPartSchema.safeParse({
        type: 'file_ref',
        pluginId: 'community.literature',
        blobId: 'blob_abc',
        label: 'paper.pdf',
        mimeType: 'application/pdf',
      }).success,
      true,
    )
  })

  test('isSafePluginLinkScheme & parsePluginLinkUri allow safe plugin schemes and block XSS / traversal', () => {
    assert.equal(isSafePluginLinkScheme('paper'), true)
    assert.equal(isSafePluginLinkScheme('worktree'), true)
    assert.equal(isSafePluginLinkScheme('cite-ref'), true)

    for (const bad of ['javascript', 'vbscript', 'data', 'file', 'blob', 'about', 'http', 'https', 'aa-plugin', 'anywhereai', 'doc', 'smb', 'worker', 'session']) {
      assert.equal(BLOCKED_PLUGIN_LINK_SCHEMES.has(bad), true)
      assert.equal(isSafePluginLinkScheme(bad), false)
    }

    const parsedPaper = parsePluginLinkUri('paper://attention-2017#p=3&rect=10,20,100,40', new Set(['paper']))
    assert.ok(parsedPaper)
    assert.equal(parsedPaper.scheme, 'paper')
    assert.equal(parsedPaper.resourceId, 'attention-2017')
    assert.equal(parsedPaper.locator?.page, 3)
    assert.deepEqual(parsedPaper.locator?.rect, { x: 10, y: 20, width: 100, height: 40 })

    const parsedWt = parsePluginLinkUri('worktree://ses_42#L10-L24', new Set(['worktree']))
    assert.ok(parsedWt)
    assert.equal(parsedWt.locator?.lineStart, 10)
    assert.equal(parsedWt.locator?.lineEnd, 24)

    // Dangerous schemes & control-character smuggling must be rejected
    assert.equal(parsePluginLinkUri('javascript:alert(1)', new Set(['paper', 'javascript'])), null)
    assert.equal(parsePluginLinkUri('java\tscript:alert(1)', new Set(['paper'])), null)
    assert.equal(parsePluginLinkUri('data:text/html,<script>alert(1)</script>', new Set(['paper'])), null)
    assert.equal(parsePluginLinkUri('vbscript:msgbox(1)', new Set(['paper'])), null)
    assert.equal(parsePluginLinkUri('file:///etc/passwd', new Set(['paper'])), null)
    assert.equal(parsePluginLinkUri('paper://../../etc/passwd', new Set(['paper'])), null)
    // Review Finding D4: Reject percent-encoded control chars (NUL/LF) in decoded resourceId
    assert.equal(parsePluginLinkUri('paper://foo%00bar', new Set(['paper'])), null)
    assert.equal(parsePluginLinkUri('paper://foo%0abar', new Set(['paper'])), null)
  })

  test('WorkspaceViewerContributionSchema, LinkSchemeContributionSchema, ReplacesCoreTabSchema & E_AGENT_TODO_DONE', () => {
    assert.equal(
      WorkspaceViewerContributionSchema.safeParse({
        id: 'paper-reader',
        title: { zh: '论文伴读', en: 'Paper Reader' },
        icon: 'book-open',
        resourceSchemes: ['paper'],
        defaultSplitRatio: 0.5,
        view: { tier: 'sandboxed-webview', entry: 'paper-reader.html', hostNativeViewer: 'pdf' },
      }).success,
      true,
    )

    assert.equal(
      WorkspaceViewerContributionSchema.safeParse({
        id: 'bad-viewer',
        title: 'Bad',
        icon: 'x',
        resourceSchemes: ['javascript'],
        view: { tier: 'sandboxed-webview', entry: '../escape.html' },
      }).success,
      false,
    )

    assert.equal(
      LinkSchemeContributionSchema.safeParse({
        scheme: 'paper',
        icon: 'file-text',
        onClick: { kind: 'open_viewer', viewerId: 'paper-reader' },
      }).success,
      true,
    )

    assert.equal(
      LinkSchemeContributionSchema.safeParse({
        scheme: 'javascript',
        icon: 'x',
        onClick: { kind: 'open_viewer', viewerId: 'paper-reader' },
      }).success,
      false,
    )

    assert.equal(ReplacesCoreTabSchema.safeParse('changes').success, true)
    assert.equal(ReplacesCoreTabSchema.safeParse('files').success, false)

    assert.equal(
      PluginSelectionRefSchema.safeParse({
        kind: 'paper',
        resourceId: 'p1',
        label: 'Vaswani p.3',
        quote: 'Scaled Dot-Product Attention',
        locator: { page: 3 },
      }).success,
      true,
    )

    assert.equal(ERROR_REGISTRY.E_AGENT_TODO_DONE.http, 403)
  })
})
