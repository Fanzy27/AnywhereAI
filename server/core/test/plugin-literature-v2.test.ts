/**
 * Integration tests for `community.literature` v2.0.0:
 *  1. `contributes.ui.navItems` surfaces in `GET /api/v1/plugins` when enabled and vanishes on disable;
 *  2. `POST /api/v1/plugins/community.literature/ai/assist` calls configured assistant callback on
 *     normal sessions, hard-blocks `sessionPrivacy === 'sensitive'` with 403, and rejects when disabled;
 *  3. `lit_compare_papers` via `/api/v1/mcp/gateway` & CRUD routes (`POST/PATCH/DELETE /papers`, `/annotations`).
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ADMIN, makeEnv, stopShared } from './helpers.ts'
import { buildServer } from '../src/http/server.ts'
import { loadConfig } from '../src/config.ts'
import { createRootLogger } from '../src/util/logger.ts'
import { installLiteraturePlugin, LITERATURE_PLUGIN_ID } from '../src/plugins/community-literature/index.ts'

after(async () => { await stopShared() })

describe('community.literature v2.0.0 microkernel navItems, API & AI assist', () => {
  test('exposes contributes.ui.navItems when enabled and hides it immediately when disabled', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-lit-v2-nav-'))
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    try {
      const installed = await installLiteraturePlugin(env.hub, { enabled: true })
      assert.equal(installed.state.papers.size, 0, 'clean installation must not auto-seed fake sample papers')

      const res1 = await env.app.inject({
        method: 'GET',
        url: '/api/v1/plugins',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(res1.statusCode, 200)
      const body1 = res1.json() as {
        ui: { navItems?: Array<{ pluginId: string; slug?: string; id: string; route: string; placement: string }> }
      }
      const litNav = body1.ui.navItems?.find((n) => n.pluginId === LITERATURE_PLUGIN_ID)
      assert.ok(litNav, 'expected community.literature navItem to be present when enabled')
      assert.equal(litNav.slug, 'lit')
      assert.equal(litNav.id, 'library')
      assert.equal(litNav.route, 'p/lit/library')
      assert.equal(litNav.placement, 'primary')

      // Disable community.literature -> navItems drops immediately
      await env.hub.plugins.disable(LITERATURE_PLUGIN_ID)
      const res2 = await env.app.inject({
        method: 'GET',
        url: '/api/v1/plugins',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(res2.statusCode, 200)
      const body2 = res2.json() as {
        ui: { navItems?: Array<{ pluginId: string }> }
      }
      assert.equal(body2.ui.navItems?.some((n) => n.pluginId === LITERATURE_PLUGIN_ID), false)
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('POST /api/v1/plugins/community.literature/ai/assist returns LLM answer & enforces sensitive privacy gate', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-lit-v2-ai-'))
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    const cfg = loadConfig({ AA_ADMIN_TOKEN: ADMIN, AA_DATA_DIR: dataDir })
    const log = createRootLogger({ level: 'silent' })
    const app = await buildServer({
      hub: env.hub,
      log,
      cfg,
      completeAssistantPrompt: async (input) => ({
        configured: true,
        text: `Grounded answer citing paper://chord-2025#p=2 for: ${input.userPrompt.slice(0, 40)}`,
        model: 'test-llm-v1',
      }),
    })
    try {
      await installLiteraturePlugin(env.hub, { enabled: true })

      // Seed real normal & sensitive sessions in DB so privacy enforcement is DB-authoritative
      const now = Date.now()
      await env.db.pool.query(
        `INSERT INTO sessions (id, agent_id, device_id, title, title_source, state, started_by, writes, privacy, kind, worker, created_at, last_at, last_read_at)
         VALUES
           ('ses_lit_ai_normal', 'chief', NULL, 'Normal', 'user', 'idle', 'you', TRUE, 'normal', 'normal', FALSE, $1, $1, $1),
           ('ses_lit_ai_sens', 'chief', NULL, 'Sensitive', 'user', 'idle', 'you', TRUE, 'sensitive', 'normal', FALSE, $1, $1, $1)`,
        [now],
      )

      // Normal session succeeds with strict schema (`systemPrompt`, `userPrompt`, `maxTokens`, `sessionId`)
      const okRes = await app.inject({
        method: 'POST',
        url: `/api/v1/plugins/${LITERATURE_PLUGIN_ID}/ai/assist`,
        headers: {
          authorization: `Bearer ${ADMIN}`,
          'content-type': 'application/json',
        },
        payload: {
          systemPrompt: 'Be concise.',
          userPrompt: 'Explain CHORD-mu and CHORD-phi.',
          maxTokens: 1400,
          sessionId: 'ses_lit_ai_normal',
        },
      })
      assert.equal(okRes.statusCode, 200)
      const okJson = okRes.json() as { ok: boolean; configured: boolean; text: string; model: string }
      assert.equal(okJson.ok, true)
      assert.equal(okJson.configured, true)
      assert.match(okJson.text, /paper:\/\/chord-2025#p=2/)
      assert.equal(okJson.model, 'test-llm-v1')

      // Client-claimed `sessionPrivacy` is strictly rejected by `.strict()` validation (400)
      const spoofRes = await app.inject({
        method: 'POST',
        url: `/api/v1/plugins/${LITERATURE_PLUGIN_ID}/ai/assist`,
        headers: {
          authorization: `Bearer ${ADMIN}`,
          'content-type': 'application/json',
        },
        payload: {
          systemPrompt: 'Be concise.',
          userPrompt: 'Spoof attempt',
          sessionPrivacy: 'normal',
        },
      })
      assert.equal(spoofRes.statusCode, 400)

      // Sensitive session (DB-authoritative via `sessionId`) is strictly blocked for non-official plugins (403)
      const privRes = await app.inject({
        method: 'POST',
        url: `/api/v1/plugins/${LITERATURE_PLUGIN_ID}/ai/assist`,
        headers: {
          authorization: `Bearer ${ADMIN}`,
          'content-type': 'application/json',
        },
        payload: {
          systemPrompt: 'Be concise.',
          userPrompt: 'Secret query',
          sessionId: 'ses_lit_ai_sens',
        },
      })
      assert.equal(privRes.statusCode, 403)

      // Disabled plugin is rejected
      await env.hub.plugins.disable(LITERATURE_PLUGIN_ID)
      const disRes = await app.inject({
        method: 'POST',
        url: `/api/v1/plugins/${LITERATURE_PLUGIN_ID}/ai/assist`,
        headers: {
          authorization: `Bearer ${ADMIN}`,
          'content-type': 'application/json',
        },
        payload: {
          systemPrompt: 'Be concise.',
          userPrompt: 'Hello',
        },
      })
      assert.equal(disRes.statusCode, 404)
      assert.equal((disRes.json() as { error?: { code?: string } }).error?.code, 'E_PLUGIN_DISABLED')
    } finally {
      await app.close()
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('supports lit_compare_papers via MCP gateway and CRUD routes for papers & annotations', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-lit-v2-crud-'))
    const env = await makeEnv({ AA_DATA_DIR: dataDir })
    try {
      await installLiteraturePlugin(env.hub, { enabled: true, seedSamplePapers: true })

      // Seed a normal session and invoke lit_compare_papers over MCP gateway
      const now = Date.now()
      const sid = 'ses_lit_v2_cmp'
      await env.db.pool.query(
        `INSERT INTO sessions (id, agent_id, device_id, title, title_source, state, started_by, writes, privacy, kind, worker, created_at, last_at, last_read_at)
         VALUES ($1, 'chief', NULL, 'Lit Compare', 'user', 'idle', 'you', TRUE, 'normal', 'normal', FALSE, $2, $2, $2)`,
        [sid, now],
      )
      await env.hub.toolEpochs.ensureActiveEpoch({ sessionId: sid, scopes: ['workspace_sessions'], sessionPrivacy: 'normal' })
      const tok = await env.hub.toolEpochs.ensureSessionGatewayToken(sid)

      const mcpRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/mcp/gateway',
        headers: { authorization: `Bearer ${tok.token}`, 'content-type': 'application/json' },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'lit_compare_papers',
            arguments: { paperIds: ['chord-2025', 'attention-is-all-you-need'], focus: 'methods' },
          },
        },
      })
      assert.equal(mcpRes.statusCode, 200)
      const mcpJson = mcpRes.json() as {
        result?: { isError?: boolean; structuredContent?: { papers?: Array<{ id: string }> } }
      }
      assert.notEqual(mcpJson.result?.isError, true)
      assert.deepEqual(
        mcpJson.result?.structuredContent?.papers?.map((p) => p.id),
        ['chord-2025', 'attention-is-all-you-need'],
      )

      // Create + annotate + delete a paper via plugin HTTP API
      const createRes = await env.app.inject({
        method: 'POST',
        url: `/api/v1/plugins/${LITERATURE_PLUGIN_ID}/api/papers`,
        headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
        payload: { id: 'dapo-2025', title: 'DAPO', authors: 'Yu et al.', year: '2025', venue: 'arXiv 2025' },
      })
      assert.equal(createRes.statusCode, 200)

      const annRes = await env.app.inject({
        method: 'POST',
        url: `/api/v1/plugins/${LITERATURE_PLUGIN_ID}/api/papers/dapo-2025/annotations`,
        headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
        payload: { page: 2, quote: 'Clip-Higher unlocks exploration.', note: 'Compare with CHORD' },
      })
      assert.equal(annRes.statusCode, 200)

      const delRes = await env.app.inject({
        method: 'DELETE',
        url: `/api/v1/plugins/${LITERATURE_PLUGIN_ID}/api/papers/dapo-2025`,
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(delRes.statusCode, 200)
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
