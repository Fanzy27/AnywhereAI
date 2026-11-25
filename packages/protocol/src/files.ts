/**
 * Read-only file access for the right-hand inspector (Files tab): the agent's presented files and files the owner opens
 * themselves. The DEVICE performs the read (its workspace scopes apply); the hub only forwards. Own work.
 */
import { z } from 'zod'
import { looseObject } from './common.ts'

/** `node.file.read` params. A relative path is rejected by the device (paths are device-absolute). */
export const FileReadParamsSchema = looseObject({
  path: z.string().min(1).max(4_000),
  /** Defaults to the device's own read cap (1 MiB). */
  maxBytes: z.number().int().min(1).max(1_048_576).optional(),
})
export type FileReadParams = z.infer<typeof FileReadParamsSchema>

export const FileReadResultSchema = looseObject({
  path: z.string().max(4_000),
  text: z.string(),
  bytes: z.number().int().nonnegative(),
  /** The file is larger than the returned window (a viewer can say so, never pretend it is complete). */
  truncated: z.boolean(),
})
export type FileReadResult = z.infer<typeof FileReadResultSchema>

/** `node.file.list` params: one directory inside the device workspace/home scopes. */
export const FileListParamsSchema = looseObject({ path: z.string().min(1).max(4_000) })
export type FileListParams = z.infer<typeof FileListParamsSchema>

export const FileEntrySchema = looseObject({
  name: z.string().min(1).max(1_000),
  kind: z.enum(['file', 'dir', 'symlink', 'other']),
})
export type FileEntry = z.infer<typeof FileEntrySchema>

export const FileListResultSchema = looseObject({
  path: z.string().max(4_000),
  entries: z.array(FileEntrySchema).max(2_000),
  truncated: z.boolean(),
})
export type FileListResult = z.infer<typeof FileListResultSchema>
