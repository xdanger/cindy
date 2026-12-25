import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import { sortThreadsByRecency } from '../../threadFilters';
import type { ThreadCreatedBySession, ThreadWaitingOn, UnifiedThread } from '../../types';
import {
  buildHostProjectKey,
  extractProjectBasename,
  projectComparisonKey,
} from '../projectNaming';
import type { ParsedProjectAliases, ThreadControllerPort } from './types';

export const RUNNER_BACKOFF_BASE_MS = 15_000;
export const RUNNER_BACKOFF_MAX_MS = 120_000;
export const PRESENCE_RECOVERY_PROBE_COOLDOWN_MS = 30_000;
export const META_CACHE_TTL_MS = 120_000;
export const MAX_LIVE_PATCH_ENTRIES = 256;
export const LIVE_PATCH_TTL_MS = 60_000;
export const BUDDY_SESSION_BATCH_SIZE = 32;

const SUSPEND_INTERRUPTIBLE_CODES = new Set([
  'INVOKE_TIMEOUT',
  'TIMEOUT',
  'REQUEST_TIMEOUT',
  'AGENT_NET_REQUEST_TIMEOUT',
  'ABORTED',
  'LINK_NOT_OPEN',
  'PEER_RESET',
  'NOT_CONNECTED',
  'DEVICE_OFFLINE',
]);

export const TEAMMATE_TASK_ROLES: ReadonlySet<string> = new Set([
  'routine',
  'channel',
  'group',
  'collab',
]);

export function isTeammateTaskRole(role: string | null | undefined): boolean {
  return Boolean(role && TEAMMATE_TASK_ROLES.has(role));
}

export function parseCreatedBySession(value: unknown): ThreadCreatedBySession | null {
  if (!isRecord(value)) return null;
  if ('kind' in value && value.kind !== undefined && value.kind !== 'session') return null;
  const sessionId = asTrimmedStringOrNull(value.sessionId);
  if (!sessionId) return null;
  const deviceId = asTrimmedStringOrNull(value.deviceId);
  const botId = asTrimmedStringOrNull(value.botId);
  const groupId = asTrimmedStringOrNull(value.groupId);
  const groupName = asTrimmedStringOrNull(value.groupName);
  return {
    sessionId,
    ...(deviceId ? { deviceId } : {}),
    ...(botId ? { botId } : {}),
    ...(groupId ? { groupId } : {}),
    ...(groupName ? { groupName } : {}),
  };
}

export function originGroupName(thread: Pick<UnifiedThread, 'createdBySession'>): string | null {
  const origin = thread.createdBySession;
  return origin?.botId ? (origin.groupName ?? null) : null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object');
}

export function asTrimmedStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function asNonBlankStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

export function asIsoTimestampOrNull(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return null;
}

export function asFastMode(value: unknown): boolean | 'ultrafast' {
  return value === true || value === 'ultrafast' ? value : false;
}

export function extractSessionId(row: Record<string, unknown>): string | null {
  return (
    (typeof row.id === 'string' && row.id) ||
    (typeof row.sessionId === 'string' && row.sessionId) ||
    null
  );
}

export function extractActiveSessionId(row: Record<string, unknown>): string | null {
  return (
    (typeof row.sessionId === 'string' && row.sessionId) ||
    (typeof row.id === 'string' && row.id) ||
    null
  );
}

export function asTimestamp(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function extractSessionActivityTimestamp(row: Record<string, unknown>, fallback = 0): number {
  const undeliveredAt =
    row.lastActivityAt === null && row.status !== 'archived' ? (row.userSendAt ?? row.createdAt) : null;
  return asTimestamp(
    row.lastActivityAt ?? undeliveredAt ?? row.updatedAt ?? row.lastMessageAt ?? row.createdAt,
    fallback,
  );
}

export function extractPreview(row: Record<string, unknown>): string | null {
  const candidates = [
    row.lastAssistantMessagePreview,
    row.lastMessagePreview,
    row.preview,
    row.summary,
    row.subtitle,
    row.lastMessageText,
  ];
  for (const item of candidates) {
    if (typeof item === 'string') {
      const cleaned = item.replace(/\s+/g, ' ').trim();
      if (cleaned) return cleaned.slice(0, 140);
    }
  }
  return null;
}

export function isLegacyScheduleTitle(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith('[Schedule] ');
}

export function stripLegacySchedulePrefix(title: string): string {
  if (title.startsWith('[Schedule] ')) {
    const stripped = title.slice('[Schedule] '.length).trim();
    return stripped || title;
  }
  return title;
}

export function isAutomationRow(row: Record<string, unknown>): boolean {
  const source = typeof row.source === 'string' ? row.source.toLowerCase().trim() : '';
  const companion = isRecord(row.companion) ? row.companion : null;
  return (
    source === 'scheduler' ||
    source === 'schedule' ||
    source === 'routine' ||
    Boolean(companion?.routineId) ||
    isLegacyScheduleTitle(row.title)
  );
}

export function readPositiveTimeMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function resolveNextRunningActivityAt(
  thread: Pick<UnifiedThread, 'executorOnline' | 'status' | 'running' | 'runningActivityAt'>,
  nextRunning: boolean,
  incomingLastActivityAtMs: number | undefined,
  fallbackNowMs?: number,
): number | undefined {
  if (!thread.executorOnline || thread.status === 'archived' || !nextRunning) return undefined;
  const incoming = readPositiveTimeMs(incomingLastActivityAtMs) ?? readPositiveTimeMs(fallbackNowMs);
  const existing = thread.running ? readPositiveTimeMs(thread.runningActivityAt) : undefined;
  if (incoming !== undefined && existing !== undefined) return Math.max(existing, incoming);
  return incoming ?? existing;
}

export function isExemptErrorAttentionThread(
  thread: Pick<UnifiedThread, 'isBuddyThread' | 'companionId' | 'source'>,
): boolean {
  return (
    Boolean(thread.isBuddyThread) ||
    Boolean(thread.companionId) ||
    (typeof thread.source === 'string' && thread.source.trim().toLowerCase() === 'bot')
  );
}

export function resolveWaitingOn(
  row: Record<string, unknown>,
  needsYou: boolean,
  nowMs: number = Date.now(),
): ThreadWaitingOn {
  if (needsYou) return 'user';
  const snoozedUntilMs = taskSnoozeUntil({
    snoozedUntil: typeof row.snoozedUntil === 'string' ? row.snoozedUntil : null,
    snoozedAt: typeof row.snoozedAt === 'string' ? row.snoozedAt : null,
    userSendAt: typeof row.userSendAt === 'string' ? row.userSendAt : null,
  });
  if (isAutomationRow(row) || snoozedUntilMs > nowMs) {
    return 'schedule';
  }
  return 'none';
}

export function resolveThreadWaitingOn(
  thread: Pick<
    UnifiedThread,
    'isAutomationThread' | 'hasActiveBoundSchedule' | 'source' | 'snoozedUntil' | 'snoozedAt' | 'userSendAt'
  >,
  needsYou: boolean,
  nowMs: number = Date.now(),
): ThreadWaitingOn {
  return resolveWaitingOn(
    {
      source: thread.isAutomationThread || thread.hasActiveBoundSchedule ? 'schedule' : thread.source,
      snoozedUntil: thread.snoozedUntil ?? null,
      snoozedAt: thread.snoozedAt ?? null,
      userSendAt: thread.userSendAt ?? null,
    },
    needsYou,
    nowMs,
  );
}

export function unwrapArray(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.filter((x): x is Record<string, unknown> => isRecord(x));
  }
  if (isRecord(value)) {
    const inner = value.sessions ?? value.items ?? value.data;
    if (Array.isArray(inner)) {
      return inner.filter((x): x is Record<string, unknown> => isRecord(x));
    }
  }
  return [];
}

export function sortUnifiedThreads(threads: UnifiedThread[]): UnifiedThread[] {
  return sortThreadsByRecency(threads);
}

export function isLocalControllerNotReadyError(error: unknown): boolean {
  if (isRecord(error) && error.code === 'CONTROLLER_NOT_STARTED') {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /not connected to relay|远控客户端尚未启动|controller not started|remote client is not ready|relay not connected/i.test(
    msg,
  );
}

export function isSuspendInterruptibleSyncError(
  errorCode: string | undefined,
  message: string,
): boolean {
  const text = message.trim().toLowerCase();
  const isPreWriteTimerExpiration =
    text.includes('expired before socket write') ||
    text.includes('expired before dispatch') ||
    text.includes('expired before session dispatch') ||
    text.includes('timed out before socket write');
  if (
    text.includes('access_revoked') ||
    text.includes('unauthorized') ||
    text.includes('forbidden') ||
    /\b(?:401|403)\b/.test(text) ||
    text.includes('remote_disabled') ||
    text.includes('remote control is disabled') ||
    text.includes('channel_not_allowed') ||
    (text.includes('backpressure') && !isPreWriteTimerExpiration) ||
    text.includes('agent_net_session_backlog') ||
    text.includes('agent_net_session_frame_too_large') ||
    text.includes('agent_net_session_frame_invalid') ||
    text.includes('payload_too_large') ||
    text.includes('version_mismatch')
  ) {
    return false;
  }
  const normalizedCode = (errorCode ?? '').trim().toUpperCase();
  if (normalizedCode) {
    if (normalizedCode === 'BACKPRESSURE') {
      return isPreWriteTimerExpiration;
    }
    return SUSPEND_INTERRUPTIBLE_CODES.has(normalizedCode);
  }
  if (isPreWriteTimerExpiration) {
    return true;
  }
  return (
    text.includes('timeout') ||
    text.includes('timed out') ||
    text.includes('no invoke-result within') ||
    text.includes('no link-accept within') ||
    text.includes('control link') ||
    text.includes('peer_reset') ||
    text.includes('peer reset') ||
    text.includes('not connected') ||
    text.includes('disconnect') ||
    text.includes('abort')
  );
}

export function computeBackoffDelayMs(failures: number): number {
  return Math.min(RUNNER_BACKOFF_BASE_MS * 2 ** (failures - 1), RUNNER_BACKOFF_MAX_MS);
}

export function readSuspendWakeEpoch(controller: ThreadControllerPort): number {
  return controller.checkSuspendWake?.() ?? controller.getSuspendWakeEpoch?.() ?? 0;
}

export function applyResolvedProjectDisplay(
  thread: UnifiedThread,
  aliases: ParsedProjectAliases | undefined,
): void {
  const compKey =
    thread.projectDir && aliases
      ? projectComparisonKey(
          buildHostProjectKey(thread.projectDir, thread.remoteHostId ?? null),
          aliases.platform,
        )
      : null;
  thread.projectName =
    (compKey && aliases ? aliases.aliases.get(compKey) : null) ??
    extractProjectBasename(thread.projectDir);
  thread.projectIcon = (compKey && aliases?.icons.get(compKey)) || null;
}

export function computeThreadCounts(threads: readonly UnifiedThread[]): {
  total: number;
  running: number;
  needsYou: number;
} {
  return {
    total: threads.length,
    running: threads.filter((t) => t.running).length,
    needsYou: threads.filter((t) => t.needsYou).length,
  };
}
