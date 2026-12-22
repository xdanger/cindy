import {
  SUBAGENT_PROVIDERS,
  SUBAGENT_RUNS_CHANGED_CHANNEL,
  type SubagentActivityEntry,
  type SubagentChildRun,
  type SubagentProvider,
  type SubagentRun,
  type SubagentRunDetail,
  type SubagentRunUsage,
  type SubagentTranscriptEntry,
} from '@cindy/maker-shared/subagent-workspace';
import type { ThreadFeatureTab } from '../threadTabs';

export type {
  SubagentActivityEntry,
  SubagentChildRun,
  SubagentProvider,
  SubagentRun,
  SubagentRunDetail,
  SubagentTranscriptEntry,
};

export type SubagentRunTone = 'running' | 'completed' | 'failed' | 'stopped' | 'queued';

const TAB_PREFIX = 'subagent:';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
}

function usage(value: unknown): SubagentRunUsage | undefined {
  const rec = asRecord(value);
  if (!rec) return undefined;
  const out: SubagentRunUsage = {};
  for (const key of ['totalTokens', 'toolUses', 'durationMs', 'costUsd'] as const) {
    const amount = finite(rec[key]);
    if (amount !== undefined && amount >= 0) out[key] = amount;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function isSubagentProvider(value: unknown): value is SubagentProvider {
  return (SUBAGENT_PROVIDERS as readonly unknown[]).includes(value);
}

export function parseSubagentRun(raw: unknown): SubagentRun | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.id !== 'string' || !rec.id || !isSubagentProvider(rec.provider)) return null;
  const { status } = rec;
  if (status !== 'running' && status !== 'completed' && status !== 'failed' && status !== 'stopped') {
    return null;
  }
  const caps = asRecord(rec.capabilities) ?? {};
  const startedAt = finite(rec.startedAt) ?? 0;
  const runUsage = usage(rec.usage);
  const endedAt = finite(rec.endedAt);
  return {
    id: rec.id,
    parentSessionId: text(rec.parentSessionId) ?? '',
    provider: rec.provider,
    logicalAgentId: text(rec.logicalAgentId) ?? rec.id,
    ...(text(rec.parentToolUseId) ? { parentToolUseId: rec.parentToolUseId as string } : {}),
    identityAliases: strings(rec.identityAliases),
    providerRunIds: strings(rec.providerRunIds),
    status,
    ...(text(rec.title) ? { title: rec.title as string } : {}),
    ...(text(rec.description) ? { description: rec.description as string } : {}),
    ...(text(rec.summary) ? { summary: rec.summary as string } : {}),
    ...(text(rec.model) ? { model: rec.model as string } : {}),
    ...(runUsage ? { usage: runUsage } : {}),
    capabilities: {
      viewActivity: caps.viewActivity === true,
      viewReturnedResult: caps.viewReturnedResult === true,
      viewFullTranscript: caps.viewFullTranscript === true,
      resume: false,
      steer: false,
      stop: false,
      parentContext: 'unknown',
    },
    startedAt,
    updatedAt: finite(rec.updatedAt) ?? startedAt,
    ...(endedAt !== undefined ? { endedAt } : {}),
  };
}

const CHILD_STATUSES: ReadonlySet<unknown> = new Set([
  'running',
  'completed',
  'failed',
  'stopped',
  'queued',
  'unknown',
]);

function parseChild(raw: unknown): SubagentChildRun | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.id !== 'string' || !rec.id) return null;
  const childUsage = usage(rec.usage);
  return {
    id: rec.id,
    role: text(rec.role) ?? '',
    status: (CHILD_STATUSES.has(rec.status) ? rec.status : 'unknown') as SubagentChildRun['status'],
    ...(text(rec.title) ? { title: rec.title as string } : {}),
    ...(text(rec.task) ? { task: rec.task as string } : {}),
    ...(text(rec.model) ? { model: rec.model as string } : {}),
    ...(childUsage ? { usage: childUsage } : {}),
    ...(text(rec.output) ? { output: rec.output as string } : {}),
    ...(text(rec.error) ? { error: rec.error as string } : {}),
  };
}

function parseActivity(raw: unknown): SubagentActivityEntry | null {
  const rec = asRecord(raw);
  const sequence = finite(rec?.sequence);
  if (!rec || sequence === undefined || typeof rec.kind !== 'string') return null;
  return {
    sequence,
    kind: rec.kind as SubagentActivityEntry['kind'],
    status: rec.status as SubagentActivityEntry['status'],
    ...(text(rec.summary) ? { summary: rec.summary as string } : {}),
    ...(text(rec.lastToolName) ? { lastToolName: rec.lastToolName as string } : {}),
    occurredAt: finite(rec.occurredAt) ?? 0,
  };
}

export function parseSubagentRunDetail(raw: unknown): {
  supported: boolean;
  run: SubagentRunDetail | null;
} {
  const rec = asRecord(raw);
  if (!rec) return { supported: false, run: null };
  const base = parseSubagentRun(rec.run);
  if (!base) return { supported: rec.supported !== false, run: null };
  const run = asRecord(rec.run)!;
  const children = (Array.isArray(run.children) ? run.children : []).flatMap((entry) => {
    const child = parseChild(entry);
    return child ? [child] : [];
  });
  return {
    supported: true,
    run: {
      ...base,
      activity: (Array.isArray(run.activity) ? run.activity : [])
        .flatMap((entry) => {
          const activity = parseActivity(entry);
          return activity ? [activity] : [];
        })
        .sort((a, b) => a.sequence - b.sequence),
      ...(children.length > 0 ? { children } : {}),
      ...(text(run.returnedResult) ? { returnedResult: run.returnedResult as string } : {}),
      ...(run.returnedResultTruncated === true ? { returnedResultTruncated: true } : {}),
      ...(text(run.transcriptRevision)
        ? { transcriptRevision: run.transcriptRevision as string }
        : {}),
    },
  };
}

export interface SubagentRunsPage {
  supported: boolean;
  runs: SubagentRun[];
  nextCursor: string | null;
  changePush: boolean;
}

export function parseSubagentRunsPage(raw: unknown): SubagentRunsPage {
  const rec = asRecord(raw);
  if (!rec) return { supported: false, runs: [], nextCursor: null, changePush: false };
  return {
    supported: rec.supported !== false,
    runs: (Array.isArray(rec.runs) ? rec.runs : []).flatMap((entry) => {
      const run = parseSubagentRun(entry);
      return run ? [run] : [];
    }),
    nextCursor: text(rec.nextCursor) ?? null,
    changePush: rec.changePush === true,
  };
}

const ROLES: ReadonlySet<unknown> = new Set(['parent', 'subagent', 'peer', 'tool', 'system']);

export interface SubagentTranscriptPage {
  supported: boolean;
  entries: SubagentTranscriptEntry[];
  nextCursor: string | null;
  tailCursor: string | null;
}

export function parseSubagentTranscriptPage(raw: unknown): SubagentTranscriptPage {
  const rec = asRecord(raw);
  if (!rec) return { supported: false, entries: [], nextCursor: null, tailCursor: null };
  return {
    supported: rec.supported !== false,
    entries: (Array.isArray(rec.entries) ? rec.entries : []).filter(
      (entry): entry is SubagentTranscriptEntry => {
        const item = asRecord(entry);
        return Boolean(
          item &&
            typeof item.id === 'string' &&
            ROLES.has(item.role) &&
            typeof item.content === 'string',
        );
      },
    ),
    nextCursor: text(rec.nextCursor) ?? null,
    tailCursor: text(rec.tailCursor) ?? null,
  };
}

export function mergeSubagentRuns(
  existing: readonly SubagentRun[],
  incoming: readonly SubagentRun[],
): SubagentRun[] {
  const byId = new Map(existing.map((run) => [run.id, run]));
  for (const run of incoming) {
    const known = byId.get(run.id);
    if (!known || run.updatedAt >= known.updatedAt) byId.set(run.id, run);
  }
  return orderSubagentRuns([...byId.values()]);
}

export function orderSubagentRuns(runs: readonly SubagentRun[]): SubagentRun[] {
  return [...runs].sort((a, b) => {
    const running = Number(b.status === 'running') - Number(a.status === 'running');
    return running || b.startedAt - a.startedAt || a.id.localeCompare(b.id);
  });
}

export function mergeTranscriptEntries(
  existing: readonly SubagentTranscriptEntry[],
  incoming: readonly SubagentTranscriptEntry[],
): SubagentTranscriptEntry[] {
  if (incoming.length === 0) return existing as SubagentTranscriptEntry[];
  const byId = new Map(existing.map((entry) => [entry.id, entry]));
  for (const entry of incoming) byId.set(entry.id, entry);
  return [...byId.values()].sort((a, b) => a.sequence - b.sequence);
}

export function subagentRunMatchesAlias(run: SubagentRun, alias: string): boolean {
  return (
    run.id === alias ||
    run.logicalAgentId === alias ||
    run.parentToolUseId === alias ||
    run.identityAliases.includes(alias) ||
    run.providerRunIds.includes(alias)
  );
}

export function subagentDurationMs(run: SubagentRun, now: number): number {
  if (run.status === 'running') return Math.max(0, now - run.startedAt);
  if (run.usage?.durationMs !== undefined) return run.usage.durationMs;
  return Math.max(0, (run.endedAt ?? run.updatedAt) - run.startedAt);
}

const STEP_TARGET_KEYS = ['file_path', 'path', 'pattern', 'query', 'url', 'description', 'prompt'] as const;

export function subagentStepTarget(inputJson: string | undefined): string {
  if (!inputJson) return '';
  let input: Record<string, unknown> | null;
  try {
    input = asRecord(JSON.parse(inputJson));
  } catch {
    return '';
  }
  for (const key of STEP_TARGET_KEYS) {
    const value = text(input?.[key]);
    if (value) return key.endsWith('path') ? value.split('/').slice(-2).join('/') : value;
  }
  return '';
}

export function subagentTabId(run: Pick<SubagentRun, 'provider' | 'id'>): string {
  return `${TAB_PREFIX}${run.provider}:${run.id}`;
}

export function subagentTab(
  run: Pick<SubagentRun, 'provider' | 'id' | 'title' | 'description'>,
): ThreadFeatureTab {
  const title = run.title ?? run.description;
  return { id: subagentTabId(run), kind: 'subagent', ...(title ? { title } : {}) };
}

export function parseSubagentTabId(
  tabId: string,
): { provider: SubagentProvider; runId: string } | null {
  if (!tabId.startsWith(TAB_PREFIX)) return null;
  const rest = tabId.slice(TAB_PREFIX.length);
  const separator = rest.indexOf(':');
  const provider = rest.slice(0, separator);
  const runId = rest.slice(separator + 1).trim();
  return separator > 0 && runId && isSubagentProvider(provider) ? { provider, runId } : null;
}

export function readSubagentRunsChanged(
  data: unknown,
): { deviceId: string; sessionId: string; runId: string | null } | null {
  const rec = asRecord(data);
  if (!rec || rec.channel !== SUBAGENT_RUNS_CHANGED_CHANNEL || typeof rec.deviceId !== 'string') {
    return null;
  }
  const payload = asRecord(rec.payload);
  if (!payload || typeof payload.sessionId !== 'string') return null;
  return {
    deviceId: rec.deviceId,
    sessionId: payload.sessionId,
    runId: typeof payload.runId === 'string' ? payload.runId : null,
  };
}

export interface WorkflowPhase {
  index: number;
  title: string;
  detail?: string;
}

export interface WorkflowAgent {
  label: string;
  tone: SubagentRunTone;
  phaseIndex: number | null;
  activity?: string;
  durationMs?: number;
  error?: string;
}

export interface WorkflowProgress {
  runId: string;
  name: string | null;
  tone: SubagentRunTone;
  phases: Array<WorkflowPhase & { agents: WorkflowAgent[] }>;
  loose: WorkflowAgent[];
  total: number;
  settled: number;
}

function workflowTone(value: unknown): SubagentRunTone {
  const state = typeof value === 'string' ? value.toLowerCase() : '';
  if (/^(done|completed?|success|succeeded|cached)$/.test(state)) return 'completed';
  if (/^(error|errored|failed|failure)$/.test(state)) return 'failed';
  if (/^(stopped|killed|cancell?ed|aborted|skipped)$/.test(state)) return 'stopped';
  if (/^(queued|pending|waiting)$/.test(state)) return 'queued';
  return 'running';
}

export function parseWorkflowProgress(raw: unknown): WorkflowProgress | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.runId !== 'string') return null;
  const phases = (Array.isArray(rec.phases) ? rec.phases : []).flatMap((entry, position) => {
    const phase = asRecord(entry);
    const title = text(phase?.title);
    if (!phase || !title) return [];
    return [
      {
        index: finite(phase.index) ?? position,
        title,
        ...(text(phase.detail) ? { detail: phase.detail as string } : {}),
        agents: [] as WorkflowAgent[],
      },
    ];
  });
  const byIndex = new Map(phases.map((phase) => [phase.index, phase]));
  const byTitle = new Map(phases.map((phase) => [phase.title, phase]));
  const loose: WorkflowAgent[] = [];
  let total = 0;
  let settled = 0;
  for (const entry of Array.isArray(rec.agents) ? rec.agents : []) {
    const item = asRecord(entry);
    const label = text(item?.label);
    if (!item || !label) continue;
    const phaseIndex = finite(item.phaseIndex) ?? null;
    const agent: WorkflowAgent = {
      label,
      tone: workflowTone(item.state),
      phaseIndex,
      ...(text(item.lastToolSummary) ?? text(item.lastToolName)
        ? { activity: (text(item.lastToolSummary) ?? text(item.lastToolName))! }
        : {}),
      ...(finite(item.durationMs) !== undefined ? { durationMs: finite(item.durationMs)! } : {}),
      ...(text(item.error) ? { error: item.error as string } : {}),
    };
    total += 1;
    if (agent.tone !== 'running' && agent.tone !== 'queued') settled += 1;
    const phase =
      (phaseIndex !== null ? byIndex.get(phaseIndex) : undefined) ??
      (typeof item.phaseTitle === 'string' ? byTitle.get(item.phaseTitle) : undefined);
    if (phase) phase.agents.push(agent);
    else loose.push(agent);
  }
  return {
    runId: rec.runId,
    name: text(rec.workflowName) ?? null,
    tone: workflowTone(rec.status),
    phases,
    loose,
    total,
    settled,
  };
}
