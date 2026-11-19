/**
 * Finding agent CLIs and the environment they run in. Ported (TypeScript, trimmed) from DS-Bot
 * ds-bot/src/host/local-agents/discover.js — Apache-2.0, Copyright DS-Bot contributors; see NOTICE.
 * Changes: no login-shell PATH probing and no Windows .cmd shim launcher (listed as unverified in the task report),
 * typed, `env` injectable for tests, process termination helper SIGTERM -> SIGKILL after 5 s.
 */
import { execFile, type ChildProcess } from 'node:child_process'
import { statSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/** Variables that would shadow the CLI's own sign-in or leak ours. */
const DROP_EXACT = new Set([
  'ACP_BACKEND', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'XAI_API_KEY', 'ELECTRON_RUN_AS_NODE',
])
const DROP_PREFIX = ['DS_BOT_', 'DSH_', 'ANTIGRAVITY_', 'AGY_', 'DEEPSEEK_', 'AA_']

export function cleanEnv(base: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue
    if (DROP_EXACT.has(k) || DROP_PREFIX.some((p) => k.startsWith(p))) continue
    env[k] = v
  }
  return { ...env, ...extra }
}

const isFile = (p: string): boolean => { try { return statSync(p).isFile() } catch { return false } }

/** Absolute path of `name`, or undefined. Absolute / relative-with-slash names are checked directly. */
export function findExecutable(name: string, searchPath: string = process.env.PATH ?? '', extraDirs: readonly string[] = []): string | undefined {
  if (name.includes('/') || name.includes('\\')) return isFile(name) ? name : undefined
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of [...searchPath.split(delimiter).filter(Boolean), ...extraDirs]) {
    for (const ext of exts) {
      const p = join(dir, name + ext)
      if (isFile(p)) return p
    }
  }
  return undefined
}

/** SIGTERM, then SIGKILL after `graceMs` (default 5 s) if the process is still there. Resolves when it exited. */
export function terminateChild(child: ChildProcess | undefined, graceMs = 5_000): Promise<void> {
  return new Promise((resolve) => {
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) { resolve(); return }
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* already gone */ } }, graceMs)
    timer.unref()
    child.once('exit', () => { clearTimeout(timer); resolve() })
    try { child.kill('SIGTERM') } catch { clearTimeout(timer); resolve() }
  })
}

/** One bounded `--version` call; used for detection (never starts a session). */
export function probeVersion(executable: string, args: readonly string[] = ['--version'], env: Record<string, string> = cleanEnv()): Promise<{ ok: boolean; version?: string }> {
  return new Promise((resolve) => {
    try {
      execFile(executable, [...args], { encoding: 'utf8', timeout: 10_000, env, windowsHide: true }, (error, stdout, stderr) => {
        const text = `${stdout}${stderr}`.split('\n').map((l) => l.trim()).find(Boolean)
        resolve({ ok: error === null, ...(text !== undefined ? { version: text } : {}) })
      })
    } catch { resolve({ ok: false }) }
  })
}
