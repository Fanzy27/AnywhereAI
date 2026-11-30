/**
 * Local device `node.file.stat` and `node.file.read_chunk` tests (Orca multi-format preview backend).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { buildDeviceTools } from '../src/tools.ts'
import { readLocalFileChunk, statLocalFile } from '../src/file-access.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

test('statLocalFile and readLocalFileChunk serve exact binary bytes, expand ~/, and reject traversals', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-file-access-')))
  const homeDir = join(root, 'home')
  mkdirSync(homeDir, { recursive: true })
  try {
    const pdfPath = join(homeDir, 'paper.pdf')
    const raw = Buffer.alloc(1024)
    Buffer.from('%PDF-1.4\n').copy(raw, 0)
    for (let i = 9; i < raw.length; i++) raw[i] = (i * 73 + 5) & 0xff
    writeFileSync(pdfPath, raw)

    const st = statLocalFile('~/paper.pdf', homeDir)
    assert.equal(st.kind, 'file')
    assert.equal(st.path, pdfPath)
    assert.equal(st.size, 1024)
    assert.equal(st.mimeType, 'application/pdf')

    const c1 = readLocalFileChunk('~/paper.pdf', homeDir, 0, 400)
    assert.equal(c1.bytesRead, 400)
    assert.equal(c1.eof, false)
    const c2 = readLocalFileChunk(pdfPath, homeDir, 400, 400)
    assert.equal(c2.bytesRead, 400)
    assert.equal(c2.eof, false)
    const c3 = readLocalFileChunk(pdfPath, homeDir, 800, 400)
    assert.equal(c3.bytesRead, 224)
    assert.equal(c3.eof, true)

    const stitched = Buffer.concat([
      Buffer.from(c1.contentBase64, 'base64'),
      Buffer.from(c2.contentBase64, 'base64'),
      Buffer.from(c3.contentBase64, 'base64'),
    ])
    assert.equal(Buffer.compare(stitched, raw), 0)

    const dirStat = statLocalFile(homeDir, homeDir)
    assert.equal(dirStat.kind, 'dir')

    assert.throws(() => readLocalFileChunk(homeDir, homeDir, 0, 100), (e: any) => e.code === 'E_VALIDATION')
    assert.throws(() => statLocalFile('relative/paper.pdf', homeDir), (e: any) => e.code === 'E_VALIDATION')
    assert.throws(() => statLocalFile(`${homeDir}/../etc/passwd`, homeDir), (e: any) => e.code === 'E_VALIDATION')
    assert.throws(() => statLocalFile(join(homeDir, 'missing.pdf'), homeDir), (e: any) => e.code === 'E_NOT_FOUND')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('DeviceNode handles node.file.stat and node.file.read_chunk over WS for binary files', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-file-ws-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const vault = join(root, 'vault'); mkdirSync(vault)
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault, workspace } })
  const hub = await FakeHub.start()
  const node = new DeviceNode({
    hubUrl: hub.url, homeDir, stateDir: join(root, 'state'), locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'test', platform: 'linux', os: { name: 'test' }, app: { name: 'test', version: '0' } },
    agents: [], tools: buildDeviceTools({ locations, homeDir }), backoff: { baseMs: 20, capMs: 100 },
  })
  try {
    const imgPath = join(workspace, 'chart.png')
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
    writeFileSync(imgPath, pngSig)

    hub.pairCodes.add('file-ws-code-1234')
    await node.link.pair('file-ws-code-1234')
    await node.start()
    await waitFor(() => hub.hellos.length > 0)

    const st = await hub.call('node.file.stat', { path: imgPath }) as any
    assert.equal(st.kind, 'file')
    assert.equal(st.size, pngSig.length)
    assert.equal(st.mimeType, 'image/png')

    const ch = await hub.call('node.file.read_chunk', { path: imgPath, offset: 0, length: 64 }) as any
    assert.equal(ch.bytesRead, pngSig.length)
    assert.equal(ch.eof, true)
    assert.equal(Buffer.compare(Buffer.from(ch.contentBase64, 'base64'), pngSig), 0)
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})
