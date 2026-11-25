import { test } from 'node:test'
import { createCodexAdapter } from './src/adapters/codex.ts'
import { fileURLToPath } from 'node:url'
const FAKE = fileURLToPath(new URL('./test/fake/fake-codex.mjs', import.meta.url))
test('catalog', async () => {
  const a = createCodexAdapter({ command: process.execPath, args: [FAKE], env: { FAKE_CODEX_LOG: '/tmp/fake-calls.jsonl' } })
  const cat = await a.catalog!()
  console.log('CATALOG', JSON.stringify(cat))
})
