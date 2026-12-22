/**
 * Vault-backed persistence, Markdown serialization, starter seeding, and AI prompt/fallback
 * builders for `community.literature`.
 *
 * Storage architecture (100% backed by `anywhere.docs` Vault):
 *  - Raw paper metadata & annotations live under `literature/_items/<paperId>` with `audience: agent`
 *    so they sync across all devices via `VaultReplica` while staying collapsed in Docs' deep
 *    `Agent 与系统` section.
 *  - Uploaded PDF binaries live under `literature/_assets/<paperId>.pdf` via `DocAssetStore`.
 *  - User-created dedicated paper documents (Zotero child docs) live as first-class visible docs
 *    under `knowledge/papers/<slug>` with `linked_paper: <paperId>` frontmatter.
 */
import type {
  DedicatedPaperDoc,
  LiteratureChatScope,
  LiteraturePaper,
  PaperAnnotation,
  PaperChatCitation,
  PaperChatMessage,
} from './types'
import { slugifyPaperId } from './bibtex'

export const LIT_ITEMS_PREFIX = 'literature/_items/'
export const LIT_FOLDERS_DOC_PATH = 'literature/_items/_folders'
export const LIT_ASSETS_PREFIX = 'literature/_assets/'
export const LIT_PAPER_DOCS_PREFIX = 'knowledge/papers/'

const ANCHORED_META_FENCE_RE = /<!--\s*literature-plugin-data\s*-->\s*\r?\n```aa-lit-meta\s*\r?\n([\s\S]*?)\r?\n```/
const META_FENCE_RE = /```aa-lit-meta\s*\r?\n([\s\S]*?)\r?\n```/
const PAPER_LINK_RE = /paper:\/\/([a-zA-Z0-9._-]+)(?:#p=(\d+))?/g

/** Flatten newlines and neutralize triple backticks so rendered Markdown prose can never collide with code fences. */
function safeMdInline(raw: string): string {
  return raw.replace(/```+/g, "'''").replace(/[\r\n]+/g, ' ').trim()
}

export const SEED_FOLDERS: readonly string[] = [
  'RL & Post-Training',
  'Agent 架构',
  'Attention',
]

export const SEED_PAPERS: readonly LiteraturePaper[] = [
  {
    id: 'chord-2025',
    title: 'On-Policy RL Meets Off-Policy Experts: Harmonizing Supervised Fine-Tuning and Reinforcement Learning via Dynamic Weighting',
    authors: 'Wenhao Zhang, Yuexiang Xie, Yuchang Sun, Yanxi Chen, Guoyin Wang, Yaliang Li, Bolin Ding, Jingren Zhou',
    venue: 'arXiv 2025',
    year: 2025,
    arxiv: '2508.11408',
    folder: 'RL & Post-Training',
    unread: false,
    starred: true,
    tldr: [
      '提出统一框架 CHORD，将离线专家 SFT 作为动态加权辅助项直接融入在线 RL（PPO / GRPO）训练环，替代割裂的两阶段 SFT → RL。',
      '宏观控制 CHORD-μ：通过动态调度系数 μ（暖身至 peak 后逐步衰减至 valley），平滑实现从模仿专家轨迹到自主在线探索的过渡。',
      '微观控制 CHORD-φ：引入 token 级不确定性权重 φ(y_t*, π_θ) = p_t(1 − p_t)，过滤已掌握或过拟合的刚性专家 token，避免奖励坍塌。',
    ],
    pseudocode: '# CHORD: Dynamic SFT + On-Policy RL\nmu = schedule_mu(step, peak=0.5, valley=0.05)\np = pi_theta.prob(expert_tokens)\nphi = p * (1.0 - p)  # CHORD-phi\nloss_sft = -(phi * log(p)).mean()\nloss = (1.0 - mu) * loss_rl + mu * loss_sft',
    annotations: [
      {
        id: 'ann-chord-1',
        page: 2,
        paraId: 'chord-p2-1',
        kind: 'highlight',
        color: 'yellow',
        quote: 'Rather than executing SFT and RL as disjoint sequential phases—which frequently induces catastrophic forgetting or severe distribution shifts—CHORD embeds off-policy SFT directly inside the on-policy RL loop via a dynamic coefficient μ.',
        note: '核心立意：用动态 μ 把 SFT 平滑融进 GRPO/PPO 环里，直接解决两阶段分布漂移。',
      },
      {
        id: 'ann-chord-2',
        page: 3,
        paraId: 'chord-p3-1',
        kind: 'underline',
        color: 'ul',
        quote: 'At the token level, CHORD-φ modulates each off-policy expert token gradient by φ(y_t*, π_θ) = p_t · (1 − p_t), concentrating learning capacity on uncertain decision boundaries rather than already-mastered or overly rigid tokens.',
        note: 'p(1-p) 在 p≈0.5 最大、p→0 或 p→1 时自动降权，极简优雅。',
      },
    ],
    pages: [
      {
        page: 1,
        heading: '1. Introduction',
        blocks: [
          {
            id: 'chord-p1-1',
            type: 'p',
            text: 'Post-training of Large Language Models typically relies on two complementary paradigms: Supervised Fine-Tuning (SFT) over high-quality off-policy expert demonstrations, and on-policy Reinforcement Learning (RL) such as PPO or GRPO for autonomous exploration.',
          },
          {
            id: 'chord-p1-2',
            type: 'p',
            text: 'However, standard sequential pipelines (SFT followed by RL) struggle with an inherent trade-off: aggressive SFT memorizes off-policy trajectories and narrows exploration entropy, whereas pure on-policy RL often fails to discover high-reward reasoning patterns from scratch.',
          },
          {
            id: 'chord-p1-3',
            type: 'p',
            text: 'We propose CHORD (Controlling Harmonization of Off-policy and On-policy RL via Dynamic Weighting), a unified framework that smoothly bridges imitation and exploration through holistic step-level weighting (CHORD-μ) and granular token-level weighting (CHORD-φ).',
          },
        ],
      },
      {
        page: 2,
        heading: '2. Unified Objective & Holistic Control (CHORD-μ)',
        blocks: [
          {
            id: 'chord-p2-1',
            type: 'p',
            text: 'Rather than executing SFT and RL as disjoint sequential phases—which frequently induces catastrophic forgetting or severe distribution shifts—CHORD embeds off-policy SFT directly inside the on-policy RL loop via a dynamic coefficient μ.',
          },
          {
            id: 'chord-eq-1',
            type: 'eq',
            text: 'L_CHORD(θ) = (1 - μ) · L_RL(θ) + μ · L_SFT(θ),   μ ∈ [0, 1]',
          },
          {
            id: 'chord-p2-2',
            type: 'p',
            text: 'During training, μ follows a warm-up and decay schedule from chord_mu_peak down to chord_mu_valley over chord_mu_decay_steps, anchoring early reasoning structure with expert demonstrations before gradually handing control to on-policy RL.',
          },
        ],
      },
      {
        page: 3,
        heading: '3. Granular Token-Level Control (CHORD-φ)',
        blocks: [
          {
            id: 'chord-p3-1',
            type: 'p',
            text: 'At the token level, CHORD-φ modulates each off-policy expert token gradient by φ(y_t*, π_θ) = p_t · (1 − p_t), concentrating learning capacity on uncertain decision boundaries rather than already-mastered or overly rigid tokens.',
          },
          {
            id: 'chord-eq-2',
            type: 'eq',
            text: 'φ(y_t*, π_θ) = p_t · (1 - p_t),   where p_t = π_θ(y_t* | y_{<t})',
          },
          {
            id: 'chord-p3-2',
            type: 'p',
            text: 'When the policy assigns very low probability to an off-policy stylistic token (p_t → 0) or has already mastered a token (p_t → 1), φ automatically down-weights its gradient, preventing disruptive off-policy shocks to the on-policy distribution.',
          },
        ],
      },
      {
        page: 4,
        heading: '4. Experiments & Key Findings',
        blocks: [
          {
            id: 'chord-p4-1',
            type: 'p',
            text: 'Across mathematical reasoning and complex alignment benchmarks, CHORD consistently outperforms both sequential SFT → RL pipelines and static multi-task loss mixing, eliminating the sharp reward drops commonly observed under raw off-policy SFT injection.',
          },
          {
            id: 'chord-p4-2',
            type: 'p',
            text: 'Ablation studies confirm that combining macro-level μ decay with micro-level φ = p_t(1 − p_t) weighting yields higher Pass@1 accuracy and healthier policy entropy throughout extended RL training.',
          },
        ],
      },
    ],
  },
  {
    id: 'dapo-2025',
    title: 'DAPO: An Open-Source LLM Reinforcement Learning System at Scale',
    authors: 'Qiying Yu, Zheng Zhang, Ruofei Zhu et al.',
    venue: 'arXiv 2025',
    year: 2025,
    arxiv: '2503.14476',
    folder: 'RL & Post-Training',
    unread: false,
    starred: true,
    tldr: [
      '开源复现并超越 DeepSeek-R1-Zero-Qwen-32B（AIME24 50 分），系统拆解标准 GRPO 四大瓶颈。',
      '提出 Clip-Higher（ε_high=0.28 > ε_low=0.20）与 Dynamic Sampling，避免策略熵坍缩。',
      '采用 Token-Level Loss 与 Overlong 软惩罚，消除长推理链梯度稀释。',
    ],
    pseudocode: 'ratio = exp(logp - old_logp)\nclipped = clamp(ratio, 1 - 0.20, 1 + 0.28)\nloss = -sum(min(ratio * A, clipped * A)) / total_tokens',
    annotations: [
      {
        id: 'ann-dapo-1',
        page: 2,
        paraId: 'dapo-p2-1',
        kind: 'highlight',
        color: 'yellow',
        quote: 'Standard GRPO suffers from entropy collapse when symmetric clipping restricts low-probability exploration tokens from rising.',
        note: '可与 CHORD-φ 的低概率抑制对比分析。',
      },
    ],
    pages: [
      {
        page: 1,
        heading: '1. Introduction',
        blocks: [
          {
            id: 'dapo-p1-1',
            type: 'p',
            text: 'Large-scale reinforcement learning has unlocked strong reasoning in LLMs, yet naive GRPO implementations frequently plateau due to entropy collapse, gradient vanishing on homogeneous groups, and length-bias distortion.',
          },
          {
            id: 'dapo-p1-2',
            type: 'p',
            text: 'We introduce DAPO, an open-source RL system achieving 50 points on AIME 2024 on Qwen2.5-32B with 50% fewer steps than DeepSeek-R1-Zero-Qwen-32B.',
          },
        ],
      },
      {
        page: 2,
        heading: '2. Why Standard GRPO Plateaus',
        blocks: [
          {
            id: 'dapo-p2-1',
            type: 'p',
            text: 'Standard GRPO suffers from entropy collapse when symmetric clipping restricts low-probability exploration tokens from rising. Once group accuracy reaches 0 or 1, advantages vanish and rollout compute is wasted.',
          },
          {
            id: 'dapo-p2-2',
            type: 'p',
            text: 'Sample-level loss averaging weights short and long trajectories equally, diluting gradient signals on long reasoning chains.',
          },
        ],
      },
      {
        page: 3,
        heading: '3. Clip-Higher & Dynamic Sampling',
        blocks: [
          {
            id: 'dapo-p3-1',
            type: 'p',
            text: 'Decoupling ε_low = 0.2 and ε_high = 0.28 unlocks exploration while maintaining conservative downward probability updates.',
          },
          {
            id: 'dapo-eq-1',
            type: 'eq',
            text: 'J_DAPO(θ) = E[ (1 / Σ|o_i|) Σ_i Σ_t min( r_{i,t}·A_i, clip(r_{i,t}, 1 - ε_low, 1 + ε_high)·A_i ) ]',
          },
        ],
      },
    ],
  },
  {
    id: 'kimi-k15',
    title: 'Kimi k1.5: Scaling Reinforcement Learning with LLMs',
    authors: 'Kimi Team (Moonshot AI)',
    venue: 'arXiv 2025',
    year: 2025,
    arxiv: '2501.12599',
    folder: 'RL & Post-Training',
    unread: false,
    starred: true,
    tldr: [
      '无需 MCTS 或过程奖励模型，仅靠 128k 长上下文与简化在线策略镜像下降即可涌现规划与反思。',
      '提出 Long2Short 压缩技术，将长链推理能力高效蒸馏至短链模型。',
    ],
    pseudocode: 'A_i = (r_i - mean(r)) - tau * (log_pi - log_ref)',
    annotations: [
      {
        id: 'ann-kimi-1',
        page: 2,
        paraId: 'kimi-p2-1',
        kind: 'highlight',
        color: 'green',
        quote: 'Online policy mirror descent with a length penalty naturally balances exploration depth and token budget.',
        note: '',
      },
    ],
    pages: [
      { page: 1, heading: '1. Overview', blocks: [{ id: 'kimi-p1-1', type: 'p', text: 'Kimi k1.5 demonstrates that simple RL scaling with 128k context windows matches complex tree-search reasoning models across math and code benchmarks.' }] },
      { page: 2, heading: '2. Policy Optimization', blocks: [{ id: 'kimi-p2-1', type: 'p', text: 'Online policy mirror descent with a length penalty naturally balances exploration depth and token budget without separate value networks.' }] },
    ],
  },
  {
    id: 'grpo-math',
    title: 'DeepSeekMath: Pushing the Limits of Mathematical Reasoning',
    authors: 'Zhihong Shao, Peiyi Wang, Qihao Zhu et al.',
    venue: 'arXiv 2024',
    year: 2024,
    arxiv: '2402.03300',
    folder: 'RL & Post-Training',
    unread: false,
    starred: false,
    tldr: [
      '提出 GRPO，以组内相对奖励均值/标准差取代 Critic 网络，显存直接减半。',
      '系统对比 RFT / DPO / PPO / GRPO 在数学推理任务上的统一梯度形式。',
    ],
    pseudocode: 'A_i = (r_i - mean(r_group)) / (std(r_group) + 1e-8)',
    annotations: [],
    pages: [
      { page: 1, heading: '1. GRPO Formulation', blocks: [{ id: 'grpo-p1-1', type: 'p', text: 'Group Relative Policy Optimization eliminates the critic network by estimating baselines directly from group scores of sampled outputs.' }] },
    ],
  },
  {
    id: 'swe-agent',
    title: 'SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering',
    authors: 'John Yang, Carlos E. Jimenez, Alexander Wettig et al.',
    venue: 'NeurIPS 2024',
    year: 2024,
    arxiv: '2405.15793',
    folder: 'Agent 架构',
    unread: false,
    starred: true,
    tldr: [
      '提出 Agent-Computer Interface (ACI) 理念：工具输出的可读性与报错护栏决定 Agent 上限。',
      '行号窗口浏览、编辑前自动 lint 拦截大幅提升 SWE-bench 解决率。',
    ],
    pseudocode: 'def edit_file(path, start, end, text):\n  if not lint_ok(apply(path, text)): return "REJECTED"',
    annotations: [],
    pages: [
      { page: 1, heading: '1. Agent-Computer Interfaces', blocks: [{ id: 'swe-p1-1', type: 'p', text: 'Purpose-built Agent-Computer Interfaces dramatically improve autonomous software engineering by giving LMs compact, stateful views of repositories and immediate syntax feedback.' }] },
    ],
  },
  {
    id: 'memgpt-2024',
    title: 'MemGPT: Towards LLMs as Operating Systems',
    authors: 'Charles Packer, Sarah Wooders, Kevin Lin et al.',
    venue: 'arXiv 2024',
    year: 2024,
    arxiv: '2310.08560',
    folder: 'Agent 架构',
    unread: true,
    starred: false,
    tldr: ['借鉴操作系统虚拟内存分页，将上下文划分为主记忆与外部归档存储，由模型自主触发分页检索。'],
    pseudocode: 'if ctx_usage > 0.85: flush_to_archival_memory()',
    annotations: [],
    pages: [{ page: 1, heading: '1. Virtual Context Management', blocks: [{ id: 'mem-p1-1', type: 'p', text: 'MemGPT treats the LLM context window as constrained physical RAM and orchestrates explicit paging calls to external storage.' }] }],
  },
  {
    id: 'deepseek-v3',
    title: 'DeepSeek-V3 Technical Report: MLA & Auxiliary-Loss-Free MoE',
    authors: 'DeepSeek-AI',
    venue: 'arXiv 2024',
    year: 2024,
    arxiv: '2412.19437',
    folder: 'Attention',
    unread: false,
    starred: false,
    tldr: [
      'MLA 低秩联合压缩 KV Cache，大幅降低长上下文推理显存占用。',
      '无辅助损失负载均衡（动态偏置更新）取代传统 aux-loss，避免损害模型精度。',
    ],
    pseudocode: 'c_KV = W_DKV @ h_t  # cached low-rank latent',
    annotations: [],
    pages: [{ page: 1, heading: '1. Multi-Head Latent Attention', blocks: [{ id: 'dsv3-p1-1', type: 'p', text: 'MLA projects keys and values jointly into a low-rank latent vector, dramatically reducing inference KV cache footprint while preserving expressivity.' }] }],
  },
  {
    id: 'flash-attn-3',
    title: 'FlashAttention-3: Fast and Accurate Attention with Asynchrony and Low-precision',
    authors: 'Jay Shah, Ganesh Bikshandi, Tri Dao et al.',
    venue: 'NeurIPS 2024',
    year: 2024,
    arxiv: '2407.08608',
    folder: 'Attention',
    unread: true,
    starred: false,
    tldr: [
      '面向 Hopper GPU 利用 TMA 异步流水与 WGMMA 硬件指令，FP16 算力利用率提升至 75%。',
      '引入块级非相干量化，将 FP8 注意力数值误差降低 2.6 倍。',
    ],
    pseudocode: 'warp_producer: tma_async_load(K, V)\nwarp_consumer: wgmma_fp8_gemm(Q, K, V)',
    annotations: [],
    pages: [{ page: 1, heading: '1. Hopper Asynchrony', blocks: [{ id: 'fa3-p1-1', type: 'p', text: 'FlashAttention-3 overlaps asynchronous data movement with tensor core computation via warp specialization and block quantization.' }] }],
  },
]

function todayYmd(): string {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function yamlStr(raw: string): string {
  return JSON.stringify(raw.replace(/[\r\n]+/g, ' ').trim())
}

export function paperItemVaultPath(paperId: string): string {
  return `${LIT_ITEMS_PREFIX}${paperId}`
}

export function paperAssetVaultPath(paperId: string): string {
  return `${LIT_ASSETS_PREFIX}${paperId}.pdf`
}

/**
 * Serialize a `LiteraturePaper` into a validator-compliant hidden Vault Markdown document
 * (`type: note`, `audience: agent`) so it persists & syncs across devices while remaining
 * hidden in Docs' collapsed `Agent 与系统` tier.
 */
export function serializePaperItemDoc(paper: LiteraturePaper): string {
  const created = todayYmd()
  const lines: string[] = [
    '---',
    'type: note',
    `created: ${created}`,
    'audience: agent',
    `paper_id: ${yamlStr(paper.id)}`,
    `folder: ${yamlStr(paper.folder)}`,
    `summary: ${yamlStr(paper.tldr[0] || paper.title)}`,
    '---',
    '',
    `# ${paper.title}`,
    '',
    `- **Authors**: ${paper.authors}`,
    `- **Venue**: ${paper.venue} (${paper.year})`,
  ]
  if (paper.arxiv) lines.push(`- **arXiv**: ${paper.arxiv}`)
  if (paper.doi) lines.push(`- **DOI**: ${paper.doi}`)
  if (paper.pdfAssetPath) lines.push(`- **PDF**: ${paper.pdfAssetPath}`)
  lines.push('', '## 核心要点', '')
  for (const item of paper.tldr) lines.push(`- ${safeMdInline(item)}`)
  if (paper.annotations.length > 0) {
    lines.push('', '## 标注记录', '')
    for (const ann of paper.annotations) {
      lines.push(`- [p.${ann.page}] > ${safeMdInline(ann.quote)}`)
      if (ann.note) lines.push(`  - 批注：${safeMdInline(ann.note)}`)
    }
  }
  // Neutralize any literal triple-backtick sequence inside JSON strings via unicode escape so CommonMark fences stay balanced.
  const safeJson = JSON.stringify(paper).replace(/```/g, '\\u0060\\u0060\\u0060')
  lines.push(
    '',
    '<!-- literature-plugin-data -->',
    '```aa-lit-meta',
    safeJson,
    '```',
    '',
  )
  return lines.join('\n')
}

export function parsePaperItemDoc(path: string, body: string): LiteraturePaper | null {
  if (!path.startsWith(LIT_ITEMS_PREFIX) || path === LIT_FOLDERS_DOC_PATH) return null
  const m = ANCHORED_META_FENCE_RE.exec(body) ?? META_FENCE_RE.exec(body)
  if (m && m[1]) {
    try {
      const parsed = JSON.parse(m[1]) as Partial<LiteraturePaper>
      if (parsed && typeof parsed.id === 'string' && typeof parsed.title === 'string') {
        return {
          id: parsed.id,
          title: parsed.title,
          authors: typeof parsed.authors === 'string' ? parsed.authors : 'Unknown Authors',
          venue: typeof parsed.venue === 'string' ? parsed.venue : 'Preprint',
          year: typeof parsed.year === 'number' && Number.isFinite(parsed.year) ? parsed.year : new Date().getFullYear(),
          ...(typeof parsed.arxiv === 'string' && parsed.arxiv ? { arxiv: parsed.arxiv } : {}),
          ...(typeof parsed.doi === 'string' && parsed.doi ? { doi: parsed.doi } : {}),
          folder: typeof parsed.folder === 'string' && parsed.folder.trim() ? parsed.folder.trim() : SEED_FOLDERS[0]!,
          unread: Boolean(parsed.unread),
          starred: Boolean(parsed.starred),
          tldr: Array.isArray(parsed.tldr) ? parsed.tldr.map(String).filter(Boolean) : [],
          ...(typeof parsed.pseudocode === 'string' && parsed.pseudocode ? { pseudocode: parsed.pseudocode } : {}),
          ...(typeof parsed.pdfAssetPath === 'string' && parsed.pdfAssetPath ? { pdfAssetPath: parsed.pdfAssetPath } : {}),
          ...(typeof parsed.pdfFileName === 'string' && parsed.pdfFileName ? { pdfFileName: parsed.pdfFileName } : {}),
          annotations: Array.isArray(parsed.annotations) ? (parsed.annotations as PaperAnnotation[]) : [],
          pages: Array.isArray(parsed.pages) && parsed.pages.length > 0
            ? parsed.pages
            : [{ page: 1, heading: '1. Overview', blocks: [{ id: `${parsed.id}-p1-1`, type: 'p', text: parsed.title }] }],
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
        }
      }
    } catch {
      // Fallback to heading parse below
    }
  }
  const fallbackId = path.slice(LIT_ITEMS_PREFIX.length).replace(/\.md$/i, '')
  const headingMatch = /^#\s+(.+)$/m.exec(body)
  return {
    id: fallbackId,
    title: headingMatch?.[1]?.trim() || fallbackId,
    authors: 'Unknown Authors',
    venue: 'Vault Note',
    year: new Date().getFullYear(),
    folder: SEED_FOLDERS[0]!,
    unread: false,
    starred: false,
    tldr: [],
    annotations: [],
    pages: [{ page: 1, heading: '1. Note', blocks: [{ id: `${fallbackId}-p1-1`, type: 'p', text: body.slice(0, 600) }] }],
  }
}

export function serializeFoldersDoc(folders: readonly string[]): string {
  const unique = [...new Set(folders.map((f) => f.trim()).filter(Boolean))]
  return [
    '---',
    'type: note',
    `created: ${todayYmd()}`,
    'audience: agent',
    'summary: "Literature folders index"',
    '---',
    '',
    '# Literature Folders',
    '',
    '```aa-lit-meta',
    JSON.stringify({ folders: unique }),
    '```',
    '',
  ].join('\n')
}

export function parseFoldersDoc(body: string | undefined): string[] | null {
  if (!body) return null
  const m = META_FENCE_RE.exec(body)
  if (!m?.[1]) return null
  try {
    const parsed = JSON.parse(m[1]) as { folders?: unknown }
    if (Array.isArray(parsed.folders)) {
      return parsed.folders.map(String).map((s) => s.trim()).filter(Boolean)
    }
  } catch { /* ignore */ }
  return null
}

/** Extract `linked_paper` frontmatter value & H1 title from any Vault document body. */
export function parseLinkedPaperMeta(body: string): { linkedPaper: string | null; title: string | null } {
  const cleanBody = body.charCodeAt(0) === 0xfeff ? body.slice(1) : body
  let linkedPaper: string | null = null
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(cleanBody)
  if (fmMatch) {
    const fm = fmMatch[1] ?? ''
    const lp = /^\s*linked_paper\s*:\s*["']?([^"'\r\n#]+?)["']?\s*$/m.exec(fm)
    if (lp?.[1]) linkedPaper = lp[1].trim()
  }
  const h1 = /^#\s+(.+)$/m.exec(cleanBody)
  return { linkedPaper, title: h1?.[1]?.trim() || null }
}

/** Read all papers, folders, and dedicated user paper docs directly from the Vault `documentBodies`. */
export function readLiteratureVaultState(documentBodies: Record<string, string>): {
  seeded: boolean
  papers: LiteraturePaper[]
  folders: string[]
  paperDocs: DedicatedPaperDoc[]
} {
  const seeded = Object.prototype.hasOwnProperty.call(documentBodies, LIT_FOLDERS_DOC_PATH)
    || Object.keys(documentBodies).some((p) => p.startsWith(LIT_ITEMS_PREFIX))
  const papers: LiteraturePaper[] = []
  const paperDocs: DedicatedPaperDoc[] = []

  for (const [path, body] of Object.entries(documentBodies)) {
    if (typeof body !== 'string') continue
    if (path.startsWith(LIT_ITEMS_PREFIX)) {
      if (path === LIT_FOLDERS_DOC_PATH) continue
      const parsed = parsePaperItemDoc(path, body)
      if (parsed) papers.push(parsed)
      continue
    }
    const meta = parseLinkedPaperMeta(body)
    if (meta.linkedPaper) {
      const fallbackTitle = path.includes('/') ? path.slice(path.lastIndexOf('/') + 1) : path
      paperDocs.push({
        path,
        paperId: meta.linkedPaper,
        title: meta.title || fallbackTitle,
        body,
      })
    }
  }

  // Keep seed order predictable: chord-2025 first, then newest updated / alphabetical
  const seedRank = new Map(SEED_PAPERS.map((p, i) => [p.id, i]))
  papers.sort((a, b) => {
    const ra = seedRank.get(a.id)
    const rb = seedRank.get(b.id)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra === undefined && rb !== undefined) return -1
    if (ra !== undefined && rb === undefined) return 1
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.title.localeCompare(b.title)
  })

  paperDocs.sort((a, b) => a.path.localeCompare(b.path))

  const savedFolders = parseFoldersDoc(documentBodies[LIT_FOLDERS_DOC_PATH])
  const folderSet = new Set<string>(savedFolders ?? SEED_FOLDERS)
  for (const p of papers) {
    if (p.folder) folderSet.add(p.folder)
  }

  return {
    seeded,
    papers,
    folders: [...folderSet],
    paperDocs,
  }
}

/** Build a validator-compliant `type: paper` template document for a dedicated paper note. */
export function buildPaperDocTemplate(paper: LiteraturePaper, docTitle: string, lang: 'zh' | 'en' = 'zh'): string {
  const created = todayYmd()
  const summary = paper.tldr[0] || paper.title
  if (lang === 'en') {
    const lines = [
      '---',
      'type: paper',
      `created: ${created}`,
      `linked_paper: ${yamlStr(paper.id)}`,
      `linked_paper_title: ${yamlStr(paper.title)}`,
      `authors: ${yamlStr(paper.authors)}`,
      `venue: ${yamlStr(paper.venue)}`,
      `year: ${paper.year}`,
      `summary: ${yamlStr(summary)}`,
      '---',
      '',
      `# ${docTitle}`,
      '',
      `- Source: \`paper://${paper.id}#p=1\``,
      `- Authors: ${paper.authors} (${paper.venue})`,
      '',
      '## One-line summary',
      summary,
      '',
      '## Notes',
      ...(paper.tldr.length ? paper.tldr.map((x) => `- ${x}`) : ['- Core method and takeaways:']),
      '',
    ]
    if (paper.annotations.length > 0) {
      lines.push('### Key highlights')
      for (const a of paper.annotations) {
        lines.push(`- [p.${a.page}] ${a.quote}`)
        if (a.note) lines.push(`  - Note: ${a.note}`)
      }
      lines.push('')
    }
    return lines.join('\n')
  }

  const lines = [
    '---',
    'type: paper',
    `created: ${created}`,
    `linked_paper: ${yamlStr(paper.id)}`,
    `linked_paper_title: ${yamlStr(paper.title)}`,
    `authors: ${yamlStr(paper.authors)}`,
    `venue: ${yamlStr(paper.venue)}`,
    `year: ${paper.year}`,
    `summary: ${yamlStr(summary)}`,
    '---',
    '',
    `# ${docTitle}`,
    '',
    `- 原文引用：\`paper://${paper.id}#p=1\``,
    `- 作者与出处：${paper.authors} · ${paper.venue}${paper.arxiv ? ` · arXiv:${paper.arxiv}` : ''}`,
    '',
    '## 一句话摘要',
    summary,
    '',
    '## 笔记',
    ...(paper.tldr.length ? paper.tldr.map((x) => `- ${x}`) : ['- 核心方法与关键观察：']),
    '',
  ]
  if (paper.annotations.length > 0) {
    lines.push('### 原文划线与批注')
    for (const a of paper.annotations) {
      lines.push(`- [p.${a.page}] ${a.quote}`)
      if (a.note) lines.push(`  - 批注：${a.note}`)
    }
    lines.push('')
  }
  lines.push('### 实验与复现计划', '- [ ] 拆解核心公式与超参数', '')
  return lines.join('\n')
}

/** Build a freeform `type: note` blank document linked to a paper. */
export function buildBlankPaperDoc(paper: LiteraturePaper, docTitle: string): string {
  return [
    '---',
    'type: note',
    `created: ${todayYmd()}`,
    `linked_paper: ${yamlStr(paper.id)}`,
    `linked_paper_title: ${yamlStr(paper.title)}`,
    `summary: ${yamlStr(docTitle)}`,
    '---',
    '',
    `# ${docTitle}`,
    '',
    `> 关联论文：\`paper://${paper.id}#p=1\` — ${paper.title}`,
    '',
  ].join('\n')
}

/** Build initial seed documents (written once into the Vault when `literature/_items/` is empty). */
export function buildInitialSeedDocs(lang: 'zh' | 'en' = 'zh'): Array<{ path: string; body: string }> {
  const docs: Array<{ path: string; body: string }> = [
    { path: LIT_FOLDERS_DOC_PATH, body: serializeFoldersDoc(SEED_FOLDERS) },
    ...SEED_PAPERS.map((p) => ({
      path: paperItemVaultPath(p.id),
      body: serializePaperItemDoc(p),
    })),
  ]

  const chord = SEED_PAPERS[0]!
  const dapo = SEED_PAPERS[1]!
  const created = todayYmd()

  docs.push({
    path: `${LIT_PAPER_DOCS_PREFIX}chord-repro-plan`,
    body: [
      '---',
      'type: paper',
      `created: ${created}`,
      `linked_paper: ${yamlStr(chord.id)}`,
      `linked_paper_title: ${yamlStr(chord.title)}`,
      `authors: ${yamlStr(chord.authors)}`,
      `venue: ${yamlStr(chord.venue)}`,
      `year: ${chord.year}`,
      `summary: ${yamlStr(lang === 'en' ? 'CHORD reproduction & ablation plan' : 'CHORD 动态加权复现实验与消融计划')}`,
      '---',
      '',
      '# CHORD 复现实验与消融计划',
      '',
      '## 一句话摘要',
      '验证在 GRPO 在线探索中以动态权重 μ 与 φ = p_t(1 - p_t) 融合离线专家 SFT，消除两阶段 SFT → RL 的分布漂移。',
      '',
      '## 笔记',
      `- 原文回链：\`paper://${chord.id}#p=2\``,
      '',
      '### 实验对照组',
      '- [ ] Baseline A：Sequential SFT → GRPO',
      '- [ ] Baseline B：固定权重混合（μ = 0.2）',
      '- [ ] CHORD-μ + CHORD-φ（peak=0.5 → valley=0.05）',
      '',
      '### 重点观察指标',
      '- 策略熵（Entropy）与 KL 散度曲线',
      '- 与 DAPO Clip-Higher（ε_high=0.28）叠加后的 Pass@1 变化',
      '',
    ].join('\n'),
  })

  docs.push({
    path: `${LIT_PAPER_DOCS_PREFIX}dapo-grpo-notes`,
    body: [
      '---',
      'type: paper',
      `created: ${created}`,
      `linked_paper: ${yamlStr(dapo.id)}`,
      `linked_paper_title: ${yamlStr(dapo.title)}`,
      `authors: ${yamlStr(dapo.authors)}`,
      `venue: ${yamlStr(dapo.venue)}`,
      `year: ${dapo.year}`,
      `summary: ${yamlStr(lang === 'en' ? 'DAPO four key improvements over GRPO' : 'DAPO 四大改进与 GRPO 梯度对比')}`,
      '---',
      '',
      '# DAPO 四大改进与 GRPO 梯度对比',
      '',
      '## 一句话摘要',
      'Clip-Higher + Dynamic Sampling + Token-Level Loss + Overlong Reward Shaping 四项机制协同化解 GRPO 熵坍缩。',
      '',
      '## 笔记',
      `- 原文回链：\`paper://${dapo.id}#p=2\``,
      '1. Clip-Higher（ε_high=0.28）释放低概率探索 token 上升空间。',
      '2. Token-Level Loss 解决长 CoT 梯度被短样本稀释的问题。',
      '',
    ].join('\n'),
  })

  return docs
}

export function allocateUniquePaperDocPath(
  paper: LiteraturePaper,
  docTitle: string,
  existingPaths: ReadonlySet<string>,
): string {
  const baseSlug = slugifyPaperId(`${paper.id}-${docTitle}`, `${paper.id}-note`)
  let candidate = `${LIT_PAPER_DOCS_PREFIX}${baseSlug}`
  let n = 2
  while (existingPaths.has(candidate)) {
    candidate = `${LIT_PAPER_DOCS_PREFIX}${baseSlug}-${n++}`
  }
  return candidate
}

/** Build grounded system & user prompts for Hub LLM (`POST /api/v1/plugins/community.literature/ai/assist`). */
export function buildLiteratureAssistPrompts(opts: {
  question: string
  scope: LiteratureChatScope
  activePaper: LiteraturePaper | null
  allPapers: readonly LiteraturePaper[]
  mentionedPapers: readonly LiteraturePaper[]
  quote?: { text: string; page: number } | null
  lang: 'zh' | 'en'
}): { systemPrompt: string; userPrompt: string } {
  const systemPrompt = opts.lang === 'en'
    ? [
        'You are a concise, rigorous academic literature assistant inside AnywhereAI.',
        'Ground every claim in the provided paper excerpts, TL;DR points, and user annotations.',
        'Whenever you reference a specific page or finding, cite it inline using exact format `paper://<paperId>#p=<page>` (e.g. `paper://chord-2025#p=2`).',
        'Keep answers crisp, well-structured, and directly actionable.',
      ].join('\n')
    : [
        '你是 AnywhereAI 内置的学术文献助手，回答必须严谨、简洁、直击核心。',
        '所有论述须紧密结合提供的论文摘要、原文段落与用户批注。',
        '凡引用具体页码或原文结论时，请使用 `paper://<paperId>#p=<page>` 格式（例如 `paper://chord-2025#p=2`），客户端会自动渲染为可跳转原文的引文胶囊。',
      ].join('\n')

  const sections: string[] = []
  const formatPaperBrief = (p: LiteraturePaper, includePages: boolean): string => {
    const out = [
      `### Paper [${p.id}] ${p.title}`,
      `Authors: ${p.authors} | Venue: ${p.venue} (${p.year})${p.arxiv ? ` | arXiv:${p.arxiv}` : ''}`,
      p.tldr.length ? `Key points:\n${p.tldr.map((x) => `- ${x}`).join('\n')}` : '',
      p.annotations.length
        ? `User annotations:\n${p.annotations.map((a) => `- [p.${a.page}] "${a.quote}"${a.note ? ` (Note: ${a.note})` : ''}`).join('\n')}`
        : '',
    ]
    if (includePages) {
      const pageLines = p.pages.slice(0, 5).map((pg) => {
        const text = pg.blocks.map((b) => b.text).join(' ').slice(0, 750)
        return `[p.${pg.page} ${pg.heading}]: ${text}`
      })
      if (pageLines.length) out.push(`Excerpts:\n${pageLines.join('\n')}`)
    }
    return out.filter(Boolean).join('\n')
  }

  if (opts.scope === 'library') {
    sections.push('## Scope: Entire Literature Library')
    for (const p of opts.allPapers.slice(0, 12)) {
      sections.push(formatPaperBrief(p, p.id === opts.activePaper?.id))
    }
  } else {
    const targets = [
      ...(opts.activePaper ? [opts.activePaper] : []),
      ...opts.mentionedPapers.filter((m) => m.id !== opts.activePaper?.id),
    ]
    for (const p of targets) sections.push(formatPaperBrief(p, true))
  }

  if (opts.quote?.text) {
    sections.push(`## Quoted Excerpt (p.${opts.quote.page})\n> ${opts.quote.text}`)
  }
  sections.push(`## User Question\n${opts.question}`)

  return { systemPrompt, userPrompt: sections.join('\n\n') }
}

/** Extract clickable `paper://<id>#p=<page>` citations from an AI response string. */
export function extractCitationsFromReply(
  text: string,
  allPapers: readonly LiteraturePaper[],
): PaperChatCitation[] {
  const byId = new Map(allPapers.map((p) => [p.id, p]))
  const seen = new Set<string>()
  const out: PaperChatCitation[] = []
  PAPER_LINK_RE.lastIndex = 0
  for (const m of text.matchAll(PAPER_LINK_RE)) {
    const paperId = m[1]!
    const page = Math.max(1, Number.parseInt(m[2] ?? '1', 10) || 1)
    const key = `${paperId}#${page}`
    if (seen.has(key)) continue
    seen.add(key)
    const paper = byId.get(paperId)
    if (!paper) continue
    const pageObj = paper.pages.find((pg) => pg.page === page) ?? paper.pages[0]
    const firstBlock = pageObj?.blocks.find((b) => b.type === 'p')
    const shortTitle = paper.title.split(':')[0]!.slice(0, 18)
    out.push({
      paperId,
      page,
      label: `${shortTitle} · p.${page}`,
      ...(firstBlock ? { paraId: firstBlock.id } : {}),
    })
  }
  return out
}

/**
 * Grounded deterministic fallback response used when Hub LLM is unconfigured or in Demo mode.
 * Always cites real paper IDs/pages and produces structured comparison tables or pseudocode.
 */
export function buildGroundedLiteratureReply(opts: {
  question: string
  scope: LiteratureChatScope
  activePaper: LiteraturePaper | null
  allPapers: readonly LiteraturePaper[]
  mentionedPapers: readonly LiteraturePaper[]
  quote?: { text: string; page: number; paraId?: string } | null
  lang: 'zh' | 'en'
}): Omit<PaperChatMessage, 'id' | 'role' | 'createdAt'> {
  const q = opts.question.toLowerCase()
  const p = opts.activePaper ?? opts.allPapers[0] ?? null
  const targets = [
    ...(p ? [p] : []),
    ...opts.mentionedPapers.filter((m) => m.id !== p?.id),
  ]

  // Multi-paper comparison
  if (targets.length >= 2) {
    return {
      text: opts.lang === 'en'
        ? `Structured comparison across ${targets.length} papers based on their key methods and takeaways:`
        : `已结合 ${targets.length} 篇论文的核心机制与关键要点整理横向对比（点击下方引文可直接定位原文页码）：`,
      table: {
        headers: opts.lang === 'en'
          ? ['Paper', 'Venue', 'Core Mechanism']
          : ['论文', '出处', '核心机制'],
        rows: targets.map((item) => [
          item.title.split(':')[0]!,
          item.venue,
          item.tldr[0] || item.pages[0]?.blocks[0]?.text.slice(0, 90) || '',
        ]),
      },
      citations: targets.map((item) => {
        const p2 = item.pages[1] ?? item.pages[0]
        return {
          paperId: item.id,
          page: p2?.page ?? 1,
          label: `${item.title.split(':')[0]!.slice(0, 18)} · p.${p2?.page ?? 1}`,
          paraId: p2?.blocks.find((b) => b.type === 'p')?.id,
        }
      }),
    }
  }

  // Whole-library search
  if (opts.scope === 'library') {
    const tokens = q.split(/[\s,，。？?、]+/).filter((w) => w.length >= 2)
    const scored = opts.allPapers
      .map((item) => {
        const hay = `${item.title} ${item.authors} ${item.folder} ${item.tldr.join(' ')} ${item.pages.map((pg) => pg.blocks.map((b) => b.text).join(' ')).join(' ')}`.toLowerCase()
        const score = tokens.reduce((acc, tok) => acc + (hay.includes(tok) ? 1 : 0), 0)
        return { item, score }
      })
      .sort((a, b) => b.score - a.score)
    const hits = (scored[0] && scored[0].score > 0 ? scored.filter((s) => s.score > 0) : scored)
      .slice(0, 3)
      .map((s) => s.item)

    return {
      text: opts.lang === 'en'
        ? `Matched ${hits.length} relevant paper(s) across your ${opts.allPapers.length}-paper library:`
        : `已在整个文献库（共 ${opts.allPapers.length} 篇）中检索到最相关的 ${hits.length} 篇论文：`,
      table: {
        headers: opts.lang === 'en' ? ['Paper', 'Folder', 'Takeaway'] : ['论文', '文件夹', '关键结论'],
        rows: hits.map((item) => [item.title.split(':')[0]!, item.folder, item.tldr[0] || '—']),
      },
      citations: hits.map((item) => ({
        paperId: item.id,
        page: item.pages[1]?.page ?? 1,
        label: `${item.title.split(':')[0]!.slice(0, 18)} · p.${item.pages[1]?.page ?? 1}`,
        paraId: (item.pages[1] ?? item.pages[0])?.blocks.find((b) => b.type === 'p')?.id,
      })),
    }
  }

  if (!p) {
    return {
      text: opts.lang === 'en'
        ? 'Select or import a paper first to ask grounded questions.'
        : '请先在左侧选择或导入一篇论文，再发起提问。',
    }
  }

  // Quoted excerpt explanation
  if (opts.quote?.text) {
    return {
      text: opts.lang === 'en'
        ? `Regarding the quoted passage on p.${opts.quote.page}: ${p.tldr[0] ?? p.title} Specifically, this paragraph anchors the main formulation and connects directly to the paper's key experimental claims.`
        : `针对你在第 ${opts.quote.page} 页引用的段落：这段论述支撑了本文的核心设计——${p.tldr[0] ?? p.title}。建议可与下一节公式/消融结果对照验证，并一键写入该论文的专属笔记文档。`,
      citations: [{
        paperId: p.id,
        page: opts.quote.page,
        label: `p.${opts.quote.page} 原文定位`,
        ...(opts.quote.paraId ? { paraId: opts.quote.paraId } : {}),
      }],
    }
  }

  // Pseudocode / formula / algorithm intent
  if (/伪代码|公式|实现|code|pseudo|formula|phi|μ|mu|algorithm/.test(q)) {
    const p3 = p.pages[2] ?? p.pages[1] ?? p.pages[0]
    return {
      text: opts.lang === 'en'
        ? `Core formulation & implementation sketch for **${p.title.split(':')[0]}**: ${p.tldr[1] ?? p.tldr[0] ?? ''}`
        : `**${p.title.split(':')[0]}** 的核心算法逻辑与实现要点如下：${p.tldr[1] ?? p.tldr[0] ?? ''}`,
      ...(p.pseudocode ? { code: p.pseudocode } : {}),
      citations: p3 ? [{
        paperId: p.id,
        page: p3.page,
        label: `p.${p3.page} ${p3.heading}`,
        paraId: p3.blocks.find((b) => b.type === 'p')?.id,
      }] : [],
    }
  }

  // Comparison / baseline / ablation intent
  if (/对比|比较|局限|基线|baseline|compare|limit|ablation/.test(q)) {
    const peer = opts.allPapers.find((x) => x.id !== p.id && x.folder === p.folder) ?? opts.allPapers.find((x) => x.id !== p.id)
    const pLast = p.pages[p.pages.length - 1] ?? p.pages[0]
    return {
      text: opts.lang === 'en'
        ? `Key trade-offs & comparison for ${p.title.split(':')[0]}${peer ? ` against ${peer.title.split(':')[0]}` : ''}:`
        : `结合当前论文的核心贡献与同方向代表工作${peer ? `（${peer.title.split(':')[0]}）` : ''}，主要差异与局限如下：`,
      ...(peer ? {
        table: {
          headers: opts.lang === 'en' ? ['Paper', 'Core Approach'] : ['论文', '核心机制'],
          rows: [
            [p.title.split(':')[0]!, p.tldr[0] || '—'],
            [peer.title.split(':')[0]!, peer.tldr[0] || '—'],
          ],
        },
      } : {}),
      citations: pLast ? [{
        paperId: p.id,
        page: pLast.page,
        label: `p.${pLast.page} ${pLast.heading}`,
        paraId: pLast.blocks.find((b) => b.type === 'p')?.id,
      }] : [],
    }
  }

  // Default grounded summary answer
  const p2 = p.pages[1] ?? p.pages[0]
  return {
    text: opts.lang === 'en'
      ? `${p.tldr.join(' ')} You can also use @ to mention another paper for side-by-side comparison, or switch scope to "Entire Library".`
      : `${p.tldr.join(' ')} 你还可以输入 @ 引入其他论文做横向对比，或将范围切至「整个文献库」跨篇检索。`,
    citations: p2 ? [{
      paperId: p.id,
      page: p2.page,
      label: `p.${p2.page} ${p2.heading}`,
      paraId: p2.blocks.find((b) => b.type === 'p')?.id,
    }] : [],
  }
}
