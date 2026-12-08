import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readLocalFileChunk, statLocalFile, trimIncompleteUtf8Tail } from '../src/file-access.ts'
import { buildDeviceTools } from '../src/tools.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { buildRemoteDeviceTools, createRemoteFsBridge } from '../src/remote/ssh-remote-fs.ts'
import type { SshTransport } from '../src/remote/ssh-transport.ts'

function makeChineseMarkdown(targetBytes = 39_265): string {
  const seed = '## 研究方向：低资源在线轻量 LoRA 持续训练与方差控制（测试中文多字节边界）\n正文内容：验证分块读取 3.9 万字节文本不会出现乱码或截断。\n\n'
  let out = ''
  while (Buffer.byteLength(out, 'utf8') + Buffer.byteLength(seed, 'utf8') <= targetBytes) {
    out += seed
  }
  const rem = targetBytes - Buffer.byteLength(out, 'utf8')
  if (rem > 0) out += 'x'.repeat(rem)
  assert.equal(Buffer.byteLength(out, 'utf8'), targetBytes)
  return out
}

function makeLocalExecTransport(): SshTransport {
  return {
    execShell(script: string, opts?: { timeoutMs?: number; stdin?: string }) {
      return new Promise((resolve) => {
        const child = execFile('/bin/sh', ['-c', script], { timeout: opts?.timeoutMs ?? 15_000, maxBuffer: 25 * 1024 * 1024 }, (err, stdout, stderr) => {
          const code = err === null ? 0 : (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1)
          resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        })
        if (opts?.stdin !== undefined) {
          child.stdin?.end(opts.stdin)
        } else {
          child.stdin?.end()
        }
      })
    },
  } as unknown as SshTransport
}

test('trimIncompleteUtf8Tail avoids splitting 2/3/4-byte UTF-8 sequences at chunk boundaries', () => {
  const sample = Buffer.from('A中文🚀B', 'utf8') // A(1) + 中(3) + 文(3) + 🚀(4) + B(1) = 12 bytes
  assert.equal(sample.length, 12)
  assert.equal(trimIncompleteUtf8Tail(sample.subarray(0, 2)).toString('utf8'), 'A') // cut inside 中
  assert.equal(trimIncompleteUtf8Tail(sample.subarray(0, 3)).toString('utf8'), 'A') // cut inside 中 (2/3 bytes)
  assert.equal(trimIncompleteUtf8Tail(sample.subarray(0, 4)).toString('utf8'), 'A中') // complete 中
  assert.equal(trimIncompleteUtf8Tail(sample.subarray(0, 10)).toString('utf8'), 'A中文') // cut inside 4-byte 🚀 (3/4 bytes)
  assert.equal(trimIncompleteUtf8Tail(sample.subarray(0, 11)).toString('utf8'), 'A中文🚀') // complete 🚀
})

test('local fs.read paginates 39,265-byte Chinese UTF-8 file cleanly and reports structured error reasons', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-chunk-')))
  const homeDir = join(root, 'home')
  const workspace = join(root, 'workspace')
  const vault = join(root, 'vault')
  const dataHome = join(root, 'node-home')
  const shellData = join(root, 'shell-data')
  mkdirSync(join(homeDir, 'projects', 'few-shot-RL', 'docs'), { recursive: true })
  mkdirSync(join(homeDir, '.ssh'), { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(vault, { recursive: true })
  mkdirSync(dataHome, { recursive: true })
  mkdirSync(shellData, { recursive: true })

  const reportPath = join(homeDir, 'projects', 'few-shot-RL', 'docs', 'data-efficient-rl-research-report.md')
  const report = makeChineseMarkdown(39_265)
  writeFileSync(reportPath, report, 'utf8')
  writeFileSync(join(homeDir, '.ssh', 'id_ed25519'), 'SECRET', 'utf8')

  const locations = resolveLocations({ homeDir, userDataDir: shellData, args: { home: dataHome, vault, workspace } })
  const tools = buildDeviceTools({ locations, homeDir, exec: false })
  const fsRead = tools.find((t) => t.decl.name === 'fs.read')!

  try {
    // Paginate with an intentionally awkward odd chunk size (4097 bytes) to force mid-CJK boundaries
    let offset = 0
    let combined = ''
    let chunks = 0
    for (;;) {
      const page = await fsRead.run({ path: reportPath, offset, maxBytes: 4097 }) as {
        text: string; offset: number; bytes: number; totalBytes: number; truncated: boolean; eof: boolean; nextOffset?: number
      }
      assert.equal(page.offset, offset)
      assert.equal(page.totalBytes, 39_265)
      assert.ok(!page.text.includes('\uFFFD'), `chunk ${chunks} must have zero UTF-8 replacement chars`)
      combined += page.text
      chunks++
      if (page.eof) {
        assert.equal(page.truncated, false)
        assert.equal(page.nextOffset, undefined)
        break
      }
      assert.equal(page.truncated, true)
      assert.equal(page.nextOffset, offset + page.bytes)
      offset = page.nextOffset!
    }
    assert.ok(chunks >= 10)
    assert.equal(combined, report)

    // Structured error reasons on local file access
    const missing = join(homeDir, 'projects', 'few-shot-RL', 'docs', 'missing.md')
    await assert.rejects(
      fsRead.run({ path: missing }),
      (e: any) => e.code === 'E_NOT_FOUND' && e.details?.reason === 'file_not_found',
    )
    assert.throws(
      () => statLocalFile(missing, homeDir, locations),
      (e: any) => e.code === 'E_NOT_FOUND' && e.details?.reason === 'file_not_found',
    )
    assert.throws(
      () => readLocalFileChunk(missing, homeDir, 0, 128, locations),
      (e: any) => e.code === 'E_NOT_FOUND' && e.details?.reason === 'file_not_found',
    )
    assert.throws(
      () => statLocalFile(join(homeDir, '.ssh', 'id_ed25519'), homeDir, locations),
      (e: any) => e.code === 'E_FORBIDDEN' && e.details?.reason === 'sensitive_home_path',
    )

    // OS EACCES -> E_FORBIDDEN + reason=permission_denied (skip if running as uid 0)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const noRead = join(homeDir, 'projects', 'few-shot-RL', 'docs', 'unreadable.md')
      writeFileSync(noRead, 'locked', 'utf8')
      chmodSync(noRead, 0o000)
      try {
        await assert.rejects(
          fsRead.run({ path: noRead }),
          (e: any) => e.code === 'E_FORBIDDEN' && e.details?.reason === 'permission_denied',
        )
        assert.throws(
          () => readLocalFileChunk(noRead, homeDir, 0, 64, locations),
          (e: any) => e.code === 'E_FORBIDDEN' && e.details?.reason === 'permission_denied',
        )
      } finally {
        chmodSync(noRead, 0o600)
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('SSH remote fs.read and readFileChunk paginate 39,265-byte Chinese file cleanly and keep sensitive paths blocked with structured reasons', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-ssh-chunk-')))
  const remoteHome = join(root, 'remote-home')
  const docsDir = join(remoteHome, 'projects', 'few-shot-RL', 'docs')
  mkdirSync(docsDir, { recursive: true })
  mkdirSync(join(remoteHome, '.ssh'), { recursive: true })
  mkdirSync(join(remoteHome, '.aws'), { recursive: true })
  mkdirSync(join(remoteHome, '.anywhereai'), { recursive: true })

  const reportPath = join(docsDir, 'data-efficient-rl-research-report.md')
  const report = makeChineseMarkdown(39_265)
  writeFileSync(reportPath, report, 'utf8')
  writeFileSync(join(remoteHome, '.ssh', 'id_ed25519'), 'SSH-KEY', 'utf8')
  writeFileSync(join(remoteHome, '.aws', 'credentials'), 'AWS-KEY', 'utf8')
  writeFileSync(join(remoteHome, '.anywhereai', 'device.json'), '{}', 'utf8')

  const transport = makeLocalExecTransport()
  const bridge = createRemoteFsBridge(transport, remoteHome)
  const remoteTools = buildRemoteDeviceTools(transport, remoteHome)
  const remoteRead = remoteTools.find((t) => t.decl.name === 'fs.read')!

  try {
    // 1. Remote readFileChunk reads full 39,265-byte report cleanly
    const chunk = await bridge.readFileChunk!(reportPath, 0, 65_536)
    assert.equal(chunk.size, 39_265)
    assert.equal(chunk.bytesRead, 39_265)
    assert.equal(chunk.eof, true)
    assert.equal(Buffer.from(chunk.contentBase64, 'base64').toString('utf8'), report)

    // 2. Remote fs.read paginates with mid-CJK chunk boundary (7777 bytes) cleanly
    let offset = 0
    let reassembled = ''
    for (;;) {
      const page = await remoteRead.run({ path: reportPath, offset, maxBytes: 7777 }) as {
        text: string; offset: number; bytes: number; totalBytes: number; truncated: boolean; eof: boolean; nextOffset?: number
      }
      assert.equal(page.totalBytes, 39_265)
      assert.ok(!page.text.includes('\uFFFD'))
      reassembled += page.text
      if (page.eof) break
      offset = page.nextOffset!
    }
    assert.equal(reassembled, report)

    // 3. Missing remote file -> E_NOT_FOUND + reason=file_not_found
    const missing = join(docsDir, 'nope.md')
    await assert.rejects(
      bridge.readFileChunk!(missing, 0, 128),
      (e: any) => e.code === 'E_NOT_FOUND' && e.details?.reason === 'file_not_found',
    )
    await assert.rejects(
      remoteRead.run({ path: missing }),
      (e: any) => e.code === 'E_NOT_FOUND' && e.details?.reason === 'file_not_found',
    )

    // 4. Sensitive remote paths -> E_FORBIDDEN + reason=sensitive_path (without inaccurate ~/.ssh-only message)
    for (const secretPath of [
      join(remoteHome, '.ssh', 'id_ed25519'),
      join(remoteHome, '.aws', 'credentials'),
      join(remoteHome, '.anywhereai', 'device.json'),
      '/etc/shadow',
    ]) {
      await assert.rejects(
        bridge.readFileChunk!(secretPath, 0, 128),
        (e: any) => e.code === 'E_FORBIDDEN' && e.details?.reason === 'sensitive_path',
      )
      await assert.rejects(
        remoteRead.run({ path: secretPath }),
        (e: any) => e.code === 'E_FORBIDDEN' && e.details?.reason === 'sensitive_path',
      )
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
