/**
 * Test runner wrapper: boots ONE embedded Postgres 16, exports AA_TEST_PG_URL (admin URL) for the test files (each creates its own database),
 * runs the given command, then stops Postgres cleanly on normal exit or SIGINT/SIGTERM/SIGHUP so neither postmaster daemons
 * nor macOS SysV shared memory segments (kern.sysv.shmmni=32) leak. Usage: node scripts/with-pg.ts -- <command...>
 */
import { spawn } from 'node:child_process'
import { startEmbedded } from '../src/db/embedded.ts'

const cmd = process.argv.slice(process.argv.indexOf('--') + 1)
if (cmd.length === 0) { console.error('usage: with-pg.ts -- <command...>'); process.exit(2) }
const pg = await startEmbedded()
const child = spawn(cmd[0] as string, cmd.slice(1), { stdio: 'inherit', env: { ...process.env, AA_TEST_PG_URL: pg.url } })

let childExited = false
let stopping = false
let resolveChildExit: (() => void) | undefined
const childExitPromise = new Promise<void>((resolve) => { resolveChildExit = resolve })

const cleanupAndExit = async (code: number): Promise<void> => {
  if (stopping) return
  stopping = true
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.removeAllListeners(sig)
  try {
    await pg.stop()
  } catch { /* best effort */ }
  process.exitCode = code
}

const onSignal = (sig: NodeJS.Signals): void => {
  if (stopping) return
  if (!childExited && child.pid !== undefined) {
    try { child.kill(sig) } catch { /* already gone */ }
  }
  void (async () => {
    if (!childExited) {
      let timer: NodeJS.Timeout | undefined
      await Promise.race([
        childExitPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            if (!childExited && child.pid !== undefined) {
              try { child.kill('SIGKILL') } catch { /* already gone */ }
            }
            resolve()
          }, 5_000)
          timer.unref()
        }),
      ])
      if (timer) clearTimeout(timer)
    }
    const sigCode = sig === 'SIGINT' ? 130 : sig === 'SIGTERM' ? 143 : 129
    await cleanupAndExit(sigCode)
  })()
}

// Replace embedded-postgres's premature exit-hook signal listeners so we stop the child and PG cleanly in order.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.removeAllListeners(sig)
  process.on(sig, () => onSignal(sig))
}

child.on('exit', (code, sig) => {
  childExited = true
  resolveChildExit?.()
  void cleanupAndExit(code ?? (sig === 'SIGINT' ? 130 : sig === 'SIGTERM' ? 143 : 1))
})
child.on('error', () => {
  childExited = true
  resolveChildExit?.()
  void cleanupAndExit(1)
})
