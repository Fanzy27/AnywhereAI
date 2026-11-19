import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveLocations, validateLocation, moveData, MoveError, writeLocationsFile, readLocationsFile, APP_MARKER, defaultLocations } from '../src/locations/index.ts'

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-loc-')))

test('precedence: arg > env > locations.json > default', () => {
  const homeDir = '/h'
  const base = { homeDir, userDataDir: '/ud' }
  assert.deepEqual(resolveLocations(base).home, { path: '/h/.anywhereai', source: 'default' })
  const file = { version: 1 as const, home: '/f/home', vault: '/f/vault' }
  assert.deepEqual(resolveLocations({ ...base, locations: file }).home, { path: '/f/home', source: 'locations' })
  assert.deepEqual(resolveLocations({ ...base, locations: file, env: { AA_HOME: '/e/home' } }).home, { path: '/e/home', source: 'env' })
  assert.deepEqual(resolveLocations({ ...base, locations: file, env: { AA_HOME: '/e/home' }, args: { home: '/a/home' } }).home, { path: '/a/home', source: 'arg' })
  assert.equal(resolveLocations({ ...base, env: { AA_HOME: '  ' } }).home.source, 'default', 'blank env is ignored')
  assert.equal(resolveLocations({ ...base, locations: file }).vault.path, '/f/vault')
  assert.equal(resolveLocations({ ...base, env: { AA_SHELL_DATA: '/s' } }).shellData.path, '/s')
  assert.equal(resolveLocations({ ...base, args: { workspace: '~/ws' } }).workspace.path, '/h/ws', '~ expands')
  assert.deepEqual(defaultLocations('/h', '/ud').vault, '/h/AnywhereAI/Vault')
})

test('validator rejects disk root, relative, denied, nested, program, non-empty foreign dir', () => {
  const root = tmp()
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const v = (candidate: string, extra: object = {}) => validateLocation({ key: 'home', candidate, others: {}, homeDir, ...extra })
  assert.equal(v('/').problem, 'drive')
  assert.equal(v('rel/dir').problem, 'relative')
  assert.equal(v(join(homeDir, '.claude')).problem, 'denied')
  assert.equal(v(join(homeDir, '.codex', 'x')).problem, 'denied')
  assert.equal(v(join(homeDir, '.dsh')).problem, 'denied')
  assert.equal(v(homeDir).problem, 'denied', 'a parent that contains ~/.claude is denied too')
  const ws = join(root, 'ws'); mkdirSync(ws)
  assert.equal(v(join(ws, 'inner'), { others: { workspace: ws } }).problem, 'nested')
  assert.equal(v(join(root, 'ws'), { others: { workspace: join(ws, 'deeper') } }).problem, 'nested', 'candidate contains another location')
  const prog = join(root, 'App.app'); mkdirSync(prog)
  assert.equal(v(join(prog, 'data'), { program: prog }).problem, 'program')
  const foreign = join(root, 'foreign'); mkdirSync(foreign); writeFileSync(join(foreign, 'a.txt'), 'x')
  assert.equal(v(foreign).problem, 'notEmpty')
  const file = join(root, 'f.txt'); writeFileSync(file, 'x')
  assert.equal(v(file).problem, 'notDirectory')
  const ours = join(root, 'ours'); mkdirSync(ours); writeFileSync(join(ours, APP_MARKER), ''); writeFileSync(join(ours, 'x'), '1')
  assert.equal(v(ours).ok, true, 'non-empty but ours')
  const empty = join(root, 'empty'); mkdirSync(empty)
  assert.equal(v(empty).ok, true)
  assert.equal(v(join(root, 'does', 'not', 'exist')).ok, true)
  assert.equal(v(join(root, 'old', 'sub'), { from: join(root, 'old') }).problem, 'nested', 'moving into the old dir')
  // a symlink cannot hide nesting
  const link = join(root, 'link'); symlinkSync(ws, link)
  assert.equal(v(join(link, 'x'), { others: { workspace: ws } }).problem, 'nested')
})

test('locations.json: atomic write, tolerant read, unknown keys kept', () => {
  const ud = tmp()
  assert.equal(readLocationsFile(ud), undefined)
  writeFileSync(join(ud, 'locations.json'), '{not json')
  assert.equal(readLocationsFile(ud), undefined, 'malformed -> undefined')
  writeLocationsFile(ud, { home: '/a', freeAtStart: 5 })
  writeFileSync(join(ud, 'locations.json'), JSON.stringify({ version: 1, home: '/a', future: { x: 1 } }))
  const next = writeLocationsFile(ud, { vault: '/v' })
  assert.equal(next.home, '/a'); assert.equal(next.vault, '/v')
  assert.deepEqual((JSON.parse(readFileSync(join(ud, 'locations.json'), 'utf8')) as { future: unknown }).future, { x: 1 })
  assert.deepEqual(readdirSync(ud).filter((n) => n.endsWith('.tmp')), [], 'no temp files left')
})

test('moveData: copies via staging dir, keeps old, symlinks relinked, marker present, no staging left', async () => {
  const root = tmp()
  const from = join(root, 'old'); mkdirSync(join(from, 'sub'), { recursive: true })
  writeFileSync(join(from, 'a.txt'), 'A'); writeFileSync(join(from, 'sub', 'b.txt'), 'B'); writeFileSync(join(from, 'x.lock'), 'L')
  symlinkSync('a.txt', join(from, 'rel-link'))
  const to = join(root, 'new')
  const res = await moveData(from, to)
  assert.equal(res.bytes, 3 /* A B L */ ); assert.equal(res.oldKept, true)
  assert.equal(readFileSync(join(to, 'sub', 'b.txt'), 'utf8'), 'B')
  assert.equal(readFileSync(join(to, 'rel-link'), 'utf8'), 'A')
  assert.equal(existsSync(join(to, 'x.lock')), false, '*.lock left behind')
  assert.equal(existsSync(join(to, APP_MARKER)), true)
  assert.equal(existsSync(join(from, 'a.txt')), true, 'old kept')
  assert.deepEqual(readdirSync(root).sort(), ['new', 'old'], 'no staging dir remains')
})

test('moveData: free-space check fails before copying; abort leaves nothing', async () => {
  const root = tmp(); const from = join(root, 'old'); mkdirSync(from); writeFileSync(join(from, 'a'), 'x'.repeat(100))
  await assert.rejects(moveData(from, join(root, 'new'), { freeBytesFn: () => 10, reserveBytes: 0 }), (e: unknown) => e instanceof MoveError && e.reason === 'full')
  assert.deepEqual(readdirSync(root), ['old'])
  const ac = new AbortController(); ac.abort()
  await assert.rejects(moveData(from, join(root, 'new2'), { signal: ac.signal, reserveBytes: 0 }), (e: unknown) => e instanceof MoveError && e.reason === 'aborted')
  assert.deepEqual(readdirSync(root), ['old'], 'staging cleaned after abort')
})
