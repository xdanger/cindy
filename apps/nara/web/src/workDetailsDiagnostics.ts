import { controlledErrorCode, warnThrottled } from './throttledWarning';

export class WorkDetailsReadError extends Error {
  constructor(readonly reason: 'SUPERSEDED' | 'CURSOR_STUCK') {
    super(reason);
    this.name = 'WorkDetailsReadError';
  }
}

export function warnWorkDetailsRefreshFailure(error: unknown): void {
  if (error instanceof WorkDetailsReadError && error.reason === 'SUPERSEDED') return;
  const paging = error instanceof WorkDetailsReadError;
  warnThrottled('[nara-work-details] refresh failed', {
    op: 'work_details_refresh',
    stage: paging ? 'paging' : 'read',
    code: paging ? error.reason : controlledErrorCode(error),
  });
}
