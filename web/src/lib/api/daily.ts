/**
 * SQL Single-SSOT Daily API Client (`anywhere.daily`, `/api/v1/daily/*`, `0.2.0` Phase 3).
 */
import { hubClient } from './index'
import type { HubClient } from './client'

export interface DailyTodoDto {
  id: string
  title: string
  notes: string
  state: 'todo' | 'doing' | 'waiting' | 'blocked' | 'done' | 'cancelled'
  done: boolean
  priority?: 'p0' | 'p1' | 'p2' | 'p3'
  dueDate?: string
  projectId?: string
  sensitivity: 'public' | 'private' | 'sealed'
  sourceDocPath?: string
  createdAt: number
  updatedAt: number
  aliases?: string[]
}

export interface DailyEventDto {
  id: string
  title: string
  startAt: string
  endAt?: string
  allDay: boolean
  location?: string
  attendees: string[]
  projectId?: string
  status: 'confirmed' | 'tentative' | 'cancelled'
  sensitivity: 'public' | 'private' | 'sealed'
  createdAt: number
  updatedAt: number
}

export interface DailyMigrationStatusDto {
  status: 'pending' | 'dry_run' | 'migrated' | 'reverted'
  todosImported: number
  aliasesCreated: number
  eventsImported: number
  linksRebuilt: number
  changesetId: string | null
  migratedAt: number | null
}

export async function fetchDailyTodos(client: Pick<HubClient, 'get'> = hubClient): Promise<{ todos: DailyTodoDto[] }> {
  return client.get<{ todos: DailyTodoDto[] }>('/api/v1/daily/todos')
}

export async function createDailyTodo(
  body: { title: string; dueDate?: string; priority?: 'p0' | 'p1' | 'p2' | 'p3'; projectId?: string; notes?: string },
  client: Pick<HubClient, 'post'> = hubClient,
): Promise<{ todo: DailyTodoDto }> {
  return client.post<{ todo: DailyTodoDto }>('/api/v1/daily/todos', body)
}

export async function patchDailyTodo(
  id: string,
  body: Partial<Pick<DailyTodoDto, 'title' | 'notes' | 'state' | 'done' | 'priority' | 'dueDate' | 'projectId'>>,
  client: Pick<HubClient, 'patch'> = hubClient,
): Promise<{ todo: DailyTodoDto }> {
  return client.patch<{ todo: DailyTodoDto }>(`/api/v1/daily/todos/${encodeURIComponent(id)}`, body)
}

export async function deleteDailyTodo(id: string, client: Pick<HubClient, 'delete'> = hubClient): Promise<{ ok: boolean }> {
  return client.delete<{ ok: boolean }>(`/api/v1/daily/todos/${encodeURIComponent(id)}`)
}

export async function fetchDailyEvents(client: Pick<HubClient, 'get'> = hubClient): Promise<{ events: DailyEventDto[] }> {
  return client.get<{ events: DailyEventDto[] }>('/api/v1/daily/events')
}

export async function fetchDailyMigrationStatus(client: Pick<HubClient, 'get'> = hubClient): Promise<DailyMigrationStatusDto> {
  return client.get<DailyMigrationStatusDto>('/api/v1/daily/migrate/status')
}

export async function runDailyMigrationApi(
  dryRun: boolean,
  client: Pick<HubClient, 'post'> = hubClient,
): Promise<Record<string, unknown>> {
  return client.post<Record<string, unknown>>(dryRun ? '/api/v1/daily/migrate/preview' : '/api/v1/daily/migrate/run', {})
}
