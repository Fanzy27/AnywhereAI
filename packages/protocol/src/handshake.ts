/**
 * Connection handshake + device pairing + token auth messages.
 * The version-list/selected-version shape is adapted from Agents-Anywhere contracts/protocol/1.1
 * (handshake-request / handshake-response, Apache-2.0, see NOTICE); pairing and token messages are our own design
 * (architecture.md: one-time pairing code from a logged-in device or the web admin page => device token; token stored hashed, revocable).
 *
 * Secrets: `deviceToken` and `pairingCode` are carried only in these params. Never log them: use redact()/describeFrame().
 */
import { z } from 'zod'
import { looseObject, Id, Seq, EpochMs, SecretString, IsoInstant } from './common.ts'
import { NodeHelloSchema, DeviceInfoSchema } from './node-hello.ts'

const VersionString = z.string().regex(/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/)

export const ClientInfoSchema = looseObject({
  kind: z.enum(['node', 'web', 'mobile', 'cli', 'mcp']),
  name: z.string().max(100).optional(),
  version: z.string().max(100),
})
export type ClientInfo = z.infer<typeof ClientInfoSchema>

/**
 * Capability level of a device/client token: read < write < full.
 *  - read:  look only (documents, sessions, events); cannot commit documents, deliver messages or change sessions.
 *  - write: read + commit documents (as agent for device tokens) + deliver / open / stop / archive sessions.
 *  - full:  write + create pairing codes (pair other devices) + revoke devices.
 * The admin token is always full. Source/system-session rights are NOT a scope: they stay with admin/client principals.
 */
export const TokenScopeSchema = z.enum(['read', 'write', 'full'])
export type TokenScope = z.infer<typeof TokenScopeSchema>
export const TOKEN_SCOPES: readonly TokenScope[] = TokenScopeSchema.options
export const DEFAULT_TOKEN_SCOPE: TokenScope = 'write'
const SCOPE_RANK: Record<TokenScope, number> = { read: 0, write: 1, full: 2 }
/** `have` grants at least what `need` asks for. */
export function scopeAtLeast(have: TokenScope, need: TokenScope): boolean { return SCOPE_RANK[have] >= SCOPE_RANK[need] }

/** `core.pair` — unauthenticated; exchanges a one-time pairing code for a device token. */
export const PairParamsSchema = looseObject({
  protocolVersions: z.array(VersionString).min(1).max(20),
  pairingCode: SecretString,
  device: DeviceInfoSchema,
  client: ClientInfoSchema,
})
export type PairParams = z.infer<typeof PairParamsSchema>

export const PairResultSchema = looseObject({
  selectedVersion: VersionString,
  deviceId: Id,
  /** Shown exactly once; the hub keeps only a hash. */
  deviceToken: SecretString,
  tokenId: Id,
  /** scope of the issued token (additive; absent = write, the pre-scope behaviour) */
  scope: TokenScopeSchema.optional(),
  issuedAt: EpochMs,
  expiresAt: EpochMs.optional(),
})
export type PairResult = z.infer<typeof PairResultSchema>

/** `core.pairing.create` — issued by an already-authenticated device/web admin session. */
/** `scope` = scope of the token the code will mint (default write). Only a `full` token (or admin) may call this method. */
export const PairingCreateParamsSchema = looseObject({ label: z.string().max(200).optional(), ttlSeconds: z.number().int().min(30).max(3_600).default(600), scope: TokenScopeSchema.default(DEFAULT_TOKEN_SCOPE) })
export const PairingCreateResultSchema = looseObject({ pairingCode: SecretString, expiresAt: EpochMs })

/** Per-session resume point the hub already holds; the device re-sends only what is newer. */
export const SessionCursorSchema = looseObject({
  sessionId: Id,
  lastSeq: Seq,
  lastSource: looseObject({ streamId: Id.optional(), seq: Seq, index: z.number().int().min(0).optional() }).optional(),
  /** Number of completed turns the hub already holds for this session (additive; seeds device turn ordinals after reconnect/adoption). */
  turnCount: z.number().int().min(0).optional(),
})

/** `core.hello` — first request on an authenticated connection. Carries the device token and the `NodeHello` declaration. */
export const HelloParamsSchema = looseObject({
  protocolVersions: z.array(VersionString).min(1).max(20),
  deviceToken: SecretString,
  client: ClientInfoSchema,
  features: z.array(z.string().max(60)).max(100).optional(),
  node: NodeHelloSchema,
})
export type HelloParams = z.infer<typeof HelloParamsSchema>

export const HelloResultSchema = looseObject({
  selectedVersion: VersionString,
  serverVersion: z.string().max(100),
  /** Negotiated features (intersection). */
  features: z.array(z.string().max(60)).max(100),
  deviceId: Id,
  connectionId: Id,
  serverTime: EpochMs,
  heartbeatMs: z.number().int().min(1_000),
  limits: looseObject({ maxFrameBytes: z.number().int().min(1_024), maxBatchEvents: z.number().int().min(1) }),
  cursors: z.array(SessionCursorSchema).max(5_000),
  /**
   * The hub's durable `node_rev` watermark for this device. A node restarts its own counter at 1, so it adopts this
   * value after hello; otherwise its later `core.node.update` frames (e.g. a freshly created Bot joining node.hello)
   * would be below the hub's watermark and silently ignored.
   */
  nodeRevision: z.number().int().min(0).optional(),
})
export type HelloResult = z.infer<typeof HelloResultSchema>

/** `node.auth.revoked` notification (hub → device): token was revoked; the connection is closed right after. */
export const AuthRevokedParamsSchema = looseObject({ reason: z.enum(['revoked', 'expired', 'device_removed']), at: IsoInstant.optional() })
