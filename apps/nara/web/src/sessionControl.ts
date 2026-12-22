import { asRecord } from './record';

export type ThreadGoalStatus =
  | 'active'
  | 'paused'
  | 'blocked'
  | 'complete'
  | 'budgetLimited'
  | 'usageLimited';

export interface ThreadGoal {
  objective: string;
  status: ThreadGoalStatus;
  turnsUsed: number;
  maxTurns: number | null;
  noProgressLimit: number | null;
  budgetTokens: number | null;
  usageResetAt: number | null;
  lastReason: string | null;
  waitingSince: number | null;
}

export interface ThreadGoalResult {
  supported: boolean;
  goal: ThreadGoal | null;
}

export interface AtResource {
  type: 'file' | 'dir';
  name: string;
  relPath: string;
}

export type SessionReviewResult =
  | { ok: true; runId: string; reviewerSessionId: string | null }
  | { ok: false };

export const AT_RESOURCE_SCAN_CAP = 300;
export const GOAL_NO_PROGRESS_LIMIT = 3;

const GOAL_STATUSES: ReadonlySet<string> = new Set<ThreadGoalStatus>([
  'active',
  'paused',
  'blocked',
  'complete',
  'budgetLimited',
  'usageLimited',
]);

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function parseThreadGoal(raw: unknown): ThreadGoal | null {
  const rec = asRecord(raw);
  const objective = textOrNull(rec?.objective);
  if (!rec || !objective || typeof rec.status !== 'string' || !GOAL_STATUSES.has(rec.status)) {
    return null;
  }
  return {
    objective,
    status: rec.status as ThreadGoalStatus,
    turnsUsed: Math.max(0, Math.round(finiteOrNull(rec.turnsUsed) ?? 0)),
    maxTurns: finiteOrNull(rec.maxTurns),
    noProgressLimit: finiteOrNull(rec.noProgressLimit),
    budgetTokens: finiteOrNull(rec.budgetTokens),
    usageResetAt: finiteOrNull(rec.usageResetAt),
    lastReason: textOrNull(rec.lastReason),
    waitingSince: finiteOrNull(rec.waitingSince),
  };
}

export function parseAtResources(raw: unknown): AtResource[] | null {
  const rec = asRecord(raw);
  if (!rec || rec.success !== true || !Array.isArray(rec.items)) return null;
  return rec.items.flatMap((entry): AtResource[] => {
    const item = asRecord(entry);
    const relPath = textOrNull(item?.relPath);
    if (!item || !relPath || (item.type !== 'file' && item.type !== 'dir')) return [];
    const trimmed = relPath.replace(/[\\/]+$/, '');
    if (!trimmed) return [];
    return [
      {
        type: item.type,
        relPath: trimmed,
        name: textOrNull(item.name) ?? trimmed.split(/[\\/]/).pop() ?? trimmed,
      },
    ];
  });
}

export function parseSessionReviewResult(raw: unknown): SessionReviewResult {
  const rec = asRecord(raw);
  const runId = textOrNull(rec?.runId);
  if (!rec || rec.ok !== true || !runId) return { ok: false };
  return { ok: true, runId, reviewerSessionId: textOrNull(rec.reviewerSessionId) };
}
