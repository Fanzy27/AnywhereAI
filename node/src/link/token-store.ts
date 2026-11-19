/**
 * Device token storage. The token is a secret: file mode 0600, atomic write, never logged (dev-standards §3).
 * Own work. In Electron the caller may pass a safeStorage-backed implementation of `TokenStore` instead.
 */
import { z } from 'zod'
import { readJsonFile, writeFileAtomic } from '../fsutil.ts'

export interface StoredCredentials { deviceId: string; deviceToken: string; tokenId?: string | undefined; hubUrl: string }
export interface TokenStore { load(): StoredCredentials | undefined; save(c: StoredCredentials): void; clear(): void }

const Schema = z.object({ deviceId: z.string(), deviceToken: z.string(), tokenId: z.string().optional(), hubUrl: z.string() })

export function fileTokenStore(file: string): TokenStore {
  return {
    load: () => { const p = Schema.safeParse(readJsonFile(file)); return p.success ? p.data : undefined },
    save: (c) => { writeFileAtomic(file, JSON.stringify(c), 0o600) },
    clear: () => { writeFileAtomic(file, '{}', 0o600) },
  }
}
