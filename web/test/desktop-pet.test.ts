import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDesktopPetSnapshot, extractPetChatMessages, isWithinQuietHours } from '../src/lib/desktopPet.ts'

test('isWithinQuietHours handles daytime and overnight wrap-around ranges', () => {
  assert.equal(isWithinQuietHours(new Date(2026, 11, 2, 23, 15), { from: '22:00', to: '08:00' }), true)
  assert.equal(isWithinQuietHours(new Date(2026, 11, 2, 7, 30), { from: '22:00', to: '08:00' }), true)
  assert.equal(isWithinQuietHours(new Date(2026, 11, 2, 14, 0), { from: '22:00', to: '08:00' }), false)
  assert.equal(isWithinQuietHours(new Date(2026, 11, 2, 13, 0), { from: '12:00', to: '14:00' }), true)
})

test('extractPetChatMessages filters transcript nodes down to user & assistant bubbles with attachment summaries', () => {
  const msgs = extractPetChatMessages([
    { k: 'thought', id: 'th1', text: 'internal', streaming: false, at: 1, turn: 1 },
    {
      k: 'user',
      id: 'u1',
      text: 'Fix this build error',
      from: 'you',
      at: 10,
      attachments: [{ id: 'a1', name: 'err.png', kind: 'image', mediaType: 'image/png' }],
    },
    { k: 'assistant', id: 'a1', text: 'Checked desktopPet.ts:289', streaming: true, at: 20, turn: 1 },
  ])
  assert.equal(msgs.length, 2)
  assert.equal(msgs[0]?.role, 'user')
  assert.equal(msgs[0]?.attachments?.[0]?.name, 'err.png')
  assert.equal(msgs[1]?.role, 'agent')
  assert.equal(msgs[1]?.streaming, true)
})

test('buildDesktopPetSnapshot prioritizes waiting approvals, chief messages, incoming alerts, overdue todos, and quiet sleep', () => {
  const now = new Date(2026, 11, 2, 13, 50, 0) // 2026-12-02 13:50

  // 1. Live waiting approval takes top priority -> petMood = waiting
  const withApproval = buildDesktopPetSnapshot({
    now,
    lang: 'zh',
    theme: 'light',
    accent: 'terracotta',
    live: true,
    quietHours: { from: '22:00', to: '08:00' },
    agents: [{
      id: 'a_chief', name: 'Anywhere', role: 'Chief', kind: 'super', deviceId: null,
      state: 'working', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' },
    }],
    sessions: [{
      id: 's_chief', agentId: 'a_chief', title: 'Chief', state: 'running',
      startedBy: 'you', writes: true, lastAt: now.toISOString(),
    }],
    todos: [
      { id: 'td_later', text: 'Later task', done: false, by: 'human', doc: { path: 'inbox/tasks', line: 1 }, due: '2026-12-05' },
      { id: 'td_over', text: 'Overdue task', done: false, by: 'human', doc: { path: 'inbox/tasks', line: 2 }, due: '2026-12-01' },
      { id: 'td_today', text: 'Today task', done: false, by: 'human', doc: { path: 'inbox/tasks', line: 3 }, due: '2026-12-02' },
      { id: 'td_done', text: 'Done task', done: true, by: 'human', doc: { path: 'inbox/tasks', line: 4 }, due: '2026-12-02' },
    ],
    events: [{
      id: 'ev1', title: 'Design Review',
      start: new Date(2026, 11, 2, 14, 0, 0).toISOString(),
      end: new Date(2026, 11, 2, 14, 45, 0).toISOString(),
      source: 'manual', status: 'confirmed',
    }],
    demoInbox: [],
    liveInbox: [{
      sessionId: 's_chief', agentId: 'a_chief', requestId: 'req_1', kind: 'approval',
      action: 'Run tests', detail: 'npm test', askedAt: now.getTime(),
      options: [
        { id: 'allow', kind: 'allow_once', name: '允许一次' },
        { id: 'deny', kind: 'deny', name: '拒绝' },
      ],
    }],
    serverReminders: [],
    chiefMessages: [{ id: 'm1', role: 'agent', text: 'Ready to help', at: now.getTime() }],
    incomingMessages: [{ id: 'inc1', sessionId: 's_chief', agentName: 'Anywhere', text: 'Build finished', at: now.getTime(), isChief: true }],
  })

  assert.equal(withApproval.petMood, 'waiting')
  assert.equal(withApproval.waitingCount, 1)
  assert.equal(withApproval.waiting[0]?.requestId, 'req_1')
  assert.equal(withApproval.openTodoCount, 3)
  assert.equal(withApproval.todos[0]?.id, 'td_over')
  assert.equal(withApproval.todos[0]?.overdue, true)
  assert.equal(withApproval.todos[1]?.id, 'td_today')
  assert.equal(withApproval.upcomingAlert?.kind, 'event')
  assert.equal(withApproval.chiefSessionId, 's_chief')
  assert.equal(withApproval.chiefMessages.length, 1)
  assert.equal(withApproval.incomingMessages.length, 1)

  // 2. Quiet hours with nothing waiting or running -> petMood = sleep
  const quietNight = buildDesktopPetSnapshot({
    now: new Date(2026, 11, 2, 23, 30, 0),
    lang: 'en',
    theme: 'dark',
    accent: 'sage',
    live: true,
    quietHours: { from: '22:00', to: '08:00' },
    agents: [],
    sessions: [],
    todos: [],
    events: [],
    demoInbox: [],
    liveInbox: [],
    serverReminders: [],
  })
  assert.equal(quietNight.petMood, 'sleep')
  assert.equal(quietNight.quietNow, true)
  assert.equal(quietNight.theme, 'dark')
  assert.equal(quietNight.accent, '#3d7a60')
})
