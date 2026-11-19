#!/usr/bin/env node
// Opt-in, NON-DESTRUCTIVE smoke of a real `claude` binary against the stream-json dialect pinned in test/claude-dialect.test.ts.
//   CLAUDE_BIN=/path/to/claude node scripts/claude-smoke.mjs            # flags + help only, no model call, no login needed
//   CLAUDE_BIN=... CLAUDE_SMOKE_TURN=1 node scripts/claude-smoke.mjs    # additionally sends ONE tiny prompt (needs credentials inside the temp HOME)
// Safety: refuses to run without CLAUDE_BIN; HOME / XDG_* / CLAUDE_CONFIG_DIR point at a fresh temp dir (never ~/.claude); the
// parent environment is NOT forwarded (no tokens/API keys leak in); the temp dir is removed at the end. Nothing else is written.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const bin = process.env.CLAUDE_BIN
if (!bin) { console.error('CLAUDE_BIN is not set: this smoke only runs against a binary you opt into.'); process.exit(2) }
const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-claude-smoke-')))
const home = join(root, 'home'); const work = join(root, 'work')
spawnSync('mkdir', ['-p', home, work])
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`) }
try {
  const v = spawnSync(bin, ['--version'], { env, cwd: work, encoding: 'utf8', timeout: 20_000 })
  check('--version runs', v.status === 0, (v.stdout || v.stderr).trim().split('\n')[0])
  const h = spawnSync(bin, ['--help'], { env, cwd: work, encoding: 'utf8', timeout: 20_000 })
  const help = `${h.stdout}${h.stderr}`
  for (const flag of ['--print', '--input-format', '--output-format', '--verbose', '--resume', '--permission-mode', '--permission-prompt-tool', '--append-system-prompt', '--model', '--fork-session']) check(`help lists ${flag}`, help.includes(flag))
  check('help lists stream-json', help.includes('stream-json'))
  if (process.env.CLAUDE_SMOKE_TURN === '1') {
    const c = spawn(bin, ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'plan', '--permission-prompt-tool', 'stdio'], { env, cwd: work, stdio: ['pipe', 'pipe', 'pipe'] })
    const lines = []; let buf = ''
    c.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1) } })
    c.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Reply with the single word: pong' }] } })}\n`)
    const done = await new Promise((r) => { const t = setTimeout(() => r(false), 60_000); c.on('exit', () => { clearTimeout(t); r(true) }); const iv = setInterval(() => { if (lines.some((l) => l.includes('"type":"result"'))) { clearInterval(iv); clearTimeout(t); c.kill(); r(true) } }, 200) })
    const parsed = lines.map((l) => { try { return JSON.parse(l) } catch { return undefined } }).filter(Boolean)
    check('stdout is JSON lines', parsed.length > 0 && parsed.length === lines.length, `${lines.length} lines`)
    check('system/init carries session_id', parsed.some((m) => m.type === 'system' && m.subtype === 'init' && typeof m.session_id === 'string'))
    check('a result line ends the turn (login/credentials in the temp HOME are required for success)', done && parsed.some((m) => m.type === 'result'), parsed.find((m) => m.type === 'result')?.subtype ?? 'no result')
  } else console.log('skipped: stdin/stdout turn (set CLAUDE_SMOKE_TURN=1; needs credentials in the TEMP home)')
} finally { rmSync(root, { recursive: true, force: true }) }
process.exit(results.every((r) => r.ok) ? 0 : 1)
