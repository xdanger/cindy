import { KeyedSerialQueue } from '../../asyncPrimitives';
import { richAnswerStillSignedIn } from '../../richAnswerHost';
import {
  extractCacheScope,
  isAccountScopeSigningOut,
  isGenerationStale,
  readInvalidationGenerations,
  type CacheInvalidationGenerations,
} from '../../scopedStorage';

export interface CoordinatedModelSwitchRecord {
  readonly key: string;
  readonly accountScope: string;
  readonly cacheScope: string | null;
  readonly threadId: string;
  readonly seq: number;
  readonly scopeSessionEpoch: number;
  readonly invalidationGens: CacheInvalidationGenerations;
  readonly stillSignedIn: () => boolean;
  readonly delayedBehindSend: boolean;
  readonly execute: (meta: {
    delayedBehindSend: boolean;
    cacheScope: string | null;
    isSessionCurrent: () => boolean;
  }) => Promise<void>;
  readonly onDiscard?: () => void;
}

const sendDispatchCounts = new Map<string, number>();
const queuedByKey = new Map<string, CoordinatedModelSwitchRecord>();
const inFlightByKey = new Set<string>();
const serialQueue = new KeyedSerialQueue<string>();

let activeAccountScope: string | null = null;
let scopeSessionEpoch = 0;
let nextSwitchSeq = 0;

function makeScopedThreadKey(accountScope: string, threadId: string): string {
  return `${accountScope}\u0000${threadId}`;
}

export function observeModelSwitchAccountScope(accountScope: string): number {
  if (activeAccountScope !== null && activeAccountScope !== accountScope) {
    scopeSessionEpoch += 1;
    for (const [key, entry] of [...queuedByKey.entries()]) {
      if (entry.accountScope !== accountScope) {
        queuedByKey.delete(key);
        entry.onDiscard?.();
      }
    }
  }
  activeAccountScope = accountScope;
  return scopeSessionEpoch;
}

function isRecordSessionCurrent(record: CoordinatedModelSwitchRecord): boolean {
  if (!record.stillSignedIn()) return false;
  if (record.scopeSessionEpoch !== scopeSessionEpoch) return false;
  if (activeAccountScope !== null && activeAccountScope !== record.accountScope) return false;
  if (record.accountScope && isAccountScopeSigningOut(record.accountScope)) return false;
  if (
    record.cacheScope &&
    isGenerationStale(record.invalidationGens, readInvalidationGenerations(record.cacheScope))
  ) {
    return false;
  }
  return true;
}

async function runQueuedForKey(key: string): Promise<void> {
  if ((sendDispatchCounts.get(key) ?? 0) > 0) return;
  const record = queuedByKey.get(key);
  if (!record) return;
  queuedByKey.delete(key);
  if (!isRecordSessionCurrent(record)) {
    record.onDiscard?.();
    return;
  }
  inFlightByKey.add(key);
  try {
    await record.execute({
      delayedBehindSend: record.delayedBehindSend,
      cacheScope: record.cacheScope,
      isSessionCurrent: () => isRecordSessionCurrent(record),
    });
  } finally {
    inFlightByKey.delete(key);
  }
}

export function isScopedSendDispatchInFlight(accountScope: string, threadId: string): boolean {
  return (sendDispatchCounts.get(makeScopedThreadKey(accountScope, threadId)) ?? 0) > 0;
}

export function beginScopedSendDispatch(accountScope: string, threadId: string): void {
  const key = makeScopedThreadKey(accountScope, threadId);
  sendDispatchCounts.set(key, (sendDispatchCounts.get(key) ?? 0) + 1);
}

export function endScopedSendDispatch(accountScope: string, threadId: string): void {
  const key = makeScopedThreadKey(accountScope, threadId);
  const next = (sendDispatchCounts.get(key) ?? 0) - 1;
  if (next <= 0) {
    sendDispatchCounts.delete(key);
    if (queuedByKey.has(key)) {
      void serialQueue.enqueueLatest(key, () => runQueuedForKey(key));
    }
  } else {
    sendDispatchCounts.set(key, next);
  }
}

export function hasCoordinatedPendingModelSwitch(accountScope: string, threadId: string): boolean {
  const key = makeScopedThreadKey(accountScope, threadId);
  return inFlightByKey.has(key) || queuedByKey.has(key);
}

export function hasCoordinatedQueuedModelSwitch(accountScope: string, threadId: string): boolean {
  return queuedByKey.has(makeScopedThreadKey(accountScope, threadId));
}

export function enqueueCoordinatedModelSwitch(opts: {
  accountScope: string;
  threadId: string;
  delayedBehindSend: boolean;
  execute: CoordinatedModelSwitchRecord['execute'];
  onDiscard?: () => void;
}): void {
  const currentEpoch = observeModelSwitchAccountScope(opts.accountScope);
  const key = makeScopedThreadKey(opts.accountScope, opts.threadId);
  const cacheScope = extractCacheScope(opts.accountScope);
  const previous = queuedByKey.get(key);
  if (previous) {
    previous.onDiscard?.();
  }
  const record: CoordinatedModelSwitchRecord = {
    key,
    accountScope: opts.accountScope,
    cacheScope,
    threadId: opts.threadId,
    seq: ++nextSwitchSeq,
    scopeSessionEpoch: currentEpoch,
    invalidationGens: readInvalidationGenerations(cacheScope),
    stillSignedIn: richAnswerStillSignedIn(),
    delayedBehindSend: opts.delayedBehindSend,
    execute: opts.execute,
    onDiscard: opts.onDiscard,
  };
  queuedByKey.set(key, record);
  if (!opts.delayedBehindSend && (sendDispatchCounts.get(key) ?? 0) === 0) {
    void serialQueue.enqueueLatest(key, () => runQueuedForKey(key));
  }
}

export function flushCoordinatedModelSwitch(accountScope: string, threadId: string): void {
  const key = makeScopedThreadKey(accountScope, threadId);
  if ((sendDispatchCounts.get(key) ?? 0) > 0) return;
  if (!queuedByKey.has(key)) return;
  void serialQueue.enqueueLatest(key, () => runQueuedForKey(key));
}

export function resetModelSwitchCoordinatorForTests(): void {
  sendDispatchCounts.clear();
  queuedByKey.clear();
  inFlightByKey.clear();
  activeAccountScope = null;
  scopeSessionEpoch = 0;
  nextSwitchSeq = 0;
}
