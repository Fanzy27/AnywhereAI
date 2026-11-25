/** Own format adapter based on published ChatLab fields; no WeFlow code copied. */
import { z } from 'zod'
import { ProtocolError } from '@anywhereai/protocol'
import {
  EventBatch,
  ImportInput,
  Subject,
  type SourceSubject,
} from './types.ts'
const ChatLabMeta = z.object({
  name: z.string().min(1).max(200),
  platform: z.string().min(1).max(100),
  type: z.enum(['group', 'private']),
  groupId: z.string().min(1).max(200).optional(),
})
export function previewChatLab(data: unknown): { subjects: SourceSubject[] } {
  const r = z
    .object({
      chatlab: z.object({ version: z.string().min(1) }),
      meta: ChatLabMeta,
    })
    .safeParse(data)
  if (!r.success)
    throw new ProtocolError('E_VALIDATION', 'invalid ChatLab catalog', {
      issues: r.error.issues.map((i) => ({
        path: i.path.join('.'),
        code: i.code,
        message: i.message,
      })),
    })
  const m = r.data.meta
  return {
    subjects: [
      Subject.parse({
        id: m.platform + ':' + m.type + ':' + (m.groupId ?? m.name),
        kind: m.type === 'group' ? 'group' : 'person',
        label: m.name,
      }),
    ],
  }
}
const ChatLab = z.object({
  chatlab: z.object({
    version: z.string().min(1),
    exportedAt: z.number().optional(),
    generator: z.string().optional(),
  }),
  meta: z.object({
    name: z.string().min(1).max(200),
    platform: z.string().min(1).max(100),
    type: z.enum(['group', 'private']),
    groupId: z.string().max(200).optional(),
  }),
  members: z
    .array(z.object({ platformId: z.string(), accountName: z.string() }))
    .max(20000)
    .optional(),
  messages: z
    .array(
      z.object({
        sender: z.string().max(300),
        accountName: z.string().max(300).optional(),
        timestamp: z.number().int().nonnegative().max(253402300799),
        type: z.number().int(),
        content: z.string().min(1).max(100000),
        platformMessageId: z.string().min(1).max(200),
        replyToMessageId: z.string().optional(),
      }),
    )
    .min(1)
    .max(500),
})
export function parseImport(raw: unknown): z.infer<typeof EventBatch> {
  const input = ImportInput.parse(raw)
  if (input.format === 'normalized') return { events: input.events }
  const parsed = ChatLab.safeParse(input.data)
  if (!parsed.success)
    throw new ProtocolError(
      'E_VALIDATION',
      'unsupported or invalid ChatLab export',
      {
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          code: i.code,
          message: i.message,
        })),
        hint: 'export a batch of <=500 nonempty text messages; platformMessageId is required; null media bodies are not supported',
      },
    )
  const d = parsed.data,
    conversation = d.meta.groupId ?? d.meta.name
  const subject = previewChatLab(d).subjects[0]!
  return EventBatch.parse({
    events: d.messages.map((m) => {
      const id = m.platformMessageId
      return {
        externalId: d.meta.platform + ':' + conversation + ':' + id,
        occurredAt: new Date(m.timestamp * 1000).toISOString(),
        kind: 'message',
        actor: m.accountName ?? m.sender,
        conversation,
        text: m.content,
        subject,
      }
    }),
  })
}
