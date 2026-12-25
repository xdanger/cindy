import { classifySyncErrorCode } from './diagnosticsClassifiers';
import { extractErrorCode } from './net/channelErrors';

const WARN_THROTTLE_MS = 60_000;
const lastWarnedAt = new Map<string, number>();

export class WorkDetailsReadError extends Error {
  constructor(readonly reason: 'SUPERSEDED' | 'CURSOR_STUCK') {
    super(reason);
    this.name = 'WorkDetailsReadError';
  }
}

export function warnWorkDetailsRefreshFailure(error: unknown, now = Date.now()): void {
  if (error instanceof WorkDetailsReadError && error.reason === 'SUPERSEDED') return;
  const stage = error instanceof WorkDetailsReadError ? 'paging' : 'read';
  const code = error instanceof WorkDetailsReadError ? error.reason : classifySyncErrorCode(error instanceof Error ? error.message : undefined, extractErrorCode(error));
  const key = `${stage}:${code}`;
  const last = lastWarnedAt.get(key);
  if (last !== undefined && now - last < WARN_THROTTLE_MS) return;
  lastWarnedAt.set(key, now);
  console.warn('[nara-work-details] refresh failed', { op: 'work_details_refresh', stage, code });
}

export function resetWorkDetailsWarningsForTest(): void {
  lastWarnedAt.clear();
}
