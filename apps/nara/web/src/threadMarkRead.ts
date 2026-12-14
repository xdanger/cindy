import { isThreadOnDevice } from './threadKey';
import { isSharedTaskPeer } from '@cindy/device-link';
import { isDefaultDraftSessionTitle } from '@cindy/maker-shared/session-title';
import type { ClassifiedActivityPhase } from './pwa';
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

export function nextActivityCompletionToken(
  prev: string | null | undefined,
  phase: string,
  attention: boolean | undefined,
  incomingToken: string | undefined,
): string | null | undefined {
  if (attention === false || phase === 'running' || INTERACTION_PHASES.has(phase) || phase === 'error') {
    return null;
  }
  if (incomingToken) return incomingToken;
  return prev;
}

export function markReadSupportKey(
  thread: Pick<UnifiedThread, 'executorId'>,
  runners: readonly Pick<RunnerDevice, 'deviceId' | 'appVersion'>[],
): string {
  const appVersion = runners.find((runner) => runner.deviceId === thread.executorId)?.appVersion ?? '';
  return `${thread.executorId}\0${appVersion}`;
}

export function pruneUnsupportedKeysForDevice(
  keys: ReadonlySet<string>,
  deviceId: string,
): ReadonlySet<string> {
  const prefix = `${deviceId}\0`;
  let changed = false;
  for (const key of keys) {
    if (key.startsWith(prefix)) {
      changed = true;
      break;
    }
  }
  if (!changed) return keys;
  const next = new Set<string>();
  for (const key of keys) {
    if (!key.startsWith(prefix)) next.add(key);
  }
  return next;
}

export function isEmptyDraftThread(
  thread: Pick<UnifiedThread, 'title' | 'preview' | 'userSendAt' | 'messageCount'>,
): boolean {
  const trimmedTitle = (thread.title ?? '').trim();
  const hasCustomTitle = Boolean(trimmedTitle) && !isDefaultDraftSessionTitle(trimmedTitle);
  if (hasCustomTitle) return false;
  const hasPreview = Boolean((thread.preview ?? '').trim());
  if (typeof thread.messageCount === 'number') {
    return thread.messageCount <= 0 && !hasPreview && !thread.userSendAt;
  }
  return !hasPreview && !thread.userSendAt;
}

export function canMarkThreadRead(
  thread: Pick<UnifiedThread, 'executorId' | 'unreadAttention'>,
  runners: readonly Pick<RunnerDevice, 'deviceId' | 'appVersion'>[],
  unsupportedKeys: ReadonlySet<string>,
): boolean {
  return thread.unreadAttention === true && !unsupportedKeys.has(markReadSupportKey(thread, runners));
}

export type MarkUnreadThreadInput = Pick<
  UnifiedThread,
  | 'executorId'
  | 'executorOnline'
  | 'status'
  | 'title'
  | 'preview'
  | 'userSendAt'
  | 'messageCount'
  | 'source'
  | 'pluginSession'
  | 'running'
  | 'needsYou'
  | 'unreadAttention'
  | 'waitingOn'
  | 'pendingInteractionCount'
  | 'orcaLeadOwn'
  | 'orcaWorkerState'
  | 'orcaWorkers'
>;

export function isThreadEligibleForMarkUnread(
  thread: MarkUnreadThreadInput,
  opts?: { isBusyOrError?: boolean },
): boolean {
  if (thread.status !== 'active') return false;
  if (!thread.executorOnline) return false;
  if (isSharedTaskPeer(thread.executorId)) return false;
  if (thread.source === 'plugin-page' || Boolean(thread.pluginSession)) return false;
  if (isEmptyDraftThread(thread)) return false;
  if (thread.unreadAttention === true) return false;
  if (thread.running || thread.orcaLeadOwn?.running) return false;
  if (thread.needsYou || thread.pendingInteractionCount > 0 || thread.waitingOn === 'user') return false;
  if (thread.orcaWorkerState === 'error') return false;
  if (
    thread.orcaWorkers?.some(
      (worker) =>
        worker.running ||
        worker.needsYou ||
        worker.unreadAttention === true ||
        worker.pendingInteractionCount > 0 ||
        worker.orcaWorkerState === 'error',
    )
  ) {
    return false;
  }
  if (opts?.isBusyOrError) return false;
  return true;
}

export function canMarkThreadUnread(
  thread: MarkUnreadThreadInput,
  runners: readonly Pick<RunnerDevice, 'deviceId' | 'appVersion'>[],
  unsupportedKeys: ReadonlySet<string>,
  opts?: { isBusyOrError?: boolean },
): boolean {
  return (
    isThreadEligibleForMarkUnread(thread, opts) &&
    !unsupportedKeys.has(markReadSupportKey(thread, runners))
  );
}

export type ThreadActivityJournalEntry =
  | {
      seq: number;
      kind: 'session-activity';
      classified: ClassifiedActivityPhase;
      attention: boolean | undefined;
      completionToken: string | undefined;
    }
  | { seq: number; kind: 'interaction-request' }
  | { seq: number; kind: 'error-expired' };

export function hasInterveningAttentionActivity(
  entriesSinceStart: readonly ThreadActivityJournalEntry[],
): boolean {
  for (const entry of entriesSinceStart) {
    if (entry.kind === 'interaction-request') return true;
    if (entry.kind === 'session-activity') {
      if (
        entry.classified === 'running' ||
        entry.classified === 'interaction' ||
        entry.classified === 'error' ||
        entry.attention === true
      ) {
        return true;
      }
    }
  }
  return false;
}

export function canApplyLocalMarkReadClear(
  entriesSinceStart: readonly ThreadActivityJournalEntry[],
  currentThread: Pick<
    UnifiedThread,
    'running' | 'unreadAttention' | 'needsYou' | 'activityCompletionToken'
  > | null,
  expectedCompletionToken: string | null,
  startUiToken: string | null = expectedCompletionToken,
): boolean {
  if (hasInterveningAttentionActivity(entriesSinceStart)) return false;
  if (!currentThread) return true;
  if (currentThread.running) return false;
  const currentToken = currentThread.activityCompletionToken ?? null;
  if (currentToken === expectedCompletionToken || currentToken === startUiToken) {
    return true;
  }
  return !currentThread.unreadAttention && !currentThread.needsYou;
}

export function hasBlockingPendingInteraction(
  thread: Pick<UnifiedThread, 'pendingInteractionCount' | 'unreadAttention'>,
): boolean {
  return thread.pendingInteractionCount > 0 && thread.unreadAttention !== true;
}

function isMatchingManualUnreadJournalEntry(
  entry: ThreadActivityJournalEntry,
  confirmedToken: string | undefined,
): boolean {
  if (entry.kind !== 'session-activity') return false;
  if (entry.classified !== 'completed' || entry.attention !== true) return false;
  if (confirmedToken) {
    return entry.completionToken === confirmedToken;
  }
  return typeof entry.completionToken === 'string' && entry.completionToken.startsWith('manual:');
}

export function isMarkUnreadConfirmationCurrent(
  entriesSinceStart: readonly ThreadActivityJournalEntry[],
  currentThread: Pick<
    UnifiedThread,
    'running' | 'status' | 'pendingInteractionCount' | 'unreadAttention' | 'activityCompletionToken'
  > | null,
  confirmedToken: string | undefined,
): boolean {
  if (currentThread) {
    if (
      currentThread.running ||
      currentThread.status !== 'active' ||
      hasBlockingPendingInteraction(currentThread)
    ) {
      return false;
    }
    if (
      currentThread.activityCompletionToken &&
      confirmedToken &&
      currentThread.activityCompletionToken !== confirmedToken
    ) {
      return false;
    }
  }
  let lastMatchIndex = -1;
  for (let i = 0; i < entriesSinceStart.length; i += 1) {
    if (isMatchingManualUnreadJournalEntry(entriesSinceStart[i]!, confirmedToken)) {
      lastMatchIndex = i;
    }
  }
  if (lastMatchIndex !== -1) {
    return lastMatchIndex === entriesSinceStart.length - 1;
  }
  return entriesSinceStart.length === 0;
}

export const MAX_ACTIVITY_JOURNAL_THREADS = 64;
export const MAX_ACTIVITY_JOURNAL_ENTRIES_PER_THREAD = 16;

export class BoundedActivityJournal {
  private seq = 0;
  private readonly watchers = new Map<string, number>();
  private readonly entries = new Map<string, ThreadActivityJournalEntry[]>();

  constructor(
    private readonly maxThreads = MAX_ACTIVITY_JOURNAL_THREADS,
    private readonly maxEntriesPerThread = MAX_ACTIVITY_JOURNAL_ENTRIES_PER_THREAD,
  ) {}

  currentSeq(): number {
    return this.seq;
  }

  get size(): number {
    return this.entries.size;
  }

  get watchedSize(): number {
    return this.watchers.size;
  }

  beginWatch(threadId: string): void {
    this.watchers.set(threadId, (this.watchers.get(threadId) ?? 0) + 1);
  }

  endWatch(threadId: string): void {
    const next = (this.watchers.get(threadId) ?? 0) - 1;
    if (next <= 0) {
      this.watchers.delete(threadId);
      this.entries.delete(threadId);
    } else {
      this.watchers.set(threadId, next);
    }
  }

  append(
    threadId: string,
    entry:
      | {
          kind: 'session-activity';
          classified: ClassifiedActivityPhase;
          attention: boolean | undefined;
          completionToken: string | undefined;
        }
      | { kind: 'interaction-request' }
      | { kind: 'error-expired' },
  ): void {
    if (!this.watchers.has(threadId)) return;
    const stamped: ThreadActivityJournalEntry = { ...entry, seq: ++this.seq };
    const prev = this.entries.get(threadId) ?? [];
    const next =
      prev.length >= this.maxEntriesPerThread
        ? [...prev.slice(-(this.maxEntriesPerThread - 1)), stamped]
        : [...prev, stamped];
    this.entries.delete(threadId);
    this.entries.set(threadId, next);
    while (this.entries.size > this.maxThreads) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  readSince(threadId: string, sinceSeq: number): ThreadActivityJournalEntry[] {
    const list = this.entries.get(threadId);
    if (!list || list.length === 0) return [];
    return list.filter((entry) => entry.seq > sinceSeq);
  }

  clear(): void {
    this.watchers.clear();
    this.entries.clear();
  }
}

export class LiveInteractionIds {
  private readonly byThread = new Map<string, Set<string | null>>();

  add(threadId: string, requestId: string | null): void {
    const ids = this.byThread.get(threadId) ?? new Set<string | null>();
    ids.add(requestId);
    this.byThread.set(threadId, ids);
  }

  dismiss(deviceId: string, requestId: string): void {
    for (const [threadId, ids] of this.byThread) {
      if (!isThreadOnDevice(threadId, deviceId)) continue;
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
