/** Shared valid sample payloads. No personal paths/names/keys: all values are synthetic. */
export function nodeHello() {
  return {
    device: { id: 'dev-1', name: 'Test Laptop', platform: 'macos', os: { name: 'macOS', version: '15.0', arch: 'arm64' }, app: { name: 'AnywhereAI', version: '0.1.0' } },
    presence: { state: 'online', lastActivityAt: 1_700_000_000_000, active: true },
    tools: [{ name: 'fs.read', tier: 'read', scope: 'workspace', schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
    agents: [{
      id: 'agent-cc', kind: 'cli', name: 'Claude Code', engine: { runtime: 'claude', version: '2.1.0' }, state: 'ready',
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: true, resume: true },
    }],
    paths: {
      home: { path: '/tmp/aa-test/home', source: 'default' }, vault: { path: '/tmp/aa-test/vault', source: 'env' }, workspace: { path: '/tmp/aa-test/ws', source: 'locations' },
      denied: ['~/.dsh', '~/.claude', '~/.codex'],
    },
    revision: 1,
  }
}
export function helloParams() {
  return { protocolVersions: ['1.0'], deviceToken: 'tok_0123456789abcdef', client: { kind: 'node', name: 'anywhereai-node', version: '0.1.0' }, features: ['events.after', 'deliver'], node: nodeHello() }
}
