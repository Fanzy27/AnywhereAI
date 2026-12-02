// Curated, zero-personal-data bilingual fixtures for README screenshots, demos, and promo videos.
// Drives a real ephemeral @anywhereai/core Hub so every captured screen is genuine latest production UI.

export type DemoLang = 'zh' | 'en'

export function todayYmd(offsetDays = 0): string {
  const d = new Date()
  d.setDate(d.getDate() + offsetDays)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export function monthKey(offsetDays = 0): string {
  return todayYmd(offsetDays).slice(0, 7)
}

/** Crisp 1200x640 HTML snippet that Playwright screenshots to PNG for Vault embedded image & Acceptance Card. */
export function makeBenchmarkChartHtml(lang: DemoLang): string {
  const zh = lang === 'zh'
  const T = (z: string, e: string) => (zh ? z : e)
  const bars = [
    { name: T('长程规划', 'Long-Horizon'), base: 68.4, next: 74.2 },
    { name: T('跨文件修改', 'Multi-File Edit'), base: 71.0, next: 76.8 },
    { name: T('回归测试', 'Regression Fix'), base: 79.2, next: 83.1 },
    { name: T('工具恢复', 'Tool Recovery'), base: 64.5, next: 71.0 },
  ]
  const barSvg = bars
    .map((b, i) => {
      const gx = 92 + i * 248
      const bh = Math.round((b.base / 100) * 320)
      const nh = Math.round((b.next / 100) * 320)
      return `
      <g transform="translate(${gx}, 0)">
        <rect x="18" y="${380 - bh}" width="54" height="${bh}" rx="7" fill="#cbc4b8" />
        <text x="45" y="${370 - bh}" text-anchor="middle" font-size="15" font-weight="600" fill="#73706a">${b.base.toFixed(1)}%</text>
        <rect x="82" y="${380 - nh}" width="54" height="${nh}" rx="7" fill="#d97757" />
        <text x="109" y="${370 - nh}" text-anchor="middle" font-size="15" font-weight="700" fill="#a84c2e">${b.next.toFixed(1)}%</text>
        <text x="77" y="414" text-anchor="middle" font-size="16" font-weight="500" fill="#2c2b29">${b.name}</text>
      </g>`
    })
    .join('')

  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1120px; height: 580px; background: #faf8f5;
    font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', sans-serif;
    padding: 34px 40px; color: #171717;
  }
  .head { display: flex; justify-content: space-between; align-items: flex-end; margin-bottom: 18px; }
  h1 { font-size: 24px; font-weight: 600; letter-spacing: -0.02em; }
  .sub { font-size: 14px; color: #73706a; margin-top: 4px; }
  .legend { display: flex; gap: 20px; font-size: 14px; color: #4a4845; align-items: center; }
  .dot { display: inline-block; width: 12px; height: 12px; border-radius: 3px; margin-right: 7px; vertical-align: -1px; }
  .panel { background: #fff; border: 1px solid #e2ddd4; border-radius: 14px; padding: 14px 16px 8px; }
</style></head>
<body>
  <div class="head">
    <div>
      <h1>${T('Paper-A 交叉实验结果对比（小规模 · 每组 200 样本）', 'Paper-A Cross-Experiment Comparison (200 samples / group)')}</h1>
      <div class="sub">${T('平均通过率 +4.8% · P95 延迟 -18% · 14/14 回归检查通过', 'Mean pass rate +4.8% · P95 latency -18% · 14/14 checks passed')}</div>
    </div>
    <div class="legend">
      <span><i class="dot" style="background:#cbc4b8"></i>${T('Baseline v1', 'Baseline v1')}</span>
      <span><i class="dot" style="background:#d97757"></i>${T('Cross-Exp v2（新方案）', 'Cross-Exp v2 (Ours)')}</span>
    </div>
  </div>
  <div class="panel">
    <svg viewBox="0 0 1040 435" width="100%" height="435">
      <line x1="56" y1="60" x2="1010" y2="60" stroke="#eeeae2" stroke-dasharray="4 4" />
      <line x1="56" y1="140" x2="1010" y2="140" stroke="#eeeae2" stroke-dasharray="4 4" />
      <line x1="56" y1="220" x2="1010" y2="220" stroke="#eeeae2" stroke-dasharray="4 4" />
      <line x1="56" y1="300" x2="1010" y2="300" stroke="#eeeae2" stroke-dasharray="4 4" />
      <line x1="56" y1="380" x2="1010" y2="380" stroke="#d9d3c7" stroke-width="1.5" />
      <text x="44" y="65" text-anchor="end" font-size="13" fill="#8b8780">100%</text>
      <text x="44" y="145" text-anchor="end" font-size="13" fill="#8b8780">75%</text>
      <text x="44" y="225" text-anchor="end" font-size="13" fill="#8b8780">50%</text>
      <text x="44" y="305" text-anchor="end" font-size="13" fill="#8b8780">25%</text>
      <text x="44" y="385" text-anchor="end" font-size="13" fill="#8b8780">0%</text>
      ${barSvg}
    </svg>
  </div>
</body></html>`
}

/** Interactive standalone HTML deliverable stored in Vault (`projects/paper-a/cross-exp-report.html`).
 *  Renders cleanly inside both Inbox AcceptanceCard sandbox preview and Docs HtmlDocView! */
export function makeExperimentReportHtml(lang: DemoLang): string {
  const zh = lang === 'zh'
  const T = (z: string, e: string) => (zh ? z : e)
  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8" />
<title>${T('Paper-A 交叉实验验证报告', 'Paper-A Cross-Experiment Report')}</title>
<style>
  :root {
    --bg: #faf8f5; --card: #ffffff; --border: #e5e0d7;
    --ink: #171717; --muted: #6f6c66; --terra: #d97757; --terra-bg: #faede8;
    --green: #1f6a40; --green-bg: #e9f5ee;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 22px 24px 28px; background: var(--bg); color: var(--ink);
    font: 13.5px/1.55 -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', sans-serif;
  }
  .top { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 16px; }
  h1 { margin: 0; font-size: 18px; font-weight: 600; letter-spacing: -0.015em; }
  .meta { color: var(--muted); font-size: 12px; margin-top: 3px; }
  .pill { background: var(--green-bg); color: var(--green); font-weight: 600; font-size: 11.5px; padding: 4px 10px; border-radius: 999px; white-space: nowrap; }
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 16px; }
  .kpi { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 11px 13px; }
  .kpi-label { font-size: 11.5px; color: var(--muted); }
  .kpi-val { font-size: 20px; font-weight: 600; margin-top: 2px; color: var(--ink); }
  .kpi-val.accent { color: #b24f2f; }
  .kpi-val.ok { color: var(--green); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; margin-bottom: 14px; }
  .card h2 { margin: 0 0 10px; font-size: 13.5px; font-weight: 600; color: var(--ink); }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #eeeae2; }
  th { color: var(--muted); font-weight: 500; font-size: 11.5px; }
  tr:last-child td { border-bottom: none; }
  .delta { color: var(--green); font-weight: 600; }
  .bar-row { display: grid; grid-template-columns: 118px 1fr 56px; align-items: center; gap: 10px; margin: 7px 0; font-size: 12.5px; }
  .track { height: 10px; background: #efebe3; border-radius: 999px; overflow: hidden; position: relative; }
  .fill-base { position: absolute; left: 0; top: 0; bottom: 0; background: #c9c2b6; border-radius: 999px; }
  .fill-ours { position: absolute; left: 0; top: 0; bottom: 0; background: var(--terra); border-radius: 999px; opacity: 0.92; }
  .tag { display: inline-block; padding: 2px 7px; border-radius: 6px; font-size: 11px; font-weight: 600; background: var(--green-bg); color: var(--green); }
  .img-wrap img { width: 100%; border-radius: 8px; border: 1px solid var(--border); display: block; }
</style>
</head>
<body>
  <div class="top">
    <div>
      <h1>${T('Paper-A 交叉实验验证报告（审稿人 2）', 'Paper-A Cross-Experiment Verification Report (Reviewer 2)')}</h1>
      <div class="meta">${T('执行设备：MacBook Pro (Claude Code) + 办公室 PC (Codex) · 样本量：200 × 4 组 · seed=42', 'Ran on MacBook Pro (Claude Code) + Office PC (Codex) · 200 × 4 splits · seed=42')}</div>
    </div>
    <span class="pill">${T('✓ 14/14 校验通过', '✓ 14/14 Checks Passed')}</span>
  </div>

  <div class="kpis">
    <div class="kpi"><div class="kpi-label">${T('平均通过率', 'Mean Pass Rate')}</div><div class="kpi-val accent">76.3% <span style="font-size:12px">+4.8%</span></div></div>
    <div class="kpi"><div class="kpi-label">${T('P95 推理延迟', 'P95 Latency')}</div><div class="kpi-val ok">1.42s <span style="font-size:12px">-18%</span></div></div>
    <div class="kpi"><div class="kpi-label">${T('数据划分泄漏检查', 'Split Leakage Check')}</div><div class="kpi-val ok">0 / 800</div></div>
    <div class="kpi"><div class="kpi-label">${T('回归单元测试', 'Unit Regressions')}</div><div class="kpi-val">14 / 14</div></div>
  </div>

  <div class="card">
    <h2>${T('分组指标对比（Baseline v1 vs Cross-Exp v2）', 'Split Comparison (Baseline v1 vs Cross-Exp v2)')}</h2>
    <div class="bar-row"><span>${T('长程规划', 'Long-Horizon')}</span><div class="track"><div class="fill-ours" style="width:74.2%"></div><div class="fill-base" style="width:68.4%"></div></div><strong>74.2%</strong></div>
    <div class="bar-row"><span>${T('跨文件修改', 'Multi-File Edit')}</span><div class="track"><div class="fill-ours" style="width:76.8%"></div><div class="fill-base" style="width:71.0%"></div></div><strong>76.8%</strong></div>
    <div class="bar-row"><span>${T('回归修复', 'Regression Fix')}</span><div class="track"><div class="fill-ours" style="width:83.1%"></div><div class="fill-base" style="width:79.2%"></div></div><strong>83.1%</strong></div>
    <div class="bar-row"><span>${T('工具恢复', 'Tool Recovery')}</span><div class="track"><div class="fill-ours" style="width:71.0%"></div><div class="fill-base" style="width:64.5%"></div></div><strong>71.0%</strong></div>
  </div>

  <div class="card">
    <h2>${T('审稿人 2 核验清单', 'Reviewer 2 Verification Matrix')}</h2>
    <table>
      <thead><tr><th>${T('核验项', 'Check')}</th><th>Baseline v1</th><th>Cross-Exp v2</th><th>${T('变化', 'Delta')}</th><th>${T('状态', 'Status')}</th></tr></thead>
      <tbody>
        <tr><td>${T('跨任务泛化准确率', 'Cross-task accuracy')}</td><td>70.8%</td><td>76.3%</td><td class="delta">+5.5%</td><td><span class="tag">${T('通过', 'PASS')}</span></td></tr>
        <tr><td>${T('随机种子复现方差 (3 runs)', 'Seed variance (3 runs)')}</td><td>±1.4%</td><td>±0.6%</td><td class="delta">-0.8%</td><td><span class="tag">${T('通过', 'PASS')}</span></td></tr>
        <tr><td>${T('验证集泄漏零重叠', 'Zero split overlap')}</td><td>—</td><td>0 overlap</td><td class="delta">Verified</td><td><span class="tag">${T('通过', 'PASS')}</span></td></tr>
        <tr><td>${T('端到端 P95 延迟', 'End-to-end P95 latency')}</td><td>1.73s</td><td>1.42s</td><td class="delta">-18.0%</td><td><span class="tag">${T('通过', 'PASS')}</span></td></tr>
      </tbody>
    </table>
  </div>

  <div class="card img-wrap">
    <h2>${T('结果对比图（已同步至文档库）', 'Comparison Chart (Synced to Vault)')}</h2>
    <img src="assets/cross-exp-chart.png" alt="Cross experiment chart" />
  </div>
</body>
</html>`
}

export function buildVaultBodies(lang: DemoLang) {
  const zh = lang === 'zh'
  const T = (z: string, e: string) => (zh ? z : e)
  const d0 = todayYmd(0)
  const d1 = todayYmd(1)
  const d2 = todayYmd(2)
  const d4 = todayYmd(4)
  const mKey = monthKey(0)

  const calendarMd = zh
    ? [
        '---',
        'type: calendar',
        `month: ${mKey}`,
        `created: ${d0}`,
        '---',
        '',
        `# ${mKey} 日历`,
        '',
        '## 日程',
        `- ${d0} 09:30-10:30 组会 @project(paper-a) @with(张三) <!-- event:ev_1 status=confirmed by=human synced=Feishu -->`,
        `- ${d0} 12:00-13:00 午饭 <!-- event:ev_2 status=confirmed by=human -->`,
        `- ${d0} 15:00-16:00 评测环境复核 @project(eval-infra) <!-- event:ev_3 status=confirmed by=agent --> <!-- agent:Anywhere@20m -->`,
        `- ${d0} 19:00-20:00 健身 <!-- event:ev_4 status=confirmed by=human -->`,
        `- ${d1} 14:00-15:30 实验室例会 <!-- event:ev_5 status=confirmed by=human conflict=ev_p1 -->`,
        `- ${d1} 14:00-15:00 Rebuttal 提纲对齐 @project(paper-a) <!-- event:ev_p1 status=pending by=agent conflict=ev_5 --> <!-- agent:监控员@18m -->`,
        `- ${d2} all-day 论文讨论期截止 @project(paper-a) <!-- event:ev_6 status=confirmed by=human -->`,
      ].join('\n')
    : [
        '---',
        'type: calendar',
        `month: ${mKey}`,
        `created: ${d0}`,
        '---',
        '',
        `# ${mKey} Calendar`,
        '',
        '## Events',
        `- ${d0} 09:30-10:30 Group meeting @project(paper-a) @with(Alex) <!-- event:ev_1 status=confirmed by=human synced=Feishu -->`,
        `- ${d0} 12:00-13:00 Lunch <!-- event:ev_2 status=confirmed by=human -->`,
        `- ${d0} 15:00-16:00 Eval environment check @project(eval-infra) <!-- event:ev_3 status=confirmed by=agent --> <!-- agent:Anywhere@20m -->`,
        `- ${d0} 19:00-20:00 Gym <!-- event:ev_4 status=confirmed by=human -->`,
        `- ${d1} 14:00-15:30 Lab meeting <!-- event:ev_5 status=confirmed by=human conflict=ev_p1 -->`,
        `- ${d1} 14:00-15:00 Rebuttal outline sync @project(paper-a) <!-- event:ev_p1 status=pending by=agent conflict=ev_5 --> <!-- agent:Monitor@18m -->`,
        `- ${d2} all-day Discussion period ends @project(paper-a) <!-- event:ev_6 status=confirmed by=human -->`,
      ].join('\n')

  const paperAMd = zh
    ? [
        '---',
        'type: project',
        'status: active',
        `created: ${d0}`,
        'summary: 审稿人 2 交叉实验已完成小规模验证，等待收件箱验收并准备 rebuttal 提交。',
        '---',
        '',
        '# 论文项目 A',
        '',
        '## 目标',
        '本周五前完成审稿人 2 要求的交叉实验与基线对照，并提交 rebuttal 终稿。',
        '',
        '## 下一步',
        '- 在收件箱验收 [[projects/paper-a/cross-exp-report.html|交叉实验验证报告]]，确认后启动全量训练。',
        '- 明天 14:00 与 [[people/alex|张三]] 对齐 rebuttal 最终提纲。',
        '',
        '## 待办',
        `- [ ] 补交叉实验并输出对比报告 @due(${d0}) @prio(high) @project(paper-a) <!-- todo:td_cross_exp state=waiting_user -->`,
        `- [ ] 回复审稿人 2 的两个问题 @due(${d1}) @prio(high) @project(paper-a) <!-- todo:td_rev2_q state=ready -->`,
        `- [ ] 整理全量训练集群配置 @due(${d2}) @prio(medium) @project(paper-a) <!-- todo:td_full_gpu state=ready -->`,
        '',
        '## 近期日志',
        `- ${d0}：小规模交叉实验跑通（平均通过率 +4.8%，延迟 -18%），详看 [[projects/paper-a/log|实验日志]] 与 [[projects/paper-a/cross-exp-report.html|可视化报告]]。 <!-- agent:论文项目A管家@8m -->`,
        `- ${d0}：从飞书群捕获导师周四 14:00 对齐提醒，已标记与实验室例会冲突。 <!-- agent:监控员@18m -->`,
      ].join('\n')
    : [
        '---',
        'type: project',
        'status: active',
        `created: ${d0}`,
        'summary: Small-scale cross experiment passed all checks; waiting for Inbox review before launching full run.',
        '---',
        '',
        '# Paper-A',
        '',
        '## Goal',
        'Finish the cross-experiment and baseline ablation requested by Reviewer 2, and submit the rebuttal by Friday.',
        '',
        '## Next steps',
        '- Review [[projects/paper-a/cross-exp-report.html|Cross-Experiment Report]] in Inbox, then approve the full GPU run.',
        '- Tomorrow 14:00: align rebuttal outline with [[people/alex|Alex]].',
        '',
        '## Open tasks',
        `- [ ] Run cross experiment & generate report @due(${d0}) @prio(high) @project(paper-a) <!-- todo:td_cross_exp state=waiting_user -->`,
        `- [ ] Answer Reviewer 2's two questions @due(${d1}) @prio(high) @project(paper-a) <!-- todo:td_rev2_q state=ready -->`,
        `- [ ] Prepare full-scale GPU training config @due(${d2}) @prio(medium) @project(paper-a) <!-- todo:td_full_gpu state=ready -->`,
        '',
        '## Recent log',
        `- ${d0}: Small-scale cross experiment passed (+4.8% mean pass rate, -18% P95 latency). See [[projects/paper-a/log|Experiment Log]] and [[projects/paper-a/cross-exp-report.html|Interactive Report]]. <!-- agent:Paper-A-Bot@8m -->`,
        `- ${d0}: Captured Thursday 14:00 sync from Feishu group and flagged overlap with Lab meeting. <!-- agent:Monitor@18m -->`,
      ].join('\n')

  const paperALogMd = zh
    ? [
        '---',
        'type: project-log',
        `created: ${d0}`,
        'summary: 交叉实验小规模运行记录、指标对比图与多设备执行回执。',
        '---',
        '',
        '# 论文项目 A · 实验日志',
        '',
        '## 日志',
        `### ${d0} · 小规模交叉实验完成`,
        '由项目管家复用历史会话上下文后，分别调度 **MacBook Pro · Claude Code** 运行 `run_cross.sh`、**办公室 PC · OpenAI Codex** 补齐基线回归测试，14/14 校验全部通过。',
        '',
        '- 平均通过率：**76.3%**（较 Baseline v1 提升 **+4.8%**）',
        '- P95 推理延迟：**1.42s**（下降 **18%**）',
        '- 完整交互式报告：[[projects/paper-a/cross-exp-report.html|Paper-A 交叉实验验证报告]]',
        '',
        '![Paper-A 交叉实验结果对比](assets/cross-exp-chart.png)',
        '',
        '## 下一步准备',
        '等待收件箱验收通过后，由总管或项目管家申请 GPU 运行权限并启动全量 2,000 样本实验。',
      ].join('\n')
    : [
        '---',
        'type: project-log',
        `created: ${d0}`,
        'summary: Small-scale cross-experiment run log, comparison chart, and multi-device execution receipts.',
        '---',
        '',
        '# Paper-A · Experiment Log',
        '',
        '## Log',
        `### ${d0} · Small-scale cross experiment passed`,
        'Paper-A Bot carried context from the prior evaluation session and dispatched **MacBook Pro · Claude Code** to run `run_cross.sh` alongside **Office PC · OpenAI Codex** on baseline regressions. All 14/14 checks passed.',
        '',
        '- Mean pass rate: **76.3%** (**+4.8%** over Baseline v1)',
        '- P95 latency: **1.42s** (**-18%**)',
        '- Interactive report: [[projects/paper-a/cross-exp-report.html|Paper-A Cross-Experiment Report]]',
        '',
        '![Paper-A Cross-Experiment Comparison](assets/cross-exp-chart.png)',
        '',
        '## Next',
        'Once approved in Inbox, launch the full 2,000-sample GPU run after confirmation.',
      ].join('\n')

  const evalInfraMd = zh
    ? [
        '---',
        'type: project',
        'status: active',
        `created: ${d0}`,
        'summary: 统一评测环境路径与多机脚本同步。',
        '---',
        '',
        '# 评测基础设施',
        '',
        '## 目标',
        '保持 Mac、办公室台式机与 GPU 服务器上的评测脚本与环境变量一致。',
        '',
        '## 下一步',
        '- 补齐环境变量说明并同步给各台设备节点。',
        '',
        '## 待办',
        `- [ ] 整理评测环境路径并同步到文档 @due(${d0}) @prio(medium) @project(eval-infra) <!-- todo:td_eval_paths -->`,
        '',
        '## 近期日志',
        `- ${d0}：已确认 Mac 与办公室 PC 评测脚本路径一致。`,
      ].join('\n')
    : [
        '---',
        'type: project',
        'status: active',
        `created: ${d0}`,
        'summary: Unified eval environment paths and cross-machine runner scripts.',
        '---',
        '',
        '# Eval Infra',
        '',
        '## Goal',
        'Keep evaluation scripts and environment configs aligned across Mac, office PC, and GPU servers.',
        '',
        '## Next steps',
        '- Document environment paths across every paired machine.',
        '',
        '## Open tasks',
        `- [ ] Document eval environment paths @due(${d0}) @prio(medium) @project(eval-infra) <!-- todo:td_eval_paths -->`,
        '',
        '## Recent log',
        `- ${d0}: Verified consistent eval script paths on Mac and office PC.`,
      ].join('\n')

  const tasksMd = zh
    ? [
        '---',
        'type: tasks',
        `created: ${d0}`,
        '---',
        '',
        '# 杂事待办',
        '',
        '## 待办',
        `- [ ] 确认下月房租续租邮件草稿 @due(${d2}) @prio(medium) <!-- todo:td_rent_reply -->`,
        `- [ ] 预约年度体检 @due(${d4}) @prio(low) <!-- todo:td_health_check -->`,
        `- [x] 整理上周组会纪要 <!-- todo:td_done_notes -->`,
      ].join('\n')
    : [
        '---',
        'type: tasks',
        `created: ${d0}`,
        '---',
        '',
        '# Inbox Tasks',
        '',
        '## Tasks',
        `- [ ] Confirm landlord renewal email draft @due(${d2}) @prio(medium) <!-- todo:td_rent_reply -->`,
        `- [ ] Book annual health check @due(${d4}) @prio(low) <!-- todo:td_health_check -->`,
        `- [x] Tidy last week's group meeting notes <!-- todo:td_done_notes -->`,
      ].join('\n')

  const personMd = zh
    ? [
        '---',
        'type: person',
        `created: ${d0}`,
        'summary: Paper-A 合作者，负责评测与实验对齐。',
        '---',
        '',
        '# 张三',
        '',
        '## 基本信息',
        '- 关系：实验室合作者 · [[projects/paper-a|论文项目 A]]',
        '',
        '## 最近互动',
        `- ${d0}：飞书群确认明天 14:00 对齐 rebuttal 提纲。`,
      ].join('\n')
    : [
        '---',
        'type: person',
        `created: ${d0}`,
        'summary: Paper-A collaborator working on evaluation and rebuttal alignment.',
        '---',
        '',
        '# Alex',
        '',
        '## Basics',
        '- Role: Lab collaborator · [[projects/paper-a|Paper-A]]',
        '',
        '## Recent contact',
        `- ${d0}: Confirmed tomorrow 14:00 rebuttal sync on Feishu.`,
      ].join('\n')

  const sealedMd = zh
    ? [
        '---',
        'type: note',
        `created: ${d0}`,
        'summary: 仅本人可见的私密记录，对所有 Agent 与搜索隔离。',
        '---',
        '',
        '# 私密备忘（仅本人可见）',
        '',
        '放进 `sealed/` 目录下的文档不会出现在搜索、简报或任何 Agent 上下文中。',
      ].join('\n')
    : [
        '---',
        'type: note',
        `created: ${d0}`,
        'summary: Private note excluded from search, digests, and all agents.',
        '---',
        '',
        '# Private Notes (Sealed)',
        '',
        'Documents inside `sealed/` are invisible to search, digests, and every agent.',
      ].join('\n')

  const readingMd = zh
    ? [
        '---',
        'type: note',
        `created: ${d0}`,
        'summary: 当前在读与待读论文清单。',
        '---',
        '',
        '# 阅读清单',
        '',
        '## 在读',
        '- Smith et al. (2025) — *Trajectory Filtering for Multi-Step Agents* · [[projects/paper-a|论文项目 A]]',
        '- Chen et al. (2026) — *Context Handoff in Hierarchical Agent Teams*',
        '',
        '## 待读',
        '- Long-Context Verification Benchmarks (arXiv)',
        '',
        '## 已读归档',
        '- ReAct & Tool-Use Reliability Survey',
      ].join('\n')
    : [
        '---',
        'type: note',
        `created: ${d0}`,
        'summary: Active and queued reading list.',
        '---',
        '',
        '# Reading list',
        '',
        '## Reading',
        '- Smith et al. (2025) — *Trajectory Filtering for Multi-Step Agents* · [[projects/paper-a|Paper-A]]',
        '- Chen et al. (2026) — *Context Handoff in Hierarchical Agent Teams*',
        '',
        '## Queue',
        '- Long-Context Verification Benchmarks (arXiv)',
        '',
        '## Done',
        '- ReAct & Tool-Use Reliability Survey',
      ].join('\n')

  return {
    mKey,
    d0,
    d1,
    d2,
    calendarMd,
    paperAMd,
    paperALogMd,
    evalInfraMd,
    tasksMd,
    personMd,
    sealedMd,
    readingMd,
    reportHtml: makeExperimentReportHtml(lang),
    T,
  }
}
