/**
 * Kernel Project-Bot Bindings service (`project_bot_bindings`).
 *
 * Supports multi-plugin project Bots (`PRIMARY KEY (project_id, bot_id)`, indexed by `template_id`,
 * with partial unique constraint enforcing at most one binding per `(project_id, template_id)` when
 * `cardinality = 'per_project'`, while allowing multiple bindings for `cardinality = 'multi'`).
 */
import type { Db, SqlRunner } from '../db/pool.ts'

export type BotBindingCardinality = 'singleton' | 'per_project' | 'multi'

export interface ProjectBotBindingRow {
  project_id: string
  bot_id: string
  template_id: string
  cardinality: BotBindingCardinality
  enabled: boolean
  config_override: Record<string, unknown>
  created_at: number
  updated_at: number
}

export interface ProjectBotBinding {
  projectId: string
  botId: string
  templateId: string
  cardinality: BotBindingCardinality
  enabled: boolean
  configOverride: Record<string, unknown>
  createdAt: number
  updatedAt: number
}

export interface UpsertProjectBotBindingInput {
  projectId: string
  botId: string
  templateId: string
  cardinality?: BotBindingCardinality | undefined
  enabled?: boolean | undefined
  configOverride?: Record<string, unknown> | undefined
  now?: number | undefined
}

function rowToBinding(r: ProjectBotBindingRow): ProjectBotBinding {
  return {
    projectId: r.project_id,
    botId: r.bot_id,
    templateId: r.template_id,
    cardinality: r.cardinality,
    enabled: Boolean(r.enabled),
    configOverride: r.config_override && typeof r.config_override === 'object' ? r.config_override : {},
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  }
}

export class ProjectBotBindingService {
  private readonly db: Db
  private readonly now: () => number

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  async bind(input: UpsertProjectBotBindingInput, q: SqlRunner = this.db): Promise<ProjectBotBinding> {
    const now = input.now ?? this.now()
    const cardinality: BotBindingCardinality = input.cardinality ?? 'per_project'
    const enabled = input.enabled ?? true
    const res = await q.query<ProjectBotBindingRow>(
      `INSERT INTO project_bot_bindings (
         project_id, bot_id, template_id, cardinality, enabled, config_override, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $7)
       ON CONFLICT (project_id, bot_id) DO UPDATE
         SET template_id = EXCLUDED.template_id,
             cardinality = EXCLUDED.cardinality,
             enabled = EXCLUDED.enabled,
             config_override = EXCLUDED.config_override,
             updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        input.projectId.trim(),
        input.botId.trim(),
        input.templateId.trim(),
        cardinality,
        enabled,
        JSON.stringify(input.configOverride ?? {}),
        now,
      ],
    )
    return rowToBinding(res.rows[0]!)
  }

  async unbind(projectId: string, botId: string, q: SqlRunner = this.db): Promise<boolean> {
    const res = await q.query(
      `DELETE FROM project_bot_bindings WHERE project_id = $1 AND bot_id = $2`,
      [projectId.trim(), botId.trim()],
    )
    return (res.rowCount ?? 0) > 0
  }

  async setEnabled(projectId: string, botId: string, enabled: boolean, now = this.now()): Promise<ProjectBotBinding | null> {
    const res = await this.db.query<ProjectBotBindingRow>(
      `UPDATE project_bot_bindings SET enabled = $3, updated_at = $4 WHERE project_id = $1 AND bot_id = $2 RETURNING *`,
      [projectId.trim(), botId.trim(), enabled, now],
    )
    return res.rows[0] ? rowToBinding(res.rows[0]) : null
  }

  async listByProject(projectId: string): Promise<ProjectBotBinding[]> {
    const res = await this.db.query<ProjectBotBindingRow>(
      `SELECT * FROM project_bot_bindings WHERE project_id = $1 ORDER BY created_at ASC, bot_id ASC`,
      [projectId.trim()],
    )
    return res.rows.map(rowToBinding)
  }

  async listByBot(botId: string): Promise<ProjectBotBinding[]> {
    const res = await this.db.query<ProjectBotBindingRow>(
      `SELECT * FROM project_bot_bindings WHERE bot_id = $1 ORDER BY created_at ASC, project_id ASC`,
      [botId.trim()],
    )
    return res.rows.map(rowToBinding)
  }

  async listByTemplate(templateId: string): Promise<ProjectBotBinding[]> {
    const res = await this.db.query<ProjectBotBindingRow>(
      `SELECT * FROM project_bot_bindings WHERE template_id = $1 ORDER BY created_at ASC, project_id ASC`,
      [templateId.trim()],
    )
    return res.rows.map(rowToBinding)
  }
}
