/**
 * Mock event source: simulates one agent turn by emitting the same `AgentEvent`s a real adapter would
 * (streaming text, thinking, tool calls with a diff, an approval, a question). Swap for a real adapter later;
 * nothing in the UI depends on this file except pages/chat.
 */
import type { AgentEvent, ApprovalDecision } from './agentEvents'
import type { Lang } from '../data/types'
import { matchSkill } from './skills'
import { attachGuides } from './guides'
import { BODIES } from '../pages/docs/data'

export interface MockRunOptions {
  lang: Lang
  /** 'cli' agents get the full tool/approval/question script; others a plain streamed reply. */
  kind: 'cli' | 'plain'
  agentName: string
  prompt: string
  planMode?: boolean
  turn: number
  /** Permission mode of the session: read-only skips the edit step. */
  permission: 'read' | 'write' | 'full'
  plainReply: string
  emit: (ev: AgentEvent) => void
  onDone: () => void
}
export interface MockRun {
  stop: () => void
  answerApproval: (requestId: string, d: ApprovalDecision) => void
  answerQuestion: (requestId: string, answers: Record<string, string>) => void
  declineQuestion: (requestId: string) => void
  /** Mid-turn guidance. Returns true when accepted. */
  steer: (text: string) => boolean
}

type Wait = { wait: string }
type NoAt = AgentEvent extends infer U ? (U extends unknown ? Omit<U, 'at' | 'seq'> : never) : never
const chunksOf = (s: string, n: number) => { const out: string[] = []; for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n)); return out }

export function startMockRun(o: MockRunOptions): MockRun {
  const L = (zh: string, en: string) => (o.lang === 'zh' ? zh : en)
  const at = () => Date.now()
  const uid = Date.now().toString(36)
  const waiters = new Map<string, () => void>()
  let timer: number | undefined
  let stopped = false, finished = false
  let steered: string | undefined
  const answers = new Map<string, unknown>()
  const emit = (ev: NoAt) => { if (!stopped) o.emit({ ...ev, at: at() } as AgentEvent) }
  const speed = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0.15 : 1

  function* streamText(id: string, text: string): Generator<number | Wait> {
    for (const c of chunksOf(text, 3)) { emit({ t: 'text.delta', id, text: c }); yield 30 }
    emit({ t: 'text.end', id })
  }
  function* thought(id: string, text: string): Generator<number | Wait> {
    for (const c of chunksOf(text, 6)) { emit({ t: 'thought.delta', id, text: c }); yield 25 }
  }

  function* script(): Generator<number | Wait> {
    emit({ t: 'turn.start', turn: o.turn })
    yield 250
    yield* thought(`th_${uid}`, o.planMode
      ? L('用户要先看方案：只读代码、不改文件，列出步骤即可。', 'The user wants a plan first: read only, no edits, just list the steps.')
      : L('先读相关文件，确认改动范围，再动手。涉及运行命令时需要先请求批准。', 'Read the relevant files, confirm the scope, then make the change. Running commands needs approval first.'))
    yield 300

    // `/<skill> …`: the agent reads the guide chain first (doc_read attaches it), then plans. The mock never writes documents.
    const inv = matchSkill(o.prompt)
    if (inv) {
      // customize-docs edits the home page; docs-structure works on directories (the mock reads a project path so the projects/ guide shows up in the chain)
      const target = inv.skill.id === 'docs-structure' ? 'projects/paper-a' : 'system/home'
      const chain = attachGuides(target, (p) => BODIES[o.lang][p])
      for (const g of chain.guides) {
        const id = `g_${g.path}_${uid}`
        emit({ t: 'tool.start', callId: id, name: 'doc_read', kind: 'read', title: g.path, input: { path: g.path } })
        yield 350
        emit({ t: 'tool.update', callId: id, status: 'done', output: g.body.split('\n').slice(0, 6).join('\n') + '\n…' })
      }
      const rid = `g_doc_${uid}`
      emit({ t: 'tool.start', callId: rid, name: 'doc_read', kind: 'read', title: target, input: { path: target }, locations: [{ path: target, line: 1 }] })
      yield 350
      emit({ t: 'tool.update', callId: rid, status: 'done', output: L('已读取，并附带规则链：', 'Read, with its guide chain attached: ') + chain.guides.map((g) => g.path).join(' → ') })
      emit({ t: 'plan', entries: inv.skill.steps[o.lang].map((text, k) => ({ text, status: k === 0 ? 'done' as const : k === 1 ? 'running' as const : 'pending' as const })) })
      yield* streamText(`a_${uid}`, L(
        `已按 /${inv.skill.id} 读完规则链（${chain.guides.map((g) => g.path).join(' → ')}）。${inv.rest ? `你的要求：「${inv.rest}」。` : ''}${inv.skill.id === 'docs-structure' ? '下一步我会先盘点现有目录与 system/nav，告诉你要建、移或挂哪些路径（涉及 system/nav 要你确认），再用 doc_create / doc_move 执行并校验。' : `下一步我会先告诉你要改哪些卡片、等你确认，再写入 ${target} 并校验。`}演示环境里我没有真的改文档。`,
        `I read the guide chain for /${inv.skill.id} (${chain.guides.map((g) => g.path).join(' → ')}). ${inv.rest ? `Your request: “${inv.rest}”. ` : ''}${inv.skill.id === 'docs-structure' ? 'Next I will survey existing directories and system/nav, tell you which paths I would create, move or mount (system/nav needs your OK), then run doc_create / doc_move and validate. ' : `Next I will tell you which cards I would change, wait for your OK, then write ${target} and validate it. `}In this demo I did not change any document.`))
      emit({ t: 'turn.end', turn: o.turn, reason: 'done' })
      return
    }

    if (o.kind === 'plain') {
      yield* streamText(`a_${uid}`, o.plainReply)
      emit({ t: 'usage', used: 4200 + o.prompt.length * 3 })
      emit({ t: 'turn.end', turn: o.turn, reason: 'done' })
      return
    }

    const file = 'src/trainer.py'
    emit({ t: 'tool.start', callId: `t1_${uid}`, name: 'Read', kind: 'read', title: file, locations: [{ path: file, line: 1 }] })
    yield 500
    emit({ t: 'tool.update', callId: `t1_${uid}`, status: 'done', output: 'def compute_loss(logits, labels):\n    loss = F.cross_entropy(logits, labels)\n    return loss.mean()\n\n# 212 lines' })
    emit({ t: 'tool.start', callId: `t2_${uid}`, name: 'Grep', kind: 'search', title: 'seed', input: { pattern: 'seed', path: 'src/' } })
    yield 450
    emit({ t: 'tool.update', callId: `t2_${uid}`, status: 'done', output: 'src/trainer.py:41:    set_seed(cfg.seed)\nsrc/eval.py:12:    seed = 0   # hard-coded' })
    yield 200
    emit({ t: 'plan', entries: [
      { text: L('读 trainer.py 与 eval.py', 'Read trainer.py and eval.py'), status: 'done' },
      { text: L('给 eval.py 加 --seed 参数', 'Add a --seed flag to eval.py'), status: o.planMode ? 'pending' : 'running' },
      { text: L('跑一遍评测确认结果一致', 'Run the eval once to confirm'), status: 'pending' },
    ] })
    yield* streamText(`a1_${uid}`, o.planMode
      ? L('方案：1）把 eval.py 里写死的 seed=0 改成命令行参数；2）trainer.py 已有 set_seed，复用；3）跑一遍评测对比。我没有改任何文件，你确认后切到「工作区可写」再执行。', 'Plan: 1) turn the hard-coded seed=0 in eval.py into a CLI flag; 2) reuse set_seed from trainer.py; 3) run the eval and compare. I changed nothing — switch to workspace-write to execute.')
      : L('eval.py 里 seed 是写死的 0，trainer.py 已经有 set_seed。我把它改成命令行参数。', 'eval.py hard-codes seed = 0 while trainer.py already has set_seed. I’ll turn it into a CLI flag.'))
    if (o.planMode || o.permission === 'read') {
      if (!o.planMode) yield* streamText(`a2_${uid}`, L('当前是只读权限，所以我没有改文件。切到「工作区可写」后再让我继续。', 'This session is read-only, so I did not edit files. Switch to workspace-write and ask me to continue.'))
      emit({ t: 'turn.end', turn: o.turn, reason: 'done' })
      return
    }
    yield 250
    emit({ t: 'tool.start', callId: `t3_${uid}`, name: 'Edit', kind: 'edit', title: 'src/eval.py', locations: [{ path: 'src/eval.py', line: 10 }] })
    yield 600
    emit({ t: 'tool.update', callId: `t3_${uid}`, status: 'done', diff: [{ path: 'src/eval.py', oldText: 'def main():\n    seed = 0   # hard-coded\n    run_eval(seed)\n', newText: 'def main():\n    p = argparse.ArgumentParser()\n    p.add_argument("--seed", type=int, default=0)\n    seed = p.parse_args().seed\n    run_eval(seed)\n' }] })
    yield 300

    // Approval: the run is blocked here until answered (fail closed on stop).
    const ap = `ap_${uid}`
    emit({ t: 'approval.request', requestId: ap, callId: `t4_${uid}`, action: 'python src/eval.py --seed 7', detail: L('在 ~/code/eval-infra 运行；会读取 data/ 下的数据集，约 40 秒。', 'Runs in ~/code/eval-infra; reads datasets under data/, about 40 s.'), options: [
      { id: 'once', kind: 'allow_once', name: L('只允许这一次', 'Allow once') }, { id: 'always', kind: 'allow_always', name: L('本会话总是允许', 'Always allow in this session') }, { id: 'deny', kind: 'deny', name: L('拒绝', 'Deny') }] })
    yield { wait: ap }
    const decision = answers.get(ap) as ApprovalDecision | undefined
    if (stopped) return
    if (decision === 'deny' || !decision) {
      yield* streamText(`a3_${uid}`, L('好，没有运行评测。改动已经写好，你可以自己跑 `python src/eval.py --seed 7`。', 'OK, I did not run the eval. The change is in place; you can run `python src/eval.py --seed 7` yourself.'))
      emit({ t: 'turn.end', turn: o.turn, reason: 'done' })
      return
    }
    emit({ t: 'tool.start', callId: `t4_${uid}`, name: 'Bash', kind: 'run', title: 'python src/eval.py --seed 7', input: { command: 'python src/eval.py --seed 7' } })
    let log = ''
    // `output` replaces the node's text in the assembler, so send the accumulated log each time
    for (const line of ['loading data… 1/3', 'loading data… 3/3', 'eval seed=7  acc=0.812']) { yield 380; log += (log ? '\n' : '') + line; emit({ t: 'tool.update', callId: `t4_${uid}`, output: log }) }
    emit({ t: 'tool.update', callId: `t4_${uid}`, status: 'done', exitCode: 0, output: 'loading data… 3/3\neval seed=7  acc=0.812\neval seed=7  f1=0.790' })
    emit({ t: 'usage', used: 61000 + o.prompt.length * 3 })
    yield 300

    const qid = `q_${uid}`
    emit({ t: 'question.request', requestId: qid, questions: [{ id: 'where', text: L('把结果写到哪里？', 'Where should I write the results?'), options: [
      { id: 'doc', label: L('项目日志文档', 'Project log doc'), hint: L('追加一条记录', 'append an entry') },
      { id: 'csv', label: L('results/eval.csv', 'results/eval.csv'), hint: L('新建文件', 'new file') },
      { id: 'none', label: L('不用写', 'Do not write') }] }] })
    yield { wait: qid }
    if (stopped) return
    const picked = ((answers.get(qid) as Record<string, string> | undefined)?.where) ?? ''
    yield* streamText(`a4_${uid}`, L(`完成：eval.py 现在支持 --seed，seed=7 时 acc 0.812、f1 0.790。${picked ? `结果已按「${picked}」处理。` : ''}${steered ? `另外按你的补充「${steered}」，我留意了这点。` : ''}`, `Done: eval.py now takes --seed; with seed=7 acc is 0.812 and f1 0.790. ${picked ? `Results handled as “${picked}”. ` : ''}${steered ? `I also kept your note “${steered}” in mind.` : ''}`))
    emit({ t: 'turn.end', turn: o.turn, reason: 'done' })
  }

  const gen = script()
  const step = () => {
    if (stopped) return
    const r = gen.next()
    if (r.done) { finished = true; o.onDone(); return }
    if (typeof r.value === 'number') timer = window.setTimeout(step, r.value * speed)
    else waiters.set(r.value.wait, step)
  }
  timer = window.setTimeout(step, 120 * speed)

  return {
    stop: () => {
      if (stopped || finished) return
      stopped = true; window.clearTimeout(timer); waiters.clear()
      o.emit({ t: 'turn.end', turn: o.turn, reason: 'cancelled', at: at() })
      o.onDone()
    },
    answerApproval: (id, d) => {
      const w = waiters.get(id); if (!w) return
      answers.set(id, d); o.emit({ t: 'approval.resolve', requestId: id, decision: d, at: at() }); waiters.delete(id); timer = window.setTimeout(w, 150 * speed)
    },
    answerQuestion: (id, a) => {
      const w = waiters.get(id); if (!w) return
      answers.set(id, a); o.emit({ t: 'question.resolve', requestId: id, answers: a, at: at() }); waiters.delete(id); timer = window.setTimeout(w, 150 * speed)
    },
    declineQuestion: (id) => {
      const w = waiters.get(id); if (!w) return
      answers.set(id, {}); o.emit({ t: 'question.resolve', requestId: id, answers: {}, declined: true, at: at() }); waiters.delete(id); timer = window.setTimeout(w, 150 * speed)
    },
    steer: (text) => { if (stopped || finished || o.kind === 'plain') return false; steered = text; o.emit({ t: 'user', id: `u_steer_${Date.now()}`, text, at: at() }); return true },
  }
}
