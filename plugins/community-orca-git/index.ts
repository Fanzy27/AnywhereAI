/**
 * Flagship Community Plugin: `community.orca-git` v1.0.0 (Sandboxed Webview Diff + `replacesCoreTab: "changes"` + SDUI Fallback).
 *
 * Built strictly with `@anywhereai/plugin-sdk` (`definePlugin` + closed 16-primitive `sdui` builders).
 * Distinct from Tier 0 official built-in plugins (`trustTier: 'community_local'`, `builtin: false`):
 *  - Loadable via `AA_PLUGIN_DEV_DIRS` or plugin installation API, freely disableable and uninstallable
 *  - Declares `engines: { anywhereai: '>=0.2.0-0', protocolFeatures: ['plugins.v1', 'bot.templates.v1', 'device.verbs.git.v1'] }`
 *  - Upgrades `Worktree & PR` Inspector Tab with sandboxed Webview Diff (`aa-plugin://` + line-level `Selection <-> Reveal`)
 *    and declares `replacesCoreTab: "changes"` (Core `Changes` tab seamlessly recovers when disabled/uninstalled!)
 *  - Contributes `ui.workspaceViewers` (`worktree-diff`) & `ui.linkSchemes` (`worktree://`)
 *  - Contributes `ui.draftSessionOptions` ("Isolated Git Worktree" toggle, base ref, branch name, read-only dirty fork)
 *  - Contributes per-project headless `PR Reviewer` Bot template (`community.orca-git:reviewer`)
 *  - Contributes read-only Git inspection tools, `safe_scoped_sink` tools (`commit_worktree`, `post_review_comment`),
 *    and `strict_confirm` tools (`create_worktree`, `remove_worktree`, `push_branch`, `submit_pr_verdict`)
 */
import {
  PLUGIN_API_VERSION,
  defineBotTemplate,
  defineMigration,
  definePlugin,
  definePrompt,
  defineTool,
  sdui,
  type SduiViewSpec,
} from '@anywhereai/plugin-sdk'

export const ORCA_GIT_PLUGIN_ID = 'community.orca-git' as const
export const ORCA_GIT_PLUGIN_SLUG = 'orcagit' as const
export const ORCA_GIT_VERSION = '1.0.0' as const
export const ORCA_GIT_REVIEWER_TEMPLATE_ID = `${ORCA_GIT_PLUGIN_ID}:reviewer` as const

/** Closed 16-primitive `sdui/1` view for the independent `Worktree & PR` Inspector tab. */
export const ORCA_GIT_WORKTREE_PR_VIEW: SduiViewSpec = sdui.view(
  sdui.tabs([
    {
      id: 'status',
      label: { zh: '状态与 Diff', en: 'Status & Diff' },
      content: sdui.stack('col', [
        sdui.grid(3, [
          sdui.statMetric({ zh: '当前分支', en: 'Branch' }, '$.branch', { tone: 'ok' }),
          sdui.statMetric({ zh: '未提交改动', en: 'Changed Files' }, '$.changedCount', { tone: 'warn' }),
          sdui.statMetric({ zh: '领先 / 落后', en: 'Ahead / Behind' }, '$.aheadBehind', { tone: 'neutral' }),
        ]),
        sdui.keyValueList([
          { label: { zh: '基线分支', en: 'Base Ref' }, value: '$.baseRef', mono: true },
          { label: { zh: '工作区路径', en: 'Worktree Path' }, value: '$.worktreePath', mono: true },
          { label: { zh: '分配状态', en: 'Allocation' }, value: '$.allocationStatus' },
        ]),
        sdui.codeDiffBlock('$.unifiedDiff', { language: 'diff', maxLines: 200 }),
      ], 'md'),
    },
    {
      id: 'worktrees',
      label: { zh: 'Worktrees', en: 'Worktrees' },
      content: sdui.stack('col', [
        sdui.dataList(
          '$.worktrees',
          sdui.stack('row', [
            sdui.stack('col', [
              sdui.text('$.branch', { variant: 'title', maxLines: 1 }),
              sdui.text('$.worktreePath', { variant: 'mono', maxLines: 1 }),
            ], 'xs'),
            sdui.badge('$.status', 'info'),
            sdui.actionButton(
              { zh: '移除', en: 'Remove' },
              {
                kind: 'api',
                method: 'POST',
                path: 'sessions/:sessionId/worktrees/$.id/remove',
                bodyTemplate: { confirmDestructive: true },
                confirm: { zh: '确认移除该 Worktree？', en: 'Remove this git worktree?' },
              },
              { variant: 'danger' },
            ),
          ], 'sm'),
          {
            searchable: true,
            emptyText: { zh: '当前项目暂无活跃隔离 Worktree', en: 'No active isolated worktrees yet' },
          },
        ),
        sdui.form(
          {
            branchName: {
              type: 'string',
              title: { zh: '新分支名', en: 'Branch Name' },
              uiWidget: 'text',
            },
            baseRef: {
              type: 'string',
              title: { zh: '基线引用', en: 'Base Ref' },
              default: 'HEAD',
              uiWidget: 'text',
            },
            forkDirty: {
              type: 'boolean',
              title: { zh: '复制未提交改动（只读 stash create）', en: 'Fork uncommitted changes (read-only stash create)' },
              default: false,
              uiWidget: 'toggle',
            },
          },
          { zh: '创建隔离 Worktree', en: 'Create Worktree' },
          {
            kind: 'api',
            method: 'POST',
            path: 'sessions/:sessionId/worktrees',
            bodyTemplate: {
              branchName: '$.branchName',
              baseRef: '$.baseRef',
              forkDirty: '$.forkDirty',
            },
          },
        ),
      ], 'md'),
    },
    {
      id: 'pr',
      label: { zh: '提交与 PR', en: 'Commit & PR' },
      content: sdui.stack('col', [
        sdui.form(
          {
            message: {
              type: 'string',
              title: { zh: '提交说明', en: 'Commit Message' },
              uiWidget: 'textarea',
            },
            stageAll: {
              type: 'boolean',
              title: { zh: '暂存全部改动', en: 'Stage all changes' },
              default: true,
              uiWidget: 'toggle',
            },
          },
          { zh: '提交改动', en: 'Commit Changes' },
          {
            kind: 'api',
            method: 'POST',
            path: 'sessions/:sessionId/commit',
            bodyTemplate: {
              message: '$.message',
              stageAll: '$.stageAll',
            },
          },
        ),
        sdui.form(
          {
            remoteUrl: {
              type: 'string',
              title: { zh: '远端 HTTPS 仓库地址', en: 'Remote HTTPS URL' },
              uiWidget: 'text',
            },
            remoteBranch: {
              type: 'string',
              title: { zh: '远端分支名（可选）', en: 'Remote Branch (optional)' },
              uiWidget: 'text',
            },
          },
          { zh: '推送当前分支', en: 'Push Branch' },
          {
            kind: 'api',
            method: 'POST',
            path: 'sessions/:sessionId/push',
            bodyTemplate: {
              remoteUrl: '$.remoteUrl',
              remoteBranch: '$.remoteBranch',
            },
            confirm: { zh: '确认将当前 Worktree 分支推送至远端？', en: 'Push the current worktree branch to remote?' },
          },
        ),
        sdui.form(
          {
            title: {
              type: 'string',
              title: { zh: 'PR 标题', en: 'PR Title' },
              uiWidget: 'text',
            },
            baseRef: {
              type: 'string',
              title: { zh: '目标分支', en: 'Target Base Branch' },
              default: 'main',
              uiWidget: 'text',
            },
            body: {
              type: 'string',
              title: { zh: 'PR 描述', en: 'PR Description' },
              uiWidget: 'textarea',
            },
          },
          { zh: '准备并创建 PR', en: 'Prepare & Open PR' },
          {
            kind: 'api',
            method: 'POST',
            path: 'sessions/:sessionId/pr',
            bodyTemplate: {
              title: '$.title',
              baseRef: '$.baseRef',
              body: '$.body',
            },
            confirm: { zh: '确认创建 Pull Request？', en: 'Create this Pull Request?' },
          },
        ),
      ], 'md'),
    },
  ]),
  { dataEndpoint: 'sessions/:sessionId/worktree-pr' },
)

export const orcaGitPlugin = definePlugin({
  trustTier: 'community_local',
  manifest: {
    id: ORCA_GIT_PLUGIN_ID,
    slug: ORCA_GIT_PLUGIN_SLUG,
    version: ORCA_GIT_VERSION,
    pluginApiVersion: PLUGIN_API_VERSION,
    displayName: { zh: 'Git & Worktree 工作流', en: 'Git & Worktree' },
    description: {
      zh: '每会话隔离 Git Worktree、SVG 分支与提交图、行级批注回灌 Diff 面板（替换核心变更并在停用时自动恢复）、多 Agent 并发冲突预警与人工确认合并/PR 闭环。',
      en: 'Isolated git worktrees per session, SVG branch & commit DAG, inline-annotated Diff inspector replacing Core Changes (with graceful disable fallback), multi-agent conflict alerts, and human-gated merge/PR closure.',
    },
    author: { name: 'AnywhereAI Community', url: 'https://github.com/Fanzy27/anywhereai-plugins' },
    license: 'Apache-2.0',
    icon: 'git-branch',
    distribution: {
      builtin: false,
      recommended: false,
      category: 'devtools',
    },
    presentation: {
      tagline: {
        zh: '每次编码对话独立 Git Worktree 隔离开发，集成提交分支图、行级批注、跨分支冲突预警与安全合并/PR 闭环',
        en: 'Isolated Git worktree per chat with commit DAG, line-level review feedback, cross-worktree conflict alerts, and human-gated merge/PR closure',
      },
      overview: {
        zh: '在输入框上方极简分支条一键后台新建独立 Worktree，保持主工作区始终干净；右侧统一工作台内置 SVG 分支提交图、行级批注回灌 Diff、跨分支同文件冲突预警与安全收尾闭环。',
        en: 'Create isolated Git worktrees right above the composer while keeping your main checkout clean. Inspect live commit DAGs and diffs with inline review feedback, catch cross-worktree file overlaps, and merge or ship safely.',
      },
      accentColor: '#059669',
      highlights: [
        {
          title: { zh: '每会话独立隔离工作区', en: 'Isolated Worktree Per Chat' },
          description: { zh: '每个会话拥有独立分支与工作目录，互不干扰，主分支始终干净无污染', en: 'Each coding session runs in its own isolated branch and checkout while keeping main spotless' },
        },
        {
          title: { zh: '沉浸式代码 Diff 面板', en: 'Rich Diff & Line Quoting' },
          description: { zh: '点击代码行即可引用到对话讨论，停用后自动恢复原版变更面板', en: 'Click any diff line to quote it in chat; disabling seamlessly restores the built-in Changes tab' },
        },
        {
          title: { zh: '推送与 PR 人工拍板护栏', en: 'Human-Gated Push & PRs' },
          description: { zh: '远端 Push 与 PR 结论均需你亲手确认，绝不私自推送代码', en: 'Remote pushes and PR approvals always require your explicit confirmation' },
        },
      ],
      preview: {
        title: { zh: 'feat/worktree-demo · +12 / -3', en: 'feat/worktree-demo · +12 / -3' },
        lines: [
          { zh: '+ export function resolveRoute(routes, path) {', en: '+ export function resolveRoute(routes, path) {' },
          { zh: '  [点击代码行引用到对话]  [一键整理 PR 草案]', en: '  [Quote line in chat]  [Draft Pull Request]' },
        ],
      },
    },
    dependencies: {
      recommended: ['anywhere.inbox', 'anywhere.daily'],
    },
    engines: {
      anywhereai: '>=0.2.0-0',
      protocolFeatures: ['plugins.v1', 'bot.templates.v1', 'device.verbs.git.v1'],
    },
    runtime: {
      core: {
        kind: 'out-of-proc-sidecar',
        stateScope: 'device_workspace',
        defaultPlacement: 'device-workspace',
        transport: 'stdio',
        command: 'node',
        args: ['./sidecar.mjs'],
        idleSuspendSec: 600,
        memoryLimitMb: 160,
      },
      web: {
        tier: 'sandboxed-webview',
        assetsDir: './web-dist',
        sduiFile: './manifest.json',
      },
    },
    permissions: [
      'storage:kv',
      'storage:sqlite',
      { kind: 'network:outbound', domains: ['api.github.com', 'gitlab.com'] },
      { kind: 'oauth:connector', providers: ['github', 'gitlab'] },
      'routes:http',
      'session:read',
      'session:lifecycle',
      'workspace:allocate',
      { kind: 'device:verbs', verbs: ['git.worktree', 'git.inspect', 'git.push', 'workspace.read_meta'] },
      'bot:register',
      'ai:inject:bots',
      'ai:inject:user-sessions',
      { kind: 'capability:consume', capability: 'inbox.cards' },
      { kind: 'capability:consume', capability: 'daily.todos' },
    ],
    capabilities: {
      provides: [
        {
          id: 'git.devops',
          version: '1.0.0',
          methods: ['listWorktrees', 'getSessionBranch', 'preparePr'],
        },
      ],
      optional: [
        { capability: 'inbox.cards', versionRange: '^1.0.0' },
        { capability: 'daily.todos', versionRange: '^1.0.0' },
      ],
    },
    migration: defineMigration({
      schemaVersion: 1,
      exportMethod: 'migration.export',
      importMethod: 'migration.import',
      fullResyncMethod: 'migration.fullResync',
    }),
    contributes: {
      ui: {
        settingsWorkbench: {
          defaultPageId: 'worktree',
          pages: [
            {
              id: 'worktree',
              title: { zh: 'Worktree 与默认分支', en: 'Worktrees & Base Branch' },
              subtitle: { zh: '控制新建会话自动隔离工作区与基线分支', en: 'Configure default isolated worktrees and base git ref' },
              icon: 'git-branch',
              order: 10,
              mode: 'schema-subset',
              schemaKeys: ['autoWorktree', 'baseBranch'],
            },
            {
              id: 'safety',
              title: { zh: '未提交改动与安全策略', en: 'Uncommitted Edits & Safety' },
              subtitle: { zh: '配置脏工作区快照策略与安全护栏说明', en: 'Configure dirty checkout snapshot policy and safety guardrails' },
              icon: 'shield-check',
              order: 20,
              mode: 'schema-subset',
              schemaKeys: ['forkDirty'],
            },
          ],
        },
        draftSessionOptions: [
          {
            id: 'worktree-opts',
            label: { zh: '隔离 Git Worktree', en: 'Isolated Git Worktree' },
            icon: 'git-fork',
            when: { workspaceContains: ['.git'] },
            fields: {
              useWorktree: {
                type: 'boolean',
                title: { zh: '使用独立 Git Worktree 分支', en: 'Use isolated git worktree' },
                default: false,
                uiWidget: 'toggle',
              },
              baseRef: {
                type: 'string',
                title: { zh: '基准分支', en: 'Base branch / ref' },
                default: 'HEAD',
                uiWidget: 'text',
              },
              branchName: {
                type: 'string',
                title: { zh: '分支名（可选）', en: 'Branch name (optional)' },
                uiWidget: 'text',
              },
              forkDirty: {
                type: 'boolean',
                title: { zh: '复制未提交改动', en: 'Fork uncommitted changes' },
                default: false,
                uiWidget: 'toggle',
              },
            },
          },
        ],
        inspectorTabs: [
          {
            id: 'worktree-pr',
            title: { zh: 'Git', en: 'Git' },
            icon: 'git-branch',
            order: 25,
            replacesCoreTab: 'changes',
            when: { surfaces: ['chat'], workspaceContains: ['.git'] },
            keepMounted: false,
            sdui: ORCA_GIT_WORKTREE_PR_VIEW,
            view: {
              tier: 'sandboxed-webview',
              entry: 'worktree-diff.html',
              mobileFallback: ORCA_GIT_WORKTREE_PR_VIEW,
            },
          },
        ],
        workspaceViewers: [
          {
            id: 'worktree-diff',
            title: { zh: 'Worktree Diff 伴读', en: 'Worktree Diff' },
            icon: 'git-branch',
            resourceSchemes: ['worktree'],
            defaultSplitRatio: 0.5,
            keepMounted: false,
            view: {
              tier: 'sandboxed-webview',
              entry: 'worktree-diff.html',
              mobileFallback: ORCA_GIT_WORKTREE_PR_VIEW,
            },
          },
        ],
        linkSchemes: [
          {
            scheme: 'worktree',
            icon: 'git-branch',
            onClick: { kind: 'open_viewer', viewerId: 'worktree-diff' },
          },
        ],
        quickSettings: [
          {
            id: 'worktree',
            title: { zh: 'Worktree', en: 'Worktree' },
            subtitle: { zh: '会话隔离分支', en: 'Isolated branches' },
            icon: 'git-branch',
            accentColor: '#059669',
            kind: 'tile',
            order: 40,
            targetSection: 'plugin:community.orca-git',
            configToggleKey: 'autoWorktree',
          },
        ],
      },
      botTemplates: [
        defineBotTemplate({
          key: 'reviewer',
          defaultName: { zh: '代码审查员', en: 'PR Reviewer' },
          defaultRole: {
            zh: '审查 PR Diff、安全边界与测试覆盖并发表结构化评审意见',
            en: 'Review PR diffs for security, regressions, and test coverage',
          },
          cardinality: 'per_project',
          autoProvision: false,
          nativeToolPolicy: 'readonly_sandbox',
          headless: true,
          executionStance: 'scoped_mcp_only',
          allowExternalMcpRelay: false,
          sessionMode: 'ephemeral_worker',
          baseSystemPrompt: {
            zh: '你是严格的代码审查员。通过 {{tool:worktree_status}} / {{tool:worktree_diff}} / {{tool:prepare_pr}} 检查变更，仅使用 {{tool:post_review_comment}} 对当前绑定 PR 发表结构化评审意见（批准/合并须由人工显式确认）。',
            en: 'You are a strict PR reviewer. Inspect diffs via {{tool:worktree_status}} / {{tool:worktree_diff}} / {{tool:prepare_pr}} and post structured review comments via {{tool:post_review_comment}} (approvals require explicit human confirmation).',
          },
          defaultToolGrants: {
            pluginTools: ['worktree_status', 'worktree_diff', 'prepare_pr', 'post_review_comment'],
            optionalCapabilityTools: [{ capability: 'inbox.cards', tools: ['review_request'] }],
          },
          triggers: [{ kind: 'manual' }, { kind: 'event', eventName: 'orcagit:pr.opened' }],
        }),
      ],
      tools: [
        defineTool({
          name: 'worktree_status',
          description: 'Inspect current session git worktree branch, ahead/behind counts, and dirty files.',
          inputSchema: { type: 'object', properties: { repoPath: { type: 'string' } }, additionalProperties: false },
          tier: 'read',
          executor: { kind: 'device_verb', verb: 'git.status' },
          recommendedTargets: {
            scopes: ['workspace_sessions', 'plugin_bots'],
            botTemplates: [ORCA_GIT_REVIEWER_TEMPLATE_ID],
            workspaceContains: ['.git'],
          },
        }),
        defineTool({
          name: 'worktree_diff',
          description: 'Inspect unified diff and diffstat of the current session git worktree.',
          inputSchema: {
            type: 'object',
            properties: {
              repoPath: { type: 'string' },
              baseRef: { type: 'string' },
              staged: { type: 'boolean' },
            },
            additionalProperties: false,
          },
          tier: 'read',
          executor: { kind: 'device_verb', verb: 'git.diff' },
          recommendedTargets: {
            scopes: ['workspace_sessions', 'plugin_bots'],
            botTemplates: [ORCA_GIT_REVIEWER_TEMPLATE_ID],
            workspaceContains: ['.git'],
          },
        }),
        defineTool({
          name: 'list_worktrees',
          description: 'List git worktrees attached to the current repository.',
          inputSchema: { type: 'object', properties: { repoPath: { type: 'string' } }, additionalProperties: false },
          tier: 'read',
          stewardControlPlane: true,
          executor: { kind: 'device_verb', verb: 'git.worktree.list' },
          recommendedTargets: {
            scopes: ['workspace_sessions', 'plugin_bots'],
            botTemplates: [ORCA_GIT_REVIEWER_TEMPLATE_ID],
            workspaceContains: ['.git'],
          },
        }),
        defineTool({
          name: 'list_branches',
          description: 'List local and optional remote git branches.',
          inputSchema: {
            type: 'object',
            properties: { repoPath: { type: 'string' }, includeRemote: { type: 'boolean' } },
            additionalProperties: false,
          },
          tier: 'read',
          executor: { kind: 'device_verb', verb: 'git.branches' },
          recommendedTargets: {
            scopes: ['workspace_sessions'],
            workspaceContains: ['.git'],
          },
        }),
        defineTool({
          name: 'prepare_pr',
          description: 'Collect commits, diffstat, and bounded unified diff against baseRef to prepare a PR.',
          inputSchema: {
            type: 'object',
            properties: {
              repoPath: { type: 'string' },
              baseRef: { type: 'string' },
              headBranch: { type: 'string' },
            },
            required: ['baseRef'],
            additionalProperties: false,
          },
          tier: 'read',
          executor: { kind: 'device_verb', verb: 'git.pr.prepare' },
          recommendedTargets: {
            scopes: ['workspace_sessions', 'plugin_bots'],
            botTemplates: [ORCA_GIT_REVIEWER_TEMPLATE_ID],
            workspaceContains: ['.git'],
          },
        }),
        defineTool({
          name: 'commit_worktree',
          description: 'Stage and commit changes strictly inside the session-bound isolated git worktree.',
          inputSchema: {
            type: 'object',
            properties: {
              repoPath: { type: 'string' },
              branchName: { type: 'string' },
              message: { type: 'string', minLength: 1 },
              stageAll: { type: 'boolean' },
              paths: { type: 'array' },
              force: { type: 'boolean' },
            },
            required: ['message'],
            additionalProperties: false,
          },
          tier: 'act',
          taintPolicy: 'safe_scoped_sink',
          taintScope: {
            boundary: 'bound_worktree',
            pathArgKeys: ['repoPath'],
            branchArgKeys: ['branchName'],
            forbidTrueArgKeys: ['force'],
          },
          executor: { kind: 'device_verb', verb: 'git.commit' },
          recommendedTargets: {
            scopes: ['workspace_sessions'],
            workspaceContains: ['.git'],
          },
        }),
        defineTool({
          name: 'post_review_comment',
          description: 'Post non-destructive PR review comments strictly scoped to the triggering (repo, prNumber).',
          inputSchema: {
            type: 'object',
            properties: {
              repo: { type: 'string' },
              prNumber: { type: 'integer', minimum: 1 },
              verdict: { type: 'string', enum: ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'] },
              summary: { type: 'string', minLength: 1 },
              comments: { type: 'array' },
            },
            required: ['prNumber', 'summary'],
            additionalProperties: false,
          },
          tier: 'act',
          taintPolicy: 'safe_scoped_sink',
          taintScope: {
            boundary: 'bound_pr',
            repoArgKeys: ['repo'],
            prNumberArgKeys: ['prNumber'],
            verdictArgKey: 'verdict',
            allowedVerdicts: ['COMMENT'],
          },
          idempotent: true,
          executor: { kind: 'sidecar_mcp', toolName: 'post_review_comment' },
          recommendedTargets: {
            scopes: ['plugin_bots', 'workspace_sessions'],
            botTemplates: [ORCA_GIT_REVIEWER_TEMPLATE_ID],
          },
        }),
        defineTool({
          name: 'push_branch',
          description: 'Push the session worktree branch via hardened git.push (always requires explicit human confirmation).',
          inputSchema: {
            type: 'object',
            properties: {
              repoPath: { type: 'string' },
              remoteUrl: { type: 'string' },
              branchName: { type: 'string' },
              remoteBranch: { type: 'string' },
              setUpstream: { type: 'boolean' },
            },
            required: ['remoteUrl', 'branchName'],
            additionalProperties: false,
          },
          tier: 'act',
          taintPolicy: 'strict_confirm',
          requiresHumanApproval: true,
          executor: { kind: 'device_verb', verb: 'git.push' },
          recommendedTargets: {
            scopes: ['workspace_sessions'],
            workspaceContains: ['.git'],
          },
        }),
        defineTool({
          name: 'submit_pr_verdict',
          description: 'Submit APPROVE or REQUEST_CHANGES verdict on a PR (always requires explicit human confirmation).',
          inputSchema: {
            type: 'object',
            properties: {
              repo: { type: 'string' },
              prNumber: { type: 'integer', minimum: 1 },
              verdict: { type: 'string', enum: ['APPROVE', 'REQUEST_CHANGES'] },
              body: { type: 'string' },
            },
            required: ['prNumber', 'verdict'],
            additionalProperties: false,
          },
          tier: 'act',
          taintPolicy: 'strict_confirm',
          requiresHumanApproval: true,
          idempotent: true,
          executor: { kind: 'sidecar_mcp', toolName: 'submit_pr_verdict' },
          recommendedTargets: {
            scopes: ['plugin_bots', 'workspace_sessions'],
            botTemplates: [ORCA_GIT_REVIEWER_TEMPLATE_ID],
          },
        }),
      ],
      prompts: [
        definePrompt({
          id: 'git-worktree-discipline',
          channel: 'static_system',
          priority: 120,
          semanticTags: ['git_workflow', 'worktree'],
          tokenBudget: { maxTokens: 180, overflow: 'truncate' },
          recommendedTargets: {
            scopes: ['workspace_sessions'],
            workspaceContains: ['.git'],
          },
          template: {
            zh: 'Git & Worktree 插件已启用：在独立 Git Worktree 分支中开发时，通过 {{tool:worktree_status}} 与 {{tool:worktree_diff}} 核对改动，禁止强推 main/master，完成后通过 {{tool:prepare_pr}} 准备 PR 审查。',
            en: 'Git & Worktree active: inspect changes via {{tool:worktree_status}} and {{tool:worktree_diff}}, never force-push main/master, and prepare PRs via {{tool:prepare_pr}}.',
          },
        }),
      ],
    },
    settingsSchema: {
      type: 'object',
      properties: {
        autoWorktree: {
          type: 'boolean',
          title: { zh: '新建项目会话默认开启隔离 Worktree', en: 'Enable isolated worktree by default on new sessions' },
          description: { zh: '也可在每次新建对话的插件选项里临时勾选或关闭', en: 'Can still be overridden per new chat in draft options' },
          default: true,
          uiWidget: 'toggle',
        },
        baseBranch: {
          type: 'string',
          title: { zh: '默认基线分支', en: 'Default base branch' },
          description: { zh: '创建新隔离分支时默认基于该分支切出', en: 'Base git ref used when creating new worktrees' },
          default: 'HEAD',
          enum: ['HEAD', 'main', 'develop'],
          uiWidget: 'select',
        },
        forkDirty: {
          type: 'boolean',
          title: { zh: '自动携带当前未提交改动', en: 'Carry uncommitted changes into new worktrees' },
          description: { zh: '以只读快照方式复制到新工作区，不改动原目录状态', en: 'Copies uncommitted edits read-only without modifying the original checkout' },
          default: false,
          uiWidget: 'toggle',
        },
      },
    },
  },
})

export const ORCA_GIT_MANIFEST = orcaGitPlugin.manifest
