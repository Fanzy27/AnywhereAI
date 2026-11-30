/** File read/list/stat/chunk wire schemas and MIME helpers (inspector panel). Own work + Orca MIT adaptation. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  FILE_CHUNK_DEFAULT_BYTES,
  FILE_CHUNK_MAX_BYTES,
  FileListParamsSchema,
  FileListResultSchema,
  FileReadChunkParamsSchema,
  FileReadChunkResultSchema,
  FileReadParamsSchema,
  FileReadResultSchema,
  FileStatParamsSchema,
  FileStatResultSchema,
  METHODS,
  fileMimeTypeForPath,
  filePathExtension,
} from '../src/index.ts'

test('file read/list/stat/chunk schemas accept the contract shapes and reject malformed paths', () => {
  assert.equal(FileReadParamsSchema.safeParse({ path: '/repo/a.md' }).success, true)
  assert.equal(FileReadParamsSchema.safeParse({ path: '/repo/a.md', maxBytes: 4096 }).success, true)
  assert.equal(FileReadParamsSchema.safeParse({ path: '' }).success, false)
  assert.equal(FileReadParamsSchema.safeParse({}).success, false)
  assert.equal(FileListParamsSchema.safeParse({ path: '/repo' }).success, true)
  assert.equal(FileListParamsSchema.safeParse({ path: '' }).success, false)
  assert.equal(FileStatParamsSchema.safeParse({ path: '/repo/main.pdf' }).success, true)
  assert.equal(FileStatParamsSchema.safeParse({ path: '' }).success, false)
  const chunkDefault = FileReadChunkParamsSchema.parse({ path: '/repo/main.pdf', offset: 0 })
  assert.equal(chunkDefault.length, FILE_CHUNK_DEFAULT_BYTES)
  assert.equal(FileReadChunkParamsSchema.safeParse({ path: '/repo/main.pdf', offset: -1 }).success, false)
  assert.equal(FileReadChunkParamsSchema.safeParse({ path: '/repo/main.pdf', offset: 0, length: FILE_CHUNK_MAX_BYTES + 1 }).success, false)
  const read = FileReadResultSchema.safeParse({ path: '/repo/a.md', text: 'x', bytes: 1, truncated: false })
  assert.equal(read.success, true)
  const stat = FileStatResultSchema.safeParse({ path: '/repo/main.pdf', kind: 'file', size: 12345, mtimeMs: 1700000000000, mimeType: 'application/pdf' })
  assert.equal(stat.success, true)
  const chunk = FileReadChunkResultSchema.safeParse({ path: '/repo/main.pdf', offset: 0, bytesRead: 4, size: 4, mtimeMs: 1700000000000, eof: true, contentBase64: 'JVBERg==' })
  assert.equal(chunk.success, true)
  const list = FileListResultSchema.safeParse({ path: '/repo', entries: [{ name: 'a', kind: 'dir' }, { name: 'b', kind: 'file', size: 42 }], truncated: false })
  assert.equal(list.success, true)
  assert.equal(FileListResultSchema.safeParse({ path: '/repo', entries: [{ name: 'a', kind: 'jar' }], truncated: false }).success, false)
  assert.ok(METHODS['node.file.read'] && METHODS['node.file.list'] && METHODS['node.file.stat'] && METHODS['node.file.read_chunk'], 'all file methods are registered')
})

test('filePathExtension and fileMimeTypeForPath classify PDFs, images, media, and dotfiles cleanly', () => {
  assert.equal(filePathExtension('/a/b/main.PDF'), '.pdf')
  assert.equal(filePathExtension('/a/b/.env'), '')
  assert.equal(fileMimeTypeForPath('/repo/icml2026/main.pdf'), 'application/pdf')
  assert.equal(fileMimeTypeForPath('/repo/fig.png'), 'image/png')
  assert.equal(fileMimeTypeForPath('/repo/demo.mp4'), 'video/mp4')
  assert.equal(fileMimeTypeForPath('/repo/audio.mp3'), 'audio/mpeg')
  assert.equal(fileMimeTypeForPath('/repo/notebook.ipynb'), 'application/x-ipynb+json; charset=utf-8')
  assert.equal(fileMimeTypeForPath('/repo/unknown.xyz'), 'application/octet-stream')
})
