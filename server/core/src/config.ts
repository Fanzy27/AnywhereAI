/** Server config: everything from env (data-locations.md §2 server side: AA_DATA_DIR). Zod-validated, no personal paths. */
import { z } from 'zod'
import { homedir } from 'node:os'
import { isAbsolute, resolve, sep, parse } from 'node:path'

const int = (def: number, min: number, max: number) => z.coerce.number().int().min(min).max(max).default(def)
const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1')

export const ConfigSchema = z.object({
  AA_DATA_DIR: z.string().min(1),
  AA_DB_URL: z.string().min(1).optional(),
  AA_HOST: z.string().default('127.0.0.1'),
  AA_PORT: int(8787, 0, 65_535),
  AA_ADMIN_TOKEN: z.string().min(24).max(256).optional(),
  AA_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  AA_TRUST_PROXY: bool.default(false),
  AA_HEARTBEAT_MS: int(20_000, 1_000, 300_000),
  AA_HELLO_TIMEOUT_MS: int(10_000, 500, 120_000),
  AA_RPC_TIMEOUT_MS: int(30_000, 100, 600_000),
  AA_MAX_FRAME_BYTES: int(1_048_576, 4_096, 16_777_216),
  AA_SOCKET_MAX_BUFFER: int(4_194_304, 16_384, 268_435_456),
  AA_PAIRING_TTL_SEC: int(600, 30, 3_600),
  AA_CATCHUP_MAX_EVENTS: int(50_000, 100, 5_000_000),
  AA_COALESCE_MS: int(33, 0, 1_000),
  AA_STREAM_MAX_BACKLOG: int(1_048_576, 1_024, 268_435_456),
  AA_REST_RATE_PER_MIN: int(600, 10, 100_000),
  /** document writes (commit / revert / approvals / mark-read) per principal per minute */
  AA_DOC_WRITES_PER_MIN: int(120, 1, 100_000),
  AA_MAINT_INTERVAL_MS: int(3_600_000, 1_000, 86_400_000),
  AA_TICKET_SWEEP_MS: int(60_000, 1_000, 3_600_000),
  AA_RAW_RETENTION_DAYS: int(30, 1, 3_650),
  AA_IDEMPOTENCY_TTL_HOURS: int(48, 1, 8_760),
  AA_PAIRING_RETENTION_HOURS: int(24, 1, 8_760),
  /** finished answer_ledger / deliveries / tool_requests rows older than this many days are deleted (maintenance job `ledgers`) */
  AA_LEDGER_TTL_DAYS: int(7, 1, 3_650),
  /** device is "degraded" in digest freshness after being offline this long */
  AA_DIGEST_OFFLINE_DEGRADED_MIN: int(10, 1, 10_080),
  /** Chief permission tier of a device that has no explicit tier row */
  AA_CHIEF_DEFAULT_TIER: z.enum(['none', 'read', 'act']).default('act'),
  AA_CHIEF_MAX_INFLIGHT: int(8, 1, 1_000),
  AA_CHIEF_ASK_PER_HOUR: int(30, 1, 100_000),
  AA_CHIEF_CALLS_PER_MIN: int(120, 1, 100_000),
  /** a running session without new events for this long is reported to the Chief as stuck */
  AA_CHIEF_STUCK_MIN: int(15, 1, 10_080),
  AA_CHIEF_BOARD_CHARS: int(2_500, 500, 20_000),
  AA_PGVECTOR: bool.default(false),
  AA_SETUP_MAX_FAILURES: int(5, 1, 100),
  AA_SETUP_LOCK_SEC: int(900, 10, 86_400),
})
export type Config = Omit<z.infer<typeof ConfigSchema>, 'AA_DB_URL' | 'AA_ADMIN_TOKEN'> & { AA_DB_URL: string | undefined; AA_ADMIN_TOKEN: string | undefined }

/** data-locations.md §2: reject disk roots, the home dir itself and other tools' dirs. */
export function validateDataDir(dir: string): string {
  if (!isAbsolute(dir)) throw new Error('AA_DATA_DIR must be an absolute path')
  const p = resolve(dir)
  if (p === parse(p).root) throw new Error('AA_DATA_DIR must not be a disk root')
  const home = homedir()
  if (p === home) throw new Error('AA_DATA_DIR must not be the home directory itself')
  for (const bad of ['.dsh', '.claude', '.codex']) {
    const b = resolve(home, bad)
    if (p === b || p.startsWith(b + sep)) throw new Error(`AA_DATA_DIR must not be inside ~/${bad}`)
  }
  return p
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // compose passes unset variables as empty strings: treat '' as unset
  const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''))
  const r = ConfigSchema.safeParse(clean)
  if (!r.success) throw new Error('invalid configuration: ' + r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '))
  return { ...r.data, AA_DATA_DIR: validateDataDir(r.data.AA_DATA_DIR), AA_DB_URL: r.data.AA_DB_URL, AA_ADMIN_TOKEN: r.data.AA_ADMIN_TOKEN }
}
