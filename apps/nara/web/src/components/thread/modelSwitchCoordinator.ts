import { api } from '../../api';
import { KeyedSerialQueue } from '../../asyncPrimitives';
import type { ModelSelectionState } from '../../modelPicker';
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
  readonly runtimeScopeAtEnqueue: string | null;
  readonly threadId: string;
  readonly seq: number;
  readonly scopeSessionEpoch: number;
  readonly invalidationGens: CacheInvalidationGenerations;
  readonly stillSignedIn: () => boolean;
  readonly delayedBehindSend: boolean;
  readonly optimisticSelection?: ModelSelectionState;
  readonly execute: (meta: {
    delayedBehindSend: boolean;
    cacheScope: string | null;
    isSessionCurrent: () => boolean;
  }) => Promise<void>;
  readonly onDiscard?: () => void;
}

export interface CoordinatedModelSwitchErrorTarget {
  readonly reportError: (message: string, opts?: { preserveForeignError?: boolean }) => void;
  readonly clearOwnedError: () => void;
}

const sendDispatchCounts = new Map<string, number>();
const queuedByKey = new Map<string, CoordinatedModelSwitchRecord>();
const inFlightByKey = new Set<string>();
const inFlightOptimisticByKey = new Map<string, ModelSelectionState>();
const errorTargetsByKey = new Map<string, Set<CoordinatedModelSwitchErrorTarget>>();
const serialQueue = new KeyedSerialQueue<string>();
const listeners = new Set<() => void>();

let activeAccountScope: string | null = null;
let scopeSessionEpoch = 0;
let nextSwitchSeq = 0;
let coordinatorVersion = 0;

function makeScopedThreadKey(accountScope: string, threadId: string): string {
  return `${accountScope}\u0000${threadId}`;
}

function notifyListeners(): void {
  coordinatorVersion += 1;
  for (const listener of [...listeners]) {
    listener();
  }
}

export function readLiveRuntimeAuthScope(): string | null {
  try {
    const auth = api.getStateSnapshot()?.auth;
    if (!auth?.authenticated || !auth.user?.id) return null;
    return `${auth.region}:${auth.user.id}`;
  } catch {
    return null;
  }
}

export function subscribeCoordinatedModelSwitch(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCoordinatedModelSwitchVersion(): number {
  return coordinatorVersion;
}

export function getCoordinatedOptimisticSelection(
  accountScope: string,
  threadId: string,
): ModelSelectionState | null {
  const key = makeScopedThreadKey(accountScope, threadId);
  return queuedByKey.get(key)?.optimisticSelection ?? inFlightOptimisticByKey.get(key) ?? null;
}

export function observeModelSwitchAccountScope(accountScope: string): number {
  if (activeAccountScope !== null && activeAccountScope !== accountScope) {
    scopeSessionEpoch += 1;
    let discarded = false;
    for (const [key, entry] of [...queuedByKey.entries()]) {
      if (entry.accountScope !== accountScope) {
        queuedByKey.delete(key);
        discarded = true;
        entry.onDiscard?.();
      }
    }
    if (discarded) notifyListeners();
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
  const liveScope = readLiveRuntimeAuthScope();
  if (liveScope !== null && record.cacheScope && liveScope !== record.cacheScope) {
    return false;
  }
  if (record.runtimeScopeAtEnqueue !== null && liveScope !== record.runtimeScopeAtEnqueue) {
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
    notifyListeners();
    record.onDiscard?.();
    return;
  }
  inFlightByKey.add(key);
  if (record.optimisticSelection) {
    inFlightOptimisticByKey.set(key, record.optimisticSelection);
  } else {
    inFlightOptimisticByKey.delete(key);
  }
  notifyListeners();
  try {
    await record.execute({
      delayedBehindSend: record.delayedBehindSend,
      cacheScope: record.cacheScope,
      isSessionCurrent: () => isRecordSessionCurrent(record),
    });
  } finally {
    inFlightByKey.delete(key);
    inFlightOptimisticByKey.delete(key);
    notifyListeners();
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

export function hasAnyCoordinatedPendingModelSwitchForThread(threadId: string): boolean {
  const suffix = `\u0000${threadId}`;
  for (const key of queuedByKey.keys()) {
    if (key.endsWith(suffix)) return true;
  }
  for (const key of inFlightByKey) {
    if (key.endsWith(suffix)) return true;
  }
  return false;
}

export function registerCoordinatedModelSwitchErrorTarget(
  accountScope: string,
  threadId: string,
  target: CoordinatedModelSwitchErrorTarget,
): () => void {
  const key = makeScopedThreadKey(accountScope, threadId);
  let targets = errorTargetsByKey.get(key);
  if (!targets) {
    targets = new Set();
    errorTargetsByKey.set(key, targets);
  }
  targets.add(target);
  return () => {
    const existing = errorTargetsByKey.get(key);
    if (!existing) return;
    existing.delete(target);
    if (existing.size === 0) {
      errorTargetsByKey.delete(key);
    }
  };
}

export function reportCoordinatedModelSwitchError(
  accountScope: string,
  threadId: string,
  message: string,
  opts?: { preserveForeignError?: boolean },
): boolean {
  const targets = errorTargetsByKey.get(makeScopedThreadKey(accountScope, threadId));
  if (!targets || targets.size === 0) return false;
  for (const target of [...targets]) {
    target.reportError(message, opts);
  }
  return true;
}

export function clearCoordinatedModelSwitchOwnedError(
  accountScope: string,
  threadId: string,
): void {
  const targets = errorTargetsByKey.get(makeScopedThreadKey(accountScope, threadId));
  if (!targets || targets.size === 0) return;
  for (const target of [...targets]) {
    target.clearOwnedError();
  }
}

export function hasCoordinatedQueuedModelSwitch(accountScope: string, threadId: string): boolean {
  return queuedByKey.has(makeScopedThreadKey(accountScope, threadId));
}

export function enqueueCoordinatedModelSwitch(opts: {
  accountScope: string;
  threadId: string;
  delayedBehindSend: boolean;
  optimisticSelection?: ModelSelectionState;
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
    runtimeScopeAtEnqueue: readLiveRuntimeAuthScope(),
    threadId: opts.threadId,
    seq: ++nextSwitchSeq,
    scopeSessionEpoch: currentEpoch,
    invalidationGens: readInvalidationGenerations(cacheScope),
    stillSignedIn: richAnswerStillSignedIn(),
    delayedBehindSend: opts.delayedBehindSend,
    ...(opts.optimisticSelection ? { optimisticSelection: opts.optimisticSelection } : {}),
    execute: opts.execute,
    onDiscard: opts.onDiscard,
  };
  queuedByKey.set(key, record);
  notifyListeners();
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
  inFlightOptimisticByKey.clear();
  errorTargetsByKey.clear();
  activeAccountScope = null;
  scopeSessionEpoch = 0;
  nextSwitchSeq = 0;
  notifyListeners();
}
