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
  name: z.string().trim().min(1).max(200),
  platform: z.string().trim().min(1).max(100),
  type: z.enum(['group', 'private']),
  groupId: z.string().max(200).optional(),
})
function chatLabConversation(m: z.infer<typeof ChatLabMeta>): string {
  const g = m.groupId?.trim()
  return g && g.length > 0 ? g : m.name
}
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
  const conv = chatLabConversation(m)
  const subj = Subject.safeParse({
    id: m.platform + ':' + m.type + ':' + conv,
    kind: m.type === 'group' ? 'group' : 'person',
    label: m.name,
  })
  if (!subj.success)
    throw new ProtocolError('E_VALIDATION', 'invalid ChatLab subject', {
      issues: subj.error.issues.map((i) => ({
        path: i.path.join('.'),
        code: i.code,
        message: i.message,
      })),
    })
  return { subjects: [subj.data] }
}
const ChatLab = z.object({
  chatlab: z.object({
    version: z.string().min(1),
    exportedAt: z.number().optional(),
    generator: z.string().optional(),
  }),
  meta: ChatLabMeta,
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
  const inputRes = ImportInput.safeParse(raw)
  if (!inputRes.success)
    throw new ProtocolError('E_VALIDATION', 'invalid import payload', {
      issues: inputRes.error.issues.map((i) => ({
        path: i.path.join('.'),
        code: i.code,
        message: i.message,
      })),
    })
  const input = inputRes.data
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
  const d = parsed.data
  const conversation = chatLabConversation(d.meta)
  const subject = previewChatLab(d).subjects[0]!
  const batch = EventBatch.safeParse({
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
  if (!batch.success)
    throw new ProtocolError('E_VALIDATION', 'invalid ChatLab batch', {
      issues: batch.error.issues.map((i) => ({
        path: i.path.join('.'),
        code: i.code,
        message: i.message,
      })),
    })
  return batch.data
}
