/**
 * Lossless Chat <-> Terminal session handoff command builder.
 * Generates shell-safe commands to resume any structured or ACP coding agent session directly inside
 * the device PTY terminal (`TerminalTab`) with the exact working directory and native session/thread id.
 */

export interface TerminalHandoffInput {
  /** Agent id (may be namespaced as `<deviceId>:<agentId>` or bare `claude`/`codex`/`opencode`/...). */
  agentId: string
  /** Native engine session/thread ref (e.g. Claude session UUID, Codex thread id, ACP sessionId). */
  engineRef?: string | null
  /** Session working directory. */
  cwd?: string | null
}

export interface TerminalHandoffSpec {
  /** Human-friendly short label for the button/tooltip. */
  label: string
  /** Shell command to send to the PTY (without trailing newline). */
  command: string
  /** Normalized bare agent id (e.g. `claude`, `codex`, `opencode`). */
  agent: string
}

/** POSIX single-quote shell escaping: safe against arbitrary spaces, `$`, backticks, quotes, and newlines. */
export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/** Quote a working directory while preserving leading `~` / `~/` home expansion in POSIX shells. */
export function shellQuotePath(dir: string): string {
  if (dir === '~') return '"$HOME"'
  if (dir.startsWith('~/')) return `"$HOME"/${shellQuote(dir.slice(2))}`
  return shellQuote(dir)
}

export function normalizeAgentId(agentId: string): string {
  const tail = agentId.includes(':') ? agentId.split(':').pop() ?? agentId : agentId
  return tail.toLowerCase().trim()
}

/** Build the shell command to hand off a Chat session into the live device Terminal. */
export function buildResumeTerminalCommand(input: TerminalHandoffInput): TerminalHandoffSpec | null {
  const agent = normalizeAgentId(input.agentId)
  if (!agent || agent === 'dsh') return null
  const ref = input.engineRef?.trim() || undefined
  const cwd = input.cwd?.trim() || undefined

  let cliCmd: string | null = null
  let label = ''

  switch (agent) {
    case 'claude':
    case 'claude-acp':
      cliCmd = ref ? `claude --resume ${shellQuote(ref)}` : 'claude'
      label = ref ? 'Resume in Claude CLI' : 'Open Claude CLI'
      break
    case 'codex':
    case 'codex-acp':
      cliCmd = ref ? `codex resume ${shellQuote(ref)}` : 'codex'
      label = ref ? 'Resume in Codex CLI' : 'Open Codex CLI'
      break
    case 'gemini':
      cliCmd = ref ? `gemini --resume ${shellQuote(ref)}` : 'gemini'
      label = ref ? 'Resume in Gemini CLI' : 'Open Gemini CLI'
      break
    case 'antigravity':
      cliCmd = ref ? `agy --conversation ${shellQuote(ref)}` : 'agy'
      label = ref ? 'Resume in Antigravity CLI' : 'Open Antigravity CLI'
      break
    case 'opencode':
    case 'opencode2':
    case 'mimo':
      cliCmd = ref ? `${agent} -s ${shellQuote(ref)}` : agent
      label = ref ? `Resume in ${agent}` : `Open ${agent}`
      break
    case 'codebuddy':
      cliCmd = ref ? `codebuddy --resume ${shellQuote(ref)}` : 'codebuddy'
      label = ref ? 'Resume in CodeBuddy' : 'Open CodeBuddy'
      break
    case 'grok':
      cliCmd = ref ? `grok --resume ${shellQuote(ref)}` : 'grok'
      label = ref ? 'Resume in Grok CLI' : 'Open Grok CLI'
      break
    case 'cursor':
      cliCmd = ref ? `cursor-agent --resume ${shellQuote(ref)}` : 'cursor-agent'
      label = ref ? 'Resume in Cursor Agent' : 'Open Cursor Agent'
      break
    case 'kimi':
      cliCmd = ref ? `kimi --session ${shellQuote(ref)}` : 'kimi'
      label = ref ? 'Resume in Kimi CLI' : 'Open Kimi CLI'
      break
    case 'copilot':
      cliCmd = ref ? `copilot --resume ${shellQuote(ref)}` : 'copilot'
      label = ref ? 'Resume in Copilot CLI' : 'Open Copilot CLI'
      break
    case 'qwen-code':
      cliCmd = ref ? `qwen --resume ${shellQuote(ref)}` : 'qwen'
      label = ref ? 'Resume in Qwen Code' : 'Open Qwen Code'
      break
    case 'goose':
      cliCmd = ref ? `goose session -r --name ${shellQuote(ref)}` : 'goose session'
      label = ref ? 'Resume in Goose' : 'Open Goose'
      break
    case 'kiro':
      cliCmd = 'kiro-cli chat'
      label = 'Open Kiro CLI'
      break
    case 'qoder':
      cliCmd = 'qodercli'
      label = 'Open Qoder CLI'
      break
    case 'minimax-code':
      cliCmd = 'mcode'
      label = 'Open MiniMax Code'
      break
    case 'mistral-vibe':
      cliCmd = 'vibe'
      label = 'Open Mistral Vibe'
      break
    case 'junie':
      cliCmd = 'junie'
      label = 'Open Junie'
      break
    case 'iflow':
      cliCmd = 'iflow'
      label = 'Open iFlow CLI'
      break
    case 'hermes':
    case 'cline':
    case 'devin':
    case 'droid':
    case 'omp':
    case 'auggie':
    case 'kilo':
      cliCmd = agent
      label = `Open ${agent}`
      break
    default:
      return null
  }

  const command = cwd ? `cd ${shellQuotePath(cwd)} && ${cliCmd}` : cliCmd
  return { label, command, agent }
}
