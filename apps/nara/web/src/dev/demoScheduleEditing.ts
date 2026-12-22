import { nextFires } from '../cronFires';
import type { ScheduleRunEntry, UnifiedSchedule } from '../types';
import { HOUR } from './demoSeed';

type Row = Record<string, unknown>;

const NOTIFY = { desktop: true, feishu: false };

const templates = [
  {
    id: 'nightly-test-heal',
    name: '夜间自愈测试',
    description: '每晚跑测试，失败项在隔离 worktree 尝试最小修复',
    prompt: '运行项目的测试套件，如果有失败项，在隔离 worktree 尝试给出最小修复。',
    cronExpr: '0 2 * * *',
    useWorktree: true,
  },
  {
    id: 'pr-gatekeeper',
    name: 'PR 守门人',
    description: '工作日预审开放 PR 的新增改动，按严重程度报告风险',
    prompt: '检查仓库当前开放的 PR，对新增改动做一轮预审。',
    cronExpr: '0 10 * * 1-5',
  },
  {
    id: 'domain-radar',
    name: '领域雷达',
    description: '定期搜集你关注领域的最新动态，输出有观点的摘要',
    prompt: '围绕主题「{{topic}}」搜集过去 24 小时的最新动态，输出一份有观点的摘要。',
    cronExpr: '0 9 * * 1-5',
    parameters: [
      {
        key: 'topic',
        label: '关注主题',
        type: 'string',
        required: true,
        placeholder: '如：AI Agent、新能源、前端框架',
      },
    ],
  },
  {
    id: 'competitor-watch',
    name: '竞品动态追踪',
    description: '每周汇总竞品的产品与市场动态，分析对我们的影响',
    prompt: '追踪以下竞品最近一周的动态：{{competitors}}。',
    cronExpr: '0 9 * * 1',
    parameters: [
      {
        key: 'competitors',
        label: '竞品名单',
        type: 'string',
        required: true,
        placeholder: '如：Notion、Linear、Figma',
      },
    ],
  },
  {
    id: 'weekly-work-draft',
    name: '周报草稿助手',
    description: '从工作目录的文档和产出物整理本周工作，生成周报草稿',
    prompt: '根据工作目录中本周的文档、笔记和产出物变化，整理一份周报草稿。',
    cronExpr: '0 16 * * 5',
  },
  {
    id: 'knowledge-freshness',
    name: '知识库保鲜',
    description: '每月体检工作目录文档，找出过期与矛盾内容',
    prompt: '体检工作目录中的文档，找出需要更新的内容。',
    cronExpr: '0 10 1 * *',
  },
].map((template) => ({
  category: 'dev-automation',
  source: 'builtin',
  timezone: 'Asia/Shanghai',
  recurring: true,
  agentKind: 'claude-code',
  useWorktree: false,
  notify: NOTIFY,
  ...template,
}));

const projectConfig = {
  workingDir: '/workspace/cindy',
  configHash: 'demo-config-1',
  removedNames: ['Old release checklist'],
  schedules: [
    {
      id: 'release-notes',
      name: 'Draft release notes',
      prompt: 'Collect the merged pull requests since the last tag and draft the release notes in `docs/releases`.',
      cronExpr: '0 17 * * 4',
      timezone: 'Asia/Shanghai',
      agentKind: 'claude-code',
      preRunHook: {
        command: 'git fetch --tags && node scripts/has-unreleased-changes.mjs --exit-code',
        timeoutMs: 60_000,
      },
      useWorktree: true,
    },
    {
      id: 'flaky-tests',
      name: 'Flaky test report',
      prompt: 'Rank the tests that failed and passed on retry this week, with the likely cause of each.',
      cronExpr: '30 9 * * 1',
      timezone: 'Asia/Shanghai',
      agentKind: 'codex',
      silentWhenIdle: true,
    },
  ],
};

const EXTRAS: Record<string, Row> = {
  'runner-linux::sch-ci-watch': {
    webhookTrigger: { endpointId: 'demo-endpoint', events: ['workflow_run'] },
    preRunHook: { command: 'node scripts/ci-health-check.mjs' },
  },
  'runner-studio::sch-morning-pr': { preRunHook: { command: 'node scripts/pr-watch.mjs' } },
};

export function createDemoScheduleEditing(host: {
  empty: boolean;
  list: () => UnifiedSchedule[];
  save: (schedules: UnifiedSchedule[]) => void;
  runs: Map<string, ScheduleRunEntry[]>;
  runnerName: (deviceId: string) => string;
}) {
  const extras = new Map<string, Row>(Object.entries(EXTRAS));
  let nextId = 1;
  let importPending = !host.empty;

  const serialize = (schedule: UnifiedSchedule): Row => ({
    notify: NOTIFY,
    ...schedule,
    intervalMs: schedule.intervalMs ?? undefined,
    targetSessionId: schedule.targetSessionId ?? undefined,
    expireAt: schedule.expireAt ?? undefined,
    workspaceKind: schedule.workingDir ? 'project' : 'dialogue',
    ...extras.get(schedule.id),
    id: schedule.scheduleId,
  });

  const apply = (schedule: UnifiedSchedule, patch: Row): UnifiedSchedule => {
    const row: Row = { ...serialize(schedule), ...patch };
    const text = (key: string) => (typeof row[key] === 'string' && row[key] ? (row[key] as string) : null);
    const targetSessionId = text('targetSessionId');
    const workingDir = row.workspaceKind === 'dialogue' ? null : text('workingDir');
    const next: UnifiedSchedule = {
      ...schedule,
      name: text('name') ?? schedule.name,
      prompt: text('prompt') ?? schedule.prompt,
      cronExpr: text('cronExpr') ?? schedule.cronExpr,
      timezone: text('timezone') ?? schedule.timezone,
      recurring: row.recurring !== false,
      manual: row.manual === true,
      intervalMs: typeof row.intervalMs === 'number' ? row.intervalMs : null,
      targetSessionId,
      targetThreadId: targetSessionId ? `${schedule.executorId}::${targetSessionId}` : null,
      persistentSession: row.persistentSession === true,
      workingDir,
      projectName: workingDir ? (workingDir.split('/').at(-1) ?? null) : null,
      agentKind: text('modelAgentKind') ?? text('agentKind'),
      model: text('model'),
      silentWhenIdle: row.silentWhenIdle === true,
      updatedAt: Date.now(),
    };
    next.nextFireAt = next.status === 'active' ? (nextFires(next, Date.now(), 1)[0] ?? null) : null;
    const kept = { ...extras.get(schedule.id), ...patch };
    extras.set(
      schedule.id,
      Object.fromEntries(Object.entries(kept).filter(([key, value]) => !(key in next) && value !== null)),
    );
    return next;
  };

  const create = (deviceId: string, input: Row, source: 'user' | 'project' = 'user'): UnifiedSchedule => {
    const now = Date.now();
    const scheduleId = `sch-demo-${nextId++}`;
    const blank: UnifiedSchedule = {
      id: `${deviceId}::${scheduleId}`,
      scheduleId,
      executorId: deviceId,
      executorName: host.runnerName(deviceId),
      executorOnline: true,
      name: '',
      prompt: '',
      status: 'active',
      source,
      projectConfigId: source === 'project' ? String(input.id) : null,
      cronExpr: '0 9 * * *',
      timezone: 'UTC',
      recurring: true,
      manual: false,
      intervalMs: null,
      targetSessionId: null,
      targetThreadId: null,
      persistentSession: false,
      workingDir: null,
      projectName: null,
      agentKind: 'claude-code',
      model: null,
      executionMode: 'agent',
      silentWhenIdle: false,
      hasWebhook: false,
      hasPreRunHook: Boolean(input.preRunHook),
      nextFireAt: null,
      lastFiredAt: null,
      lastFinishedAt: null,
      expireAt: null,
      createdAt: now,
      updatedAt: now,
      running: false,
      unreadCount: 0,
      unreadFailedCount: 0,
      latestRunStatus: null,
      latestRunAt: null,
      latestRunSessionId: null,
      latestRunThreadId: null,
      recentRuns: [],
    };
    const created = apply(blank, input);
    host.save([created, ...host.list()]);
    return created;
  };

  const invoke = async (deviceId: string, channel: string, args: unknown[]): Promise<unknown> => {
    switch (channel) {
      case 'maker:schedule:list-templates':
        return templates;
      case 'maker:schedule:create':
        await new Promise((resolve) => setTimeout(resolve, 350));
        return serialize(create(deviceId, args[0] as Row));
      case 'maker:schedule:update': {
        await new Promise((resolve) => setTimeout(resolve, 350));
        const current = host.list().find((item) => item.id === `${deviceId}::${String(args[0])}`);
        if (!current) throw new Error(`[NOT_FOUND] Schedule not found: ${String(args[0])}`);
        if (args[2] && JSON.stringify(args[2]) !== JSON.stringify(serialize(current))) {
          throw new Error('[INTERNAL] Schedule changed; refresh before executing the approved action');
        }
        const next = apply(current, args[1] as Row);
        host.save(host.list().map((item) => (item.id === next.id ? next : item)));
        return serialize(next);
      }
      case 'maker:schedule:delete-run':
        for (const [key, entries] of host.runs) {
          const kept = entries.filter((run) => run.id !== args[0]);
          if (kept.length === entries.length || !key.startsWith(`${deviceId}::`)) continue;
          host.runs.set(key, kept);
          host.save(
            host.list().map((item) =>
              item.id === key ? { ...item, recentRuns: item.recentRuns.filter((run) => run.id !== args[0]) } : item,
            ),
          );
        }
        return null;
      case 'maker:schedule:mark-all-runs-read': {
        const now = Date.now();
        for (const [key, entries] of host.runs) {
          if (key.startsWith(`${deviceId}::`)) {
            host.runs.set(key, entries.map((run) => (run.readAt ? run : { ...run, readAt: now })));
          }
        }
        host.save(
          host.list().map((item) =>
            item.executorId === deviceId
              ? { ...item, unreadCount: 0, unreadFailedCount: 0, pendingReadCount: 0 }
              : item,
          ),
        );
        return 1;
      }
      case 'maker:schedule:get-runtime-state': {
        const held = host.list().some((item) => item.id === 'runner-studio::sch-morning-pr');
        return {
          inFlight: 0,
          slotsInUse: 0,
          maxConcurrentRuns: 3,
          inFlightRuns: [],
          waitingSchedules: [],
          deferredSchedules:
            deviceId === 'runner-studio' && held && !host.empty
              ? [
                  {
                    scheduleId: 'sch-morning-pr',
                    scheduleName: 'Morning PR & UI audit',
                    targetSessionId: 'sess-stream',
                    count: 2,
                    firstAt: Date.now() - 0.2 * HOUR,
                    lastReason: 'session busy',
                  },
                ]
              : [],
        };
      }
      case 'maker:project-automation:pending-imports':
        return importPending && deviceId === 'runner-studio' ? [projectConfig] : [];
      case 'maker:project-automation:reconcile': {
        await new Promise((resolve) => setTimeout(resolve, 350));
        const approval = args[0] as { workingDir: string; approvedHash?: string };
        const base = { workingDir: approval.workingDir, inserted: 0, updated: 0, deleted: 0, skipped: 0 };
        if (!importPending) return base;
        if (approval.approvedHash !== projectConfig.configHash) return { ...base, pendingImport: projectConfig };
        importPending = false;
        for (const config of projectConfig.schedules) {
          create(deviceId, { ...config, workingDir: projectConfig.workingDir }, 'project');
        }
        return { ...base, inserted: projectConfig.schedules.length };
      }
      default:
        return undefined;
    }
  };

  return { serialize, invoke };
}

export const DEMO_SCHEDULE_CHANNELS: ReadonlySet<string> = new Set([
  'maker:schedule:list-templates',
  'maker:schedule:create',
  'maker:schedule:update',
  'maker:schedule:delete-run',
  'maker:schedule:mark-all-runs-read',
  'maker:schedule:get-runtime-state',
  'maker:project-automation:pending-imports',
  'maker:project-automation:reconcile',
]);
