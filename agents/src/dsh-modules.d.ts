// dsh is a pinned peer resolved at run time by the dsh installation; we only type what we use.
declare module '@deepseek-ai/dsh-llm' {
  export function createUserMessage(input: { content: Array<{ type: 'text'; text: string }>; source: Record<string, unknown> }): unknown
}
