/**
 * Test runner wrapper: boots ONE embedded Postgres 16, exports AA_TEST_PG_URL (admin URL) for the test files (each creates its own database),
 * runs the given command, then stops Postgres. Usage: node scripts/with-pg.ts -- <command...>
 */
import { spawn } from 'node:child_process'
import { startEmbedded } from '../src/db/embedded.ts'

const cmd = process.argv.slice(process.argv.indexOf('--') + 1)
if (cmd.length === 0) { console.error('usage: with-pg.ts -- <command...>'); process.exit(2) }
const pg = await startEmbedded()
const child = spawn(cmd[0] as string, cmd.slice(1), { stdio: 'inherit', env: { ...process.env, AA_TEST_PG_URL: pg.url } })
const stop = async (code: number): Promise<never> => { await pg.stop(); process.exit(code) }
child.on('exit', (code, sig) => void stop(code ?? (sig ? 1 : 0)))
process.on('SIGINT', () => child.kill('SIGINT'))
