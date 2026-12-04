/**
 * Authenticated Fastify routes for self-hosted Hub local speech-to-text (`/api/v1/speech/*`).
 * Encapsulated scope grants a 6 MiB JSON body limit for base64-encoded 4 MiB PCM16 WAV payloads.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { Principal } from '../auth/service.ts'
import { HubSpeechError, type HubSpeechService } from './service.ts'

const SPEECH_JSON_BODY_LIMIT = 6 * 1024 * 1024

const TranscribeBody = z.object({
  audioBase64: z.string().min(1),
  language: z.string().max(32).optional(),
})

const ConfigBody = z.object({
  enabled: z.boolean().optional(),
  language: z.string().max(32).optional(),
  downloadSource: z.enum(['auto', 'huggingface', 'hf-mirror']).optional(),
  modelDir: z.string().max(4096).optional(),
  autoPromptDownload: z.boolean().optional(),
})

const ValidateDirBody = z.object({
  path: z.string().max(4096),
})

const PrepareBody = z.object({
  downloadSource: z.enum(['auto', 'huggingface', 'hf-mirror']).optional(),
  modelDir: z.string().max(4096).optional(),
}).optional()

function sendSpeechError(reply: FastifyReply, err: unknown) {
  if (err instanceof HubSpeechError) {
    return reply.code(err.httpStatus).send({ error: { code: err.code, message: err.message } })
  }
  const message = err instanceof Error ? err.message.slice(0, 240) : 'Speech operation failed'
  return reply.code(500).send({ error: { code: 'E_SPEECH_FAILED', message } })
}

export async function registerSpeechRoutes(
  app: FastifyInstance,
  deps: {
    service: HubSpeechService
    clientAuth: (req: FastifyRequest, need?: 'read' | 'write' | 'full') => Promise<Principal>
  },
): Promise<void> {
  await app.register(async (scoped) => {
    scoped.get('/api/v1/speech/status', async (req) => {
      await deps.clientAuth(req, 'read')
      return deps.service.status()
    })

    scoped.post('/api/v1/speech/config', async (req, reply) => {
      await deps.clientAuth(req, 'write')
      const parsed = ConfigBody.safeParse(req.body ?? {})
      if (!parsed.success) {
        return reply.code(400).send({ error: { code: 'E_VALIDATION', message: 'Invalid speech configuration body' } })
      }
      try {
        return await deps.service.configure({
          ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
          ...(parsed.data.language !== undefined ? { language: parsed.data.language } : {}),
          ...(parsed.data.downloadSource !== undefined ? { downloadSource: parsed.data.downloadSource } : {}),
          ...(parsed.data.modelDir !== undefined ? { modelDir: parsed.data.modelDir } : {}),
          ...(parsed.data.autoPromptDownload !== undefined ? { autoPromptDownload: parsed.data.autoPromptDownload } : {}),
        })
      } catch (err) {
        return sendSpeechError(reply, err)
      }
    })

    scoped.post('/api/v1/speech/validate-dir', async (req, reply) => {
      await deps.clientAuth(req, 'write')
      const parsed = ValidateDirBody.safeParse(req.body)
      if (!parsed.success) {
        return reply.code(400).send({ error: { code: 'E_VALIDATION', message: 'Invalid directory path body' } })
      }
      try {
        return await deps.service.validateDir(parsed.data.path)
      } catch (err) {
        return sendSpeechError(reply, err)
      }
    })

    scoped.post('/api/v1/speech/prepare', async (req, reply) => {
      await deps.clientAuth(req, 'write')
      const parsed = PrepareBody.safeParse(req.body ?? undefined)
      if (!parsed.success) {
        return reply.code(400).send({ error: { code: 'E_VALIDATION', message: 'Invalid prepare request body' } })
      }
      try {
        const d = parsed.data
        return await deps.service.startPrepare(d ? {
          ...(d.downloadSource !== undefined ? { downloadSource: d.downloadSource } : {}),
          ...(d.modelDir !== undefined ? { modelDir: d.modelDir } : {}),
        } : undefined)
      } catch (err) {
        return sendSpeechError(reply, err)
      }
    })

    scoped.post('/api/v1/speech/cancel-prepare', async (req, reply) => {
      await deps.clientAuth(req, 'write')
      try {
        return deps.service.cancelPrepare()
      } catch (err) {
        return sendSpeechError(reply, err)
      }
    })

    scoped.post('/api/v1/speech/unload', async (req, reply) => {
      await deps.clientAuth(req, 'write')
      try {
        return deps.service.unloadWorker()
      } catch (err) {
        return sendSpeechError(reply, err)
      }
    })

    scoped.post('/api/v1/speech/delete-models', async (req, reply) => {
      await deps.clientAuth(req, 'write')
      try {
        return await deps.service.deleteModels()
      } catch (err) {
        return sendSpeechError(reply, err)
      }
    })

    scoped.post('/api/v1/speech/transcribe', { bodyLimit: SPEECH_JSON_BODY_LIMIT }, async (req, reply) => {
      await deps.clientAuth(req, 'write')
      const parsed = TranscribeBody.safeParse(req.body)
      if (!parsed.success) {
        return reply.code(400).send({ error: { code: 'E_VALIDATION', message: 'Invalid speech transcription body' } })
      }
      try {
        return await deps.service.transcribe({
          audioBase64: parsed.data.audioBase64,
          ...(parsed.data.language !== undefined ? { language: parsed.data.language } : {}),
        })
      } catch (err) {
        return sendSpeechError(reply, err)
      }
    })
  })
}
