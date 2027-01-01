/** Owner-operated PTYs on the session's device. Raw output is separate from the Agent timeline. Own protocol. */
import { z } from 'zod'
import { Id } from './common.ts'

export const TerminalOwnerSchema = z.string().min(1).max(128)
const Owner = z.object({ sessionId: Id, ownerId: TerminalOwnerSchema })
const Terminal = Owner.extend({ terminalId: Id })
export const TerminalOpenParamsSchema = Owner.extend({
  terminalId: Id,
  cols: z.number().int().min(10).max(500).default(80), rows: z.number().int().min(2).max(300).default(24),
})
export const TerminalInfoSchema = z.object({ terminalId: Id, sessionId: Id, cwd: z.string().max(4096), shell: z.string().max(4096), pid: z.number().int().positive(), cols: z.number().int(), rows: z.number().int() })
export const TerminalInputParamsSchema = Terminal.extend({ inputId: Id, data: z.string().min(1).max(16_384) })
export const TerminalResizeParamsSchema = Terminal.extend({ cols: z.number().int().min(10).max(500), rows: z.number().int().min(2).max(300) })
export const TerminalReadParamsSchema = Terminal.extend({ after: z.number().int().nonnegative().default(0) })
export const TerminalReadResultSchema = z.object({
  terminalId: Id, cursor: z.number().int().nonnegative(), truncated: z.boolean(),
  chunks: z.array(z.object({ seq: z.number().int().positive(), data: z.string().max(32_768) })).max(32),
  status: z.enum(['running', 'exited']), exitCode: z.number().int().nullable(),
})
export const TerminalCloseParamsSchema = Terminal
export const TerminalOkSchema = z.object({ accepted: z.boolean() })
export const TerminalCloseResultSchema = z.object({ closed: z.boolean() })
export const TerminalHandoffParamsSchema = z.object({
  sessionId: Id,
})
export const TerminalHandoffResultSchema = z.object({
  mode: z.enum(['fork', 'resume']),
  command: z.string().min(1).max(8_192),
  forkRef: z.string().min(1).max(500).optional(),
  label: z.string().min(1).max(200).optional(),
})
export type TerminalInfo = z.infer<typeof TerminalInfoSchema>
export type TerminalReadResult = z.infer<typeof TerminalReadResultSchema>
export type TerminalHandoffParams = z.infer<typeof TerminalHandoffParamsSchema>
export type TerminalHandoffResult = z.infer<typeof TerminalHandoffResultSchema>
