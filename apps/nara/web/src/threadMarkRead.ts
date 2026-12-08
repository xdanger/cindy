import type { RunnerDevice, UnifiedThread } from './types';

const INTERACTION_PHASES = new Set(['needs-interaction', 'waiting_approval', 'waiting_input', 'needs_input']);

export function isClearableUnreadActivity(phase: string, attention: boolean, interactionPending: boolean): boolean {
  return attention && !interactionPending && !INTERACTION_PHASES.has(phase) && phase !== 'running';
}

export function nextUnreadAttention(
  prev: boolean | undefined,
  phase: string,
  attention: boolean | undefined,
): boolean | undefined {
  if (attention === false || phase === 'running' || INTERACTION_PHASES.has(phase)) return false;
  if (attention === true && (phase === 'completed' || phase === 'error')) return true;
  return prev;
}

export function markReadSupportKey(
  thread: Pick<UnifiedThread, 'executorId'>,
  runners: readonly Pick<RunnerDevice, 'deviceId' | 'appVersion'>[],
): string {
  const appVersion = runners.find((runner) => runner.deviceId === thread.executorId)?.appVersion ?? '';
  return `${thread.executorId}\0${appVersion}`;
}

export function canMarkThreadRead(
  thread: Pick<UnifiedThread, 'executorId' | 'unreadAttention'>,
  runners: readonly Pick<RunnerDevice, 'deviceId' | 'appVersion'>[],
  unsupportedKeys: ReadonlySet<string>,
): boolean {
  return thread.unreadAttention === true && !unsupportedKeys.has(markReadSupportKey(thread, runners));
}

export class LiveInteractionIds {
  private readonly byThread = new Map<string, Set<string | null>>();

  add(threadId: string, requestId: string | null): void {
    const ids = this.byThread.get(threadId) ?? new Set<string | null>();
    ids.add(requestId);
    this.byThread.set(threadId, ids);
  }

  dismiss(requestId: string): void {
    for (const [threadId, ids] of this.byThread) {
      if (ids.delete(requestId) && ids.size === 0) this.byThread.delete(threadId);
    }
  }

  clear(threadId: string): void {
    this.byThread.delete(threadId);
  }

  has(threadId: string): boolean {
    return this.byThread.has(threadId);
  }
}
