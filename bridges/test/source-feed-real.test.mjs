// Own real Core/PG/socket/bridge tests. Synthetic exports only; no third-party accounts.
import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { makeEnv, stopShared, waitFor } from '../../server/core/test/helpers.ts'
let dir, env, sourceId, token
const children = new Set(),
  output = []
const group = {
  id: 'wechat:group:scope-test',
  kind: 'group',
  label: 'Synthetic scope group',
}
const data = {
  chatlab: { version: '0.0.2' },
  meta: {
    platform: 'wechat',
    type: 'group',
    name: group.label,
    groupId: 'scope-test',
  },
  messages: [
    {
      sender: 'synthetic',
      timestamp: 1763632800,
      type: 0,
      content: 'Synthetic body outside initial scope',
      platformMessageId: 'scope-message-1',
    },
  ],
}
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aa-source-feed-real-'))
  await mkdir(join(dir, 'home'))
  env = await makeEnv({ AA_DATA_DIR: join(dir, 'data') })
  const r = await env.http('POST', '/api/v1/sources', {
    body: {
      kind: 'wechat',
      name: 'Synthetic scope test',
      connectionMode: 'bridge',
      monitoring: {
        mode: 'selected',
        targets: [{ ...group, id: 'other-group', enabled: true, note: '' }],
      },
    },
  })
  assert.equal(r.status, 201)
  sourceId = r.body.source.id
  token = r.body.token
})
after(async () => {
  await Promise.all(
    [...children].map(
      (child) =>
        new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null)
            return resolve()
          const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
          child.once('exit', () => {
            clearTimeout(timer)
            resolve()
          })
          child.kill('SIGTERM')
        }),
    ),
  )
  await env?.close()
  await stopShared()
  if (dir) await rm(dir, { recursive: true, force: true })
})
function run(file, { watch = false, config } = {}) {
  const child = spawn(
    process.execPath,
    [
      new URL('../source-feed.mjs', import.meta.url).pathname,
      file,
      ...(watch ? ['--watch'] : []),
    ],
    {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: join(dir, 'home'),
        ...(config
          ? { AA_SOURCE_CONFIG_FILE: config }
          : { AA_HUB_URL: env.base, AA_SOURCE_TOKEN: token }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  children.add(child)
  let stdout = '',
    stderr = ''
  child.stdout.on('data', (b) => {
    stdout += b
    output.push(String(b))
  })
  child.stderr.on('data', (b) => {
    stderr += b
    output.push(String(b))
  })
  const done = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      children.delete(child)
      resolve({ code, signal, stdout, stderr })
    })
  })
  return {
    child,
    done,
    get stdout() {
      return stdout
    },
  }
}
test('unselected file only reports catalog; scope update resends unchanged file after real 30 second poll', async () => {
  const file = join(dir, 'chatlab.json')
  await writeFile(file, JSON.stringify(data))
  let importCalls = 0
  const observe = (req) => {
    if (req.url === '/api/v1/ingest/import') importCalls++
  }
  env.app.server.prependListener('request', observe)
  const bridge = run(file, { watch: true })
  try {
    await waitFor(() => bridge.stdout.includes('export_filtered'), 5000, 50)
    assert.equal(
      importCalls,
      0,
      'unselected body must not cross the real socket',
    )
    const initial = await env.http('GET', `/api/v1/sources/${sourceId}/events`)
    assert.equal(initial.body.events.length, 0)
    const catalog = await env.http('GET', `/api/v1/sources/${sourceId}/catalog`)
    assert.equal(catalog.status, 200)
    assert.ok(catalog.body.subjects.some((s) => s.id === group.id))
    assert.ok(!JSON.stringify(catalog.body).includes(data.messages[0].content))
    assert.equal(
      (
        await env.http('PATCH', `/api/v1/sources/${sourceId}`, {
          body: {
            monitoring: {
              mode: 'selected',
              targets: [{ ...group, enabled: true, note: 'Context only.' }],
            },
          },
        })
      ).status,
      200,
    )
    await waitFor(
      async () => {
        const r = await env.http('GET', `/api/v1/sources/${sourceId}/events`)
        assert.equal(r.status, 200)
        return r.body.events.length === 1
      },
      40000,
      500,
    )
    assert.equal(importCalls, 1)
    assert.ok(bridge.stdout.includes('export_received'))
  } finally {
    env.app.server.removeListener('request', observe)
    bridge.child.kill('SIGTERM')
    const end = await bridge.done
    assert.equal(end.code, 0)
    assert.throws(() => process.kill(bridge.child.pid, 0), { code: 'ESRCH' })
  }
})
test('downloaded config starts a real bridge without token env; replay stays one event and output is secret-free', async () => {
  const file = join(dir, 'chatlab.json'),
    config = join(dir, 'source-connection.json')
  await writeFile(file,JSON.stringify(data))
  await env.http('PATCH',`/api/v1/sources/${sourceId}`,{body:{monitoring:{mode:'selected',targets:[{...group,enabled:true,note:''}]}}})
  const initial=await run(file).done
  assert.equal(initial.code,0,initial.stderr)
  await writeFile(
    config,
    JSON.stringify({
      protocolVersion: '1',
      hubUrl: env.base,
      token,
      format: 'chatlab',
    }),
    { mode: 0o600 },
  )
  const r = await run(file, { config }).done
  assert.equal(r.code, 0, r.stderr)
  assert.equal(JSON.parse(r.stdout).duplicates, 1)
  const events = await env.http('GET', `/api/v1/sources/${sourceId}/events`)
  assert.equal(events.body.events.length, 1)
  assert.ok(!output.join('').includes(token))
  assert.ok(!output.join('').includes(data.messages[0].content))
})
