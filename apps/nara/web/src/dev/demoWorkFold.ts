/**
 * Demo fixtures for the work fold and the pull request panel: one long finished turn, a scripted
 * run that plays when a message is sent in that thread, and request statuses that move forward a
 * step on every read.
 */
import type { PrStatusResult, SessionPrRef } from '@cindy/maker-shared';
import { projectHistoryWorkLines } from '@cindy/maker-shared/message-window';
import type { ThreadPrEntry } from '../prStatus';
import { HISTORY_VIEW_VERSION, type HistoryViewPage, type HistoryWorkSummary } from '../historyView';
import type { RawMessage } from '../types';

export const DEMO_WORK_FOLD_SESSION_ID = 'sess-work-fold';
export const DEMO_WORK_DETAILS_SESSION_ID = 'sess-work-details';

type Tool = [name: string, input: Record<string, unknown>, result: string, isError?: boolean];

interface Phase {
  say: string;
  tools: Tool[];
}

const bash = (command: string, result = 'ok', isError = false): Tool => ['Bash', { command }, result, isError];
const read = (file: string): Tool => ['Read', { file_path: `/workspace/cindy/${file}` }, `Read ${file}`];
const edit = (file: string): Tool => ['Edit', { file_path: `/workspace/cindy/${file}` }, `Edited ${file}`];
const grep = (pattern: string): Tool => ['Grep', { pattern, path: 'apps/nara/web/src' }, '12 matches'];

const FINISHED_PHASES: Phase[] = [
  {
    say: '先看设置页现有的分区结构和用量数据从哪里来。',
    tools: [
      grep('settings/'),
      read('apps/nara/web/src/components/SettingsView.tsx'),
      read('apps/nara/web/src/router.ts'),
      grep('usage'),
      read('apps/nara/web/src/net/browserRuntime.ts'),
    ],
  },
  {
    say: '数据读取先落地：解析各供应商的额度窗口，并配单测。',
    tools: [
      edit('apps/nara/web/src/providerUsage.ts'),
      edit('apps/nara/web/src/net/providerUsageRead.ts'),
      edit('apps/nara/web/src/providerUsage.test.ts'),
      bash('pnpm --filter @cindy/nara test -- providerUsage', '31 passed'),
    ],
  },
  {
    say: '全部 617 个测试通过。接下来做生产构建、查看是否需要写更新公告，然后本地代码审查。',
    tools: [
      bash('pnpm --filter @cindy/nara build', 'built in 9.4s'),
      read('apps/nara/announcements/README.md'),
      edit('apps/nara/announcements/2026-12-03-provider-usage/en.md'),
      bash('pnpm --filter @cindy/nara typecheck'),
    ],
  },
  {
    say: '自查时发现一个误导点：电脑在线但读取失败时会显示「暂无订阅账号」。补一条准确的提示文案后再进入代码审查。',
    tools: [
      edit('apps/nara/web/src/components/ProviderUsageView.tsx'),
      edit('apps/nara/web/src/i18n/en.ts'),
      bash('pnpm --filter @cindy/nara test -- i18n', '1 failed', true),
      edit('apps/nara/web/src/i18n/locales/zh-CN.ts'),
      bash('pnpm --filter @cindy/nara test -- i18n', '48 passed'),
    ],
  },
  {
    say: '代码已就绪，现在分三个提交落库（数据读取、设置页界面、更新公告），随后跑本地 codex 审查。',
    tools: [
      bash('git add -A && git commit -s -m "✨ feat(nara): read provider quotas"'),
      bash('git commit -s -m "✨ feat(nara): show usage in settings"'),
      bash('git commit -s -m "📝 docs(nara): announce provider usage"'),
      bash('codex review --base origin/nara', '9 findings'),
    ],
  },
  {
    say: '九条修复已改完并通过类型检查，现在为它们补回归测试并回浏览器复查图表交互。',
    tools: [
      edit('apps/nara/web/src/providerUsageStore.ts'),
      edit('apps/nara/web/src/providerUsageStore.test.ts'),
      bash('pnpm --filter @cindy/nara test', '624 passed'),
      ['browser', { action: 'open', url: 'http://127.0.0.1:5173/usage?demo=1' }, 'opened'],
    ],
  },
  {
    say: '本地检查全部通过（624 个测试、类型检查、构建）。现在推送分支并开 PR。',
    tools: [
      bash('git push -u origin feat/nara-provider-usage'),
      bash('gh pr create --base nara --title "feat(nara): show provider quotas and usage in settings"', 'https://github.com/xdanger/cindy/pull/129'),
      ['ghost_call', { ghost_id: 'cindy-github', tool: 'pr_card', args: { repo: 'xdanger/cindy', pr: '129' } }, '{"ok":true}'],
    ],
  },
];

const FINISHED_ANSWER =
  'PR #129 已创建：https://github.com/xdanger/cindy/pull/129 。Copilot 审查已请求，`nara-ci` 和 Greptile 正在跑，等检查结束后处理审查意见。';

function phaseMessages(
  phases: readonly Phase[],
  idPrefix: string,
  startMs: number,
  endMs: number,
): { messages: RawMessage[]; endedAtMs: number } {
  const events = phases.reduce((sum, phase) => sum + 1 + phase.tools.length * 2, 0);
  const stepMs = (endMs - startMs) / (events + 1);
  let cursor = startMs;
  let seq = 0;
  const next = () => {
    cursor += stepMs;
    seq += 1;
    return { id: `${idPrefix}-${seq}`, createdAt: Math.round(cursor) };
  };
  const messages: RawMessage[] = [];
  for (const phase of phases) {
    messages.push({ ...next(), role: 'assistant', content: phase.say });
    for (const [toolName, input, result, isError] of phase.tools) {
      const use = next();
      messages.push({ ...use, toolUseId: `call-${use.id}`, role: 'tool_use', content: { toolName, input } });
      messages.push({
        ...next(),
        toolUseId: `call-${use.id}`,
        role: 'tool_result',
        content: isError ? { content: result, is_error: true } : result,
      });
    }
  }
  return { messages, endedAtMs: cursor };
}

export function buildDemoWorkFoldMessages(now: number): RawMessage[] {
  const startedAt = now - 34 * 60 * 1000;
  const { messages, endedAtMs } = phaseMessages(FINISHED_PHASES, 'm-wf', startedAt, startedAt + 28.5 * 60 * 1000);
  const autoStart = Math.round(endedAtMs) + 45_000;
  const autoPhases: Phase[] = [
    {
      say: '拉取 PR #129 最新状态与 CI 结果。',
      tools: [bash('gh pr checks 129', 'nara-ci pass'), read('apps/nara/web/src/components/MessageActionBar.tsx')],
    },
    {
      say: '核对视频结算状态展示与窄屏布局。',
      tools: [bash('pnpm --filter @cindy/nara typecheck', 'ok')],
    },
  ];
  const autoWork = phaseMessages(autoPhases, 'm-wf-auto', autoStart, autoStart + 42_000);
  return [
    {
      id: 'm-wf-user',
      clientId: 'm-wf-user',
      role: 'user',
      content: '在设置里加一个供应商用量面板：订阅额度的剩余窗口，加上近 30 天的用量趋势。做完直接开 PR。',
      createdAt: startedAt,
    },
    ...messages,
    {
      id: 'm-wf-answer',
      clientId: 'm-wf-answer',
      role: 'assistant',
      content: FINISHED_ANSWER,
      createdAt: Math.round(endedAtMs) + 4_000,
      agentMeta: {
        turnCompleted: true,
        turnUsageDetails: {
          inputTokens: 18_400,
          outputTokens: 12_200,
          cacheReadTokens: 326_000,
          cacheCreateTokens: 55_400,
          totalTokens: 412_000,
          videoSettlements: [
            {
              model: 'veo-3.1',
              currency: 'USD',
              state: 'complete',
              chargedAmount: '0.42',
            },
          ],
        },
        turnCost: {
          amount: 1.84,
          currency: 'USD',
          kind: 'value-estimate',
          approximate: true,
        },
      },
    },
    {
      id: 'm-wf-auto-trigger',
      clientId: 'm-wf-auto-trigger',
      role: 'user',
      content: '巡检 PR #129 的检查状态与结算展示，若全部通过则汇报摘要。',
      createdAt: autoStart,
      agentMeta: {
        origin: {
          kind: 'scheduler',
          scheduleId: 'sch-morning-pr',
          scheduleName: 'Morning PR & UI audit',
          runId: 'run-wf-1',
        },
      },
    },
    ...autoWork.messages,
    {
      id: 'm-wf-auto-answer',
      clientId: 'm-wf-auto-answer',
      role: 'assistant',
      content: 'PR #129 各项检查均已通过，可直接合入。',
      createdAt: Math.round(autoWork.endedAtMs) + 3_000,
      agentMeta: {
        turnCompleted: true,
        turnUsageDetails: {
          videoSettlements: [
            {
              model: 'kling-2.1',
              currency: 'USD',
              state: 'pending',
            },
          ],
        },
      },
    },
  ];
}

const DETAILS_PHASES: Phase[] = [
  {
    say: '先通读设置页相关的文件。',
    tools: [
      'SettingsView.tsx',
      'ProviderUsageView.tsx',
      'ThreadView.tsx',
      'TurnFold.tsx',
      'ActivityGroup.tsx',
      'MessageActionBar.tsx',
      'Spinner.tsx',
      'OrcaWorkerPane.tsx',
    ].map((file) => read(`apps/nara/web/src/components/${file}`)),
  },
  {
    say: '结构清楚了，下一步检查测试与类型。',
    tools: [bash('pnpm --filter @cindy/nara typecheck'), bash('pnpm --filter @cindy/nara test', '624 passed')],
  },
];

export function buildDemoWorkDetailsMessages(now: number): RawMessage[] {
  const startedAt = now - 6 * 60 * 1000;
  return [
    {
      id: 'm-wd-user',
      clientId: 'm-wd-user',
      role: 'user',
      content: '梳理设置页的结构，检查通过后告诉我。',
      createdAt: startedAt,
    },
    ...phaseMessages(DETAILS_PHASES, 'm-wd', startedAt, now - 60_000).messages,
    {
      id: 'm-wd-note',
      clientId: 'm-wd-note',
      role: 'assistant',
      content: '两项检查都通过，继续看 CI。',
      createdAt: now - 50_000,
    },
  ];
}

export function buildDemoHistoryView(
  messages: readonly RawMessage[],
  running: boolean,
): HistoryViewPage<never> {
  const items: unknown[] = [];
  let work: RawMessage[] = [];
  const flush = (isStreaming: boolean) => {
    const first = work[0];
    const last = work[work.length - 1];
    if (!first?.id || !last?.id) return;
    const content = JSON.stringify(work);
    const base = `${first.id}:${last.id}:${work.length}:${content.length}`;
    const summary: HistoryWorkSummary = {
      key: `work:${first.id}`,
      firstMessageId: first.id,
      lastMessageId: last.id,
      startedAtMs: Date.parse(String(first.createdAt)),
      endedAtMs: Date.parse(String(last.createdAt)),
      isStreaming,
      messageCount: work.length,
      toolCount: work.filter((message) => message.role === 'tool_use').length,
      revision: `${base}:s${messages.length}`,
      ...(isStreaming
        ? {
            lines: projectHistoryWorkLines(
              work.map((message) => ({
                id: String(message.id),
                clientId: message.clientId ?? String(message.id),
                role: String(message.role),
                content: message.content,
                createdAt: String(message.createdAt),
                toolUseId: message.toolUseId,
              })),
              true,
            ),
          }
        : { contentRevision: base }),
    };
    items.push({ type: 'work', key: summary.key, summary });
    work = [];
  };
  for (const message of messages) {
    if (message.role === 'tool_use' || message.role === 'tool_result') {
      work.push(message);
      continue;
    }
    flush(false);
    items.push({ type: 'messages', key: `messages:${message.id}`, messages: [message] });
  }
  flush(running);
  return {
    version: HISTORY_VIEW_VERSION,
    items: items as HistoryViewPage<never>['items'],
    nextCursor: null,
    hasMore: false,
  };
}

const SCRIPT_PHASES: Phase[] = [
  {
    say: '先看 CI 现在跑到哪一步。',
    tools: [bash('gh pr checks 129', 'nara-ci  pending'), bash('gh run watch 9911', 'in_progress')],
  },
  {
    say: 'Copilot 留了三条意见，其中两条是真问题：刷新计时器在页面隐藏后没有停，另一条是百分比取整。逐条修。',
    tools: [
      bash('gh api repos/xdanger/cindy/pulls/129/comments', '3 comments'),
      read('apps/nara/web/src/providerUsageStore.ts'),
      edit('apps/nara/web/src/providerUsageStore.ts'),
      edit('apps/nara/web/src/providerUsage.ts'),
      bash('pnpm --filter @cindy/nara test -- providerUsage', '2 failed', true),
      edit('apps/nara/web/src/providerUsage.test.ts'),
      bash('pnpm --filter @cindy/nara test -- providerUsage', '34 passed'),
    ],
  },
  {
    say: '修复已推送，逐条回复并关闭了审查线程。再等一轮检查。',
    tools: [
      bash('git commit -s -m "🐛 fix(nara): stop usage refresh while hidden" && git push'),
      bash('gh api graphql -f query=resolveReviewThread', 'resolved 3'),
      bash('gh pr checks 129 --watch', 'All checks were successful'),
    ],
  },
];

const SCRIPT_ANSWER = '检查全部通过，三条审查意见都已处理并关闭，PR 可以合并了。';

export interface DemoWorkScriptStep {
  afterMs: number;
  message: RawMessage;
}

/** A run that plays out over about twenty seconds: three phases, then the reply. */
export function buildDemoWorkScript(runId: string): { steps: DemoWorkScriptStep[]; totalMs: number } {
  const { messages } = phaseMessages(SCRIPT_PHASES, `m-wf-${runId}`, 0, 1);
  const steps: DemoWorkScriptStep[] = [];
  let afterMs = 400;
  for (const message of messages) {
    steps.push({ afterMs, message });
    afterMs += message.role === 'assistant' ? 1_100 : message.role === 'tool_use' ? 900 : 350;
  }
  steps.push({
    afterMs: afterMs + 600,
    message: {
      id: `m-wf-${runId}-answer`,
      clientId: `m-wf-${runId}-answer`,
      role: 'assistant',
      content: SCRIPT_ANSWER,
      agentMeta: { turnCompleted: true },
    },
  });
  return { steps, totalMs: afterMs + 600 };
}

type OkStatus = Extract<PrStatusResult, { ok: true }>;

interface DemoPr {
  number: number;
  title: string;
  branch: string;
  /** Minutes since the task last mentioned it. */
  seenMinutesAgo: number;
  status: Partial<OkStatus>;
  /** Changes applied from the given read on, so a card can be watched moving to the front. */
  later?: Array<[fromRead: number, patch: Partial<OkStatus>]>;
}

const checks = (passed: number, pending: number, failed = 0, skipped = 0) => ({
  total: passed + pending + failed + skipped,
  failed,
  passed,
  pending,
  skipped,
});

const DEMO_PRS: DemoPr[] = [
  {
    number: 144,
    title: 'perf(nara): 侧边栏切换会话前预读本地对话，消除加载闪烁',
    branch: 'perf/nara-thread-switch-prefetch',
    seenMinutesAgo: 1,
    status: { checks: checks(0, 2), mergeState: 'BLOCKED' },
    later: [[4, { checks: checks(2, 0), mergeState: 'CLEAN' }]],
  },
  {
    number: 129,
    title: 'feat(nara): show provider quotas and usage in settings',
    branch: 'feat/nara-provider-usage',
    seenMinutesAgo: 4,
    status: { checks: checks(5, 9), unresolvedCount: 3, commentCount: 11, mergeState: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' },
    later: [
      [2, { checks: checks(9, 4, 1), unresolvedCount: 3 }],
      [5, { status: 'merged', checks: checks(13, 0, 0, 1), unresolvedCount: 0 }],
    ],
  },
  {
    number: 140,
    title: "feat(nara): fold a turn's work into one line and show pull request status",
    branch: 'feat/nara-turn-fold-pr-panel',
    seenMinutesAgo: 8,
    status: { status: 'merged', checks: checks(3, 0) },
  },
  {
    number: 136,
    title: 'feat(nara): 任务行悬停信息卡片与一键归档',
    branch: 'feat/nara-thread-hover-card',
    seenMinutesAgo: 15,
    status: { checks: checks(3, 0), unresolvedCount: 2, commentCount: 6, mergeState: 'BLOCKED', reviewDecision: 'CHANGES_REQUESTED' },
    later: [[1, { unresolvedCount: 0, mergeState: 'CLEAN', reviewDecision: 'APPROVED' }]],
  },
  {
    number: 132,
    title: 'feat(nara): add Thin Shell zero-disconnect UI bundle hot-swap',
    branch: 'feat/nara-shell-ui-hotswap',
    seenMinutesAgo: 22,
    status: { status: 'merged', checks: checks(3, 0) },
  },
  {
    number: 97,
    title: 'feat(menubar): lead the macOS quota panel with verdicts and account rows',
    branch: 'feat/menubar-horizontal-quota',
    seenMinutesAgo: 40,
    status: { status: 'draft', checks: checks(11, 0, 0, 2) },
    later: [[3, { status: 'open', checks: checks(4, 9), mergeState: 'BLOCKED' }]],
  },
  {
    number: 122,
    title: 'perf(nara): parallelize cold-start reconnect, preload core.wasm',
    branch: 'perf/nara-cold-start',
    seenMinutesAgo: 60,
    status: { status: 'closed' },
  },
  {
    number: 118,
    title: 'fix(nara): stabilize message hash anchor scroll after lazy history load',
    branch: 'fix/nara-anchor-scroll',
    seenMinutesAgo: 75,
    status: { status: 'merged', checks: checks(4, 0) },
  },
  {
    number: 115,
    title: 'feat(nara): add keyboard shortcut overrides in settings',
    branch: 'feat/nara-shortcut-overrides',
    seenMinutesAgo: 95,
    status: { status: 'merged', checks: checks(4, 0) },
  },
  {
    number: 111,
    title: 'refactor(nara): unify mobile drawer dismiss and focus restoration',
    branch: 'refactor/nara-mobile-drawer',
    seenMinutesAgo: 120,
    status: { status: 'merged', checks: checks(3, 0) },
  },
  {
    number: 108,
    title: 'feat(nara): render inline markdown math with katex',
    branch: 'feat/nara-markdown-math',
    seenMinutesAgo: 150,
    status: { status: 'merged', checks: checks(5, 0) },
  },
  {
    number: 104,
    title: 'fix(nara): preserve IME composition text during rapid draft sync',
    branch: 'fix/nara-ime-draft-sync',
    seenMinutesAgo: 185,
    status: { status: 'merged', checks: checks(4, 0) },
  },
];

/** Every read moves the story one step on: a review clears, a check fails, a draft opens, a merge. */
export function demoThreadPrEntries(sessionId: string, read: number, now: number): ThreadPrEntry[] {
  if (sessionId !== DEMO_WORK_FOLD_SESSION_ID) return [];
  return DEMO_PRS.map((pr) => {
    const patch = (pr.later ?? []).reduce<Partial<OkStatus>>(
      (acc, [fromRead, change]) => (read >= fromRead ? { ...acc, ...change } : acc),
      pr.status,
    );
    const status: PrStatusResult = {
      ok: true,
      owner: 'xdanger',
      repo: 'cindy',
      prNumber: pr.number,
      status: 'open',
      title: pr.title,
      htmlUrl: `https://github.com/xdanger/cindy/pull/${pr.number}`,
      branch: pr.branch,
      baseBranch: 'nara',
      unresolvedCount: 0,
      ...patch,
    };
    const ref = {
      id: `${sessionId}-pr-${pr.number}`,
      sessionId,
      owner: 'xdanger',
      repo: 'cindy',
      prNumber: pr.number,
      url: `https://github.com/xdanger/cindy/pull/${pr.number}`,
      firstSeenAt: now - 2 * 60 * 60 * 1000,
      lastSeenAt: now - pr.seenMinutesAgo * 60 * 1000,
    } as SessionPrRef;
    return { ref, status };
  });
}

const DEMO_CHECK_NAMES: Array<[workflow: string, job: string]> = [
  ['nara-ci', 'nara-ci'],
  ['', 'Greptile Review'],
  ['CI', 'check'],
  ['CodeQL', 'Analyze (javascript-typescript)'],
  ['CodeQL', 'Analyze (actions)'],
  ['Code scanning results', 'CodeQL'],
  ['CI', 'typecheck'],
  ['CI', 'unit (1/4)'],
  ['CI', 'unit (2/4)'],
  ['CI', 'unit (3/4)'],
  ['CI', 'unit (4/4)'],
  ['CI', 'test-hygiene'],
  ['', 'DCO'],
  ['CI', 'i18n'],
];

/**
 * What the computer would answer for one kind of a demo request's details, shaped like GitHub's
 * own rows and matching the counts the card shows at this read.
 */
export function demoPrDetailAnswer(prNumber: number, kind: string, read: number, now: number): unknown {
  const pr = DEMO_PRS.find((item) => item.number === prNumber);
  if (!pr) return { ok: false, errorCode: 'not-found' };
  const status = (pr.later ?? []).reduce<Partial<OkStatus>>(
    (acc, [fromRead, change]) => (read >= fromRead ? { ...acc, ...change } : acc),
    pr.status,
  );
  const repo = 'https://github.com/xdanger/cindy';
  if (kind === 'checks') {
    const counts = status.checks ?? checks(0, 0);
    const states = [
      ...Array<string>(counts.failed).fill('FAILURE'),
      ...Array.from({ length: counts.pending }, (_, index) => (index * 2 < counts.pending ? 'IN_PROGRESS' : 'QUEUED')),
      ...Array<string>(counts.passed).fill('SUCCESS'),
      ...Array<string>(counts.skipped).fill('SKIPPED'),
    ];
    return {
      ok: true,
      items: states.map((state, index) => {
        const [workflow, job] = DEMO_CHECK_NAMES[index % DEMO_CHECK_NAMES.length]!;
        const done = state !== 'IN_PROGRESS' && state !== 'QUEUED';
        const startedAt = now - (4 * 60_000 + index * 23_000);
        return {
          __typename: 'CheckRun',
          id: `demo-check-${prNumber}-${index}`,
          databaseId: prNumber * 100 + index,
          name: job,
          status: done ? 'COMPLETED' : state,
          conclusion: done ? state : null,
          startedAt: state === 'QUEUED' ? null : new Date(startedAt).toISOString(),
          completedAt: done ? new Date(startedAt + 38_000 + index * 17_000).toISOString() : null,
          detailsUrl: workflow ? `${repo}/actions/runs/${prNumber}${index}` : 'https://example.invalid/review',
          checkSuite: { id: `demo-suite-${index}`, workflowRun: workflow ? { workflow: { name: workflow } } : null },
        };
      }),
    };
  }
  if (kind === 'reviews') {
    const verdict = status.reviewDecision === 'APPROVED' || status.reviewDecision === 'CHANGES_REQUESTED';
    return {
      ok: true,
      items: [
        { id: 'r0', state: 'COMMENTED', submittedAt: new Date(now - 50 * 60_000).toISOString(), author: { login: 'greptile-apps' } },
        ...(verdict
          ? [
              { id: 'r1', state: status.reviewDecision, submittedAt: new Date(now - 20 * 60_000).toISOString(), author: { login: 'mia-chen' } },
              { id: 'r2', state: 'APPROVED', submittedAt: new Date(now - 30 * 60_000).toISOString(), author: { login: 'kenji' } },
            ]
          : []),
      ],
    };
  }
  return { ok: false, errorCode: 'INVALID_KIND' };
}
