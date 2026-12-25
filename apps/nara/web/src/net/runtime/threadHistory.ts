import { readListedInteractions } from '../threadLiveState';
import type { BrowserRuntimeContext } from './context';
import { computeThreadsSnapshotFingerprint, type OlderAnchorRevalidationEntry } from './helpers';
import { DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1 } from '@cindy/device-link';
import {
  classifyThreadSessionLookup,
  isAuthoritativeSessionNotFoundError,
  isAuthoritativelyUnavailableResponse,
} from '../channelErrors';
import { DEFAULT_MAX_MESSAGES_PER_THREAD, boundThreadMessagesResponse } from '../localCache';
import { applyTurnCostPatchToMessages } from '../../transcriptModel';
import {
  applyHistoryWorkPatchToMessages,
  historyDetailRevision,
  flattenHistoryViewPage,
  isBufferedPushCoveredByHistoryWork,
  isHistoryDetailPage,
  isHistoryViewPage,
  isHistoryViewPermanentlyUnsupported,
  isHistoryViewUnavailable,
  type HistoryWorkReference,
} from '../../historyView';
import {
  applyRevalidatedOlderPage,
  extractSessionClearedAt,
  filterStrictlyOlderMessages,
  hasRemoteRowsTrimmed,
  mergeFreshLatestPage,
  parseMessageTimestamp,
  resolvePagedMessages,
  unwrapMessages,
} from '../../messageOrder';
import { replaceWithSettledRow } from '../../pendingThreadCreation';
import type { OlderThreadMessagesResponse, RawMessage, ThreadMessagesResponse } from '../../types';

function queuePendingOfflineRevalidation(runtime: BrowserRuntimeContext, threadId: string, entry: OlderAnchorRevalidationEntry): void {
  let pending = runtime.pendingOfflineRevalidations.get(threadId);
  if (!pending) {
    pending = new Map();
    runtime.pendingOfflineRevalidations.set(threadId, pending);
  }
  if (pending.size >= 20 && !pending.has(entry.beforeId)) {
    const oldestAnchor = pending.keys().next().value;
    if (oldestAnchor) pending.delete(oldestAnchor);
  }
  pending.set(entry.beforeId, entry);
}

export function clearValidatedAnchorsForDevice(runtime: BrowserRuntimeContext, deviceId: string): void {
  runtime.historyViewUnsupportedExecutors.delete(deviceId);
  const prefix = `${deviceId}::`;
  for (const [threadId, anchors] of [...runtime.validatedOlderAnchors.entries()]) {
    if (threadId.startsWith(prefix)) {
      for (const entry of anchors.values()) {
        if (entry.scope) {
          queuePendingOfflineRevalidation(runtime, threadId, entry);
        }
      }
      runtime.validatedOlderAnchors.delete(threadId);
    }
  }
}

function markOlderAnchorValidated(runtime: BrowserRuntimeContext, threadId: string, entry: OlderAnchorRevalidationEntry): void {
  let map = runtime.validatedOlderAnchors.get(threadId);
  if (!map) {
    map = new Map();
    runtime.validatedOlderAnchors.set(threadId, map);
  }
  if (map.size >= 20 && !map.has(entry.beforeId)) {
    const oldestAnchor = map.keys().next().value;
    if (oldestAnchor) map.delete(oldestAnchor);
  }
  map.set(entry.beforeId, entry);
}

function flushPendingOfflineRevalidationsForThread(runtime: BrowserRuntimeContext, threadId: string): void {
  const entries = runtime.pendingOfflineRevalidations.get(threadId);
  if (!entries || entries.size === 0) return;
  runtime.pendingOfflineRevalidations.delete(threadId);
  const currentScope = runtime.activeScope;
  const currentGen = runtime.scopeGeneration;
  const currentHistoryGen = runtime.threadHistoryGeneration.get(threadId) ?? 0;
  for (const item of entries.values()) {
    if (!currentScope || !item.scope || item.scope !== currentScope) continue;
    if (runtime.validatedOlderAnchors.get(threadId)?.has(item.beforeId)) continue;
    scheduleOlderAnchorRevalidation(runtime, {
      ...item,
      scope: item.scope,
      startGen: currentGen,
      startHistoryGen: currentHistoryGen,
      threadId,
    });
  }
}

export function flushPendingOfflineRevalidationsForDevice(runtime: BrowserRuntimeContext, deviceId: string): void {
  const prefix = `${deviceId}::`;
  for (const threadId of [...runtime.pendingOfflineRevalidations.keys()]) {
    if (threadId.startsWith(prefix)) {
      flushPendingOfflineRevalidationsForThread(runtime, threadId);
    }
  }
}

function persistThreadSnapshots(
  runtime: BrowserRuntimeContext,
  startScope: string | null,
  startGen: number,
): void {
  if (!startScope || runtime.activeScope !== startScope) return;
  for (const status of ['active', 'archived'] as const) {
    const snap = runtime.buildCachedThreadsSnapshot(status);
    if (!snap) continue;
    const fpKey = `${startScope}::${status}`;
    const nextFp = computeThreadsSnapshotFingerprint(snap);
    if (runtime.lastPersistedSnapshotFp.get(fpKey) !== nextFp) {
      void runtime.localCache.putThreadsSnapshot(startScope, status, snap).then((ok) => {
        if (ok && runtime.scopeGeneration === startGen && runtime.activeScope === startScope) {
          runtime.lastPersistedSnapshotFp.set(fpKey, nextFp);
        }
      });
    }
  }
}

function evictUnavailableThread(
  runtime: BrowserRuntimeContext,
  threadId: string,
  executorId: string,
  startScope: string | null,
  startGen: number,
  isLeader: boolean,
): void {
  runtime.speculativeThreadKeys.delete(threadId);
  runtime.aggregator.applyLocalThreadPatch(threadId, { status: 'deleted' });
  runtime.purgeDeletedThreadCache(threadId, startScope);
  if (!isLeader) return;
  persistThreadSnapshots(runtime, startScope, startGen);
  if (startScope && runtime.activeScope === startScope) {
    const exported = runtime.aggregator.exportRunnerMeta(executorId);
    if (exported.buddies !== undefined) {
      const metaFpKey = `${startScope}::${executorId}::agg`;
      const metaFp = JSON.stringify({
        projectAliases: exported.projectAliases ?? null,
        recentWorkdirs: exported.recentWorkdirs ?? null,
        buddies: exported.buddies ?? null,
      });
      if (runtime.lastPersistedRunnerMetaFp.get(metaFpKey) !== metaFp) {
        void runtime.localCache.putRunnerMeta(startScope, executorId, exported).then((ok) => {
          if (ok && runtime.scopeGeneration === startGen && runtime.activeScope === startScope) {
            runtime.lastPersistedRunnerMetaFp.set(metaFpKey, metaFp);
          }
        });
      }
    }
  }
  runtime.emit({ type: 'threads-changed', data: { reason: 'missing', threadId } });
}

export function evictUnavailableThreadFromLookup(
  runtime: BrowserRuntimeContext,
  threadId: string,
  executorId: string,
  startScope: string | null = runtime.activeScope,
  startGen: number = runtime.scopeGeneration,
): void {
  if (runtime.scopeGeneration !== startGen || runtime.activeScope !== startScope) return;
  evictUnavailableThread(
    runtime,
    threadId,
    executorId,
    startScope,
    startGen,
    !runtime.isFollowerProxy(),
  );
}

export function reconcileActiveThreadFromLookup(
  runtime: BrowserRuntimeContext,
  threadId: string,
  patch: { status: 'active'; archivedAt?: string | null; updatedAt?: number },
  startScope: string | null = runtime.activeScope,
  startGen: number = runtime.scopeGeneration,
): void {
  if (runtime.scopeGeneration !== startGen || runtime.activeScope !== startScope) return;
  const cached = runtime.aggregator.getCachedThread(threadId);
  if (!cached || cached.status !== 'archived') return;
  runtime.aggregator.applyLocalThreadPatch(threadId, patch);
  if (!runtime.isFollowerProxy()) {
    persistThreadSnapshots(runtime, startScope, startGen);
  }
  runtime.emit({ type: 'threads-changed', data: { reason: 'reconcile-active', threadId } });
}

export async function getThreadMessages(runtime: BrowserRuntimeContext, threadId: string, limit = 80): Promise<ThreadMessagesResponse> {
  if (runtime.isFollowerProxy()) {
    const startGen = runtime.scopeGeneration;
    const startHistoryGen = runtime.threadHistoryGeneration.get(threadId) ?? 0;
    const startedAtSeq = runtime.liveThreads.getEventSeq(threadId);
    const startedAtUsageSeq = runtime.liveThreads.getUsageSeq(threadId);
    const startedAtInteractionSeq = runtime.liveThreads.getInteractionSeq();
    runtime.beginThreadOp(threadId);
    try {
      const response = await runtime.runOrProxy(
        'getThreadMessages',
        [threadId, limit],
        () => runtime.facade.getThreadMessages(threadId, limit),
        { retryOnFailover: true },
      );
      const liveResult: ThreadMessagesResponse = {
        ...response,
        pendingInteractions: runtime.liveThreads.reconcilePendingInteractions(
          threadId,
          readListedInteractions(response),
          startedAtInteractionSeq,
        ),
      };
      if (
        runtime.scopeGeneration === startGen &&
        (runtime.threadHistoryGeneration.get(threadId) ?? 0) === startHistoryGen
      ) {
        runtime.speculativeThreadKeys.delete(threadId);
        if (isAuthoritativelyUnavailableResponse(liveResult)) {
          evictUnavailableThread(
            runtime,
            threadId,
            liveResult.executorId,
            runtime.activeScope,
            startGen,
            false,
          );
        } else {
          runtime.setMemThreadMessages(
            threadId,
            boundThreadMessagesResponse(liveResult, DEFAULT_MAX_MESSAGES_PER_THREAD),
          );
          runtime.liveThreads.applyMessagesResponse(threadId, liveResult, {
            startedAtSeq,
            startedAtUsageSeq,
            startedAtInteractionSeq,
          });
        }
      }
      return liveResult;
    } finally {
      runtime.endThreadOp(threadId);
    }
  }
  return runtime.runTrackedLeaderOp(() =>
    runtime.getThreadMessagesForCaller(threadId, limit, runtime.tabLeader.tabId),
  );
}

export async function getThreadMessagesForCaller(runtime: BrowserRuntimeContext, threadId: string, limit = 80, callerTabId: string): Promise<ThreadMessagesResponse> {
  const parsed = runtime.requireThreadKey(threadId);
  const { executorId, sessionId } = parsed;
  const startGen = runtime.scopeGeneration;
  const boundedLimit = Math.min(Math.max(1, limit), 100);
  const startedAtSeq = runtime.liveThreads.getEventSeq(threadId);
  const startedAtUsageSeq = runtime.liveThreads.getUsageSeq(threadId);
  const startedAtInteractionSeq = runtime.liveThreads.getInteractionSeq();
  const inflightKey = `${startGen}:${threadId}:${boundedLimit}:${startedAtSeq}`;
  const existingRead = runtime.inFlightThreadMessageReads.get(inflightKey);
  if (existingRead && !existingRead.joinedTabs.has(callerTabId)) {
    existingRead.joinedTabs.add(callerTabId);
    return existingRead.promise;
  }

  const startScope = runtime.activeScope ?? runtime.getCurrentScope();
  const startModelMutationSeq = runtime.sessionModelMutationSeq.get(threadId) ?? 0;
  runtime.beginThreadOp(threadId);
  const fetchSeq = (runtime.threadMessagesFetchSeq.get(threadId) ?? 0) + 1;
  runtime.threadMessagesFetchSeq.set(threadId, fetchSeq);
  const startHistoryGen = runtime.threadHistoryGeneration.get(threadId) ?? 0;
  runtime.inFlightFetchCount.set(threadId, (runtime.inFlightFetchCount.get(threadId) ?? 0) + 1);
  if (!runtime.inFlightPushedMessages.has(threadId)) {
    runtime.inFlightPushedMessages.set(threadId, []);
  }
  if (!runtime.inFlightTurnCostPatches.has(threadId)) {
    runtime.inFlightTurnCostPatches.set(threadId, new Map());
  }
  if (!runtime.inFlightHistoryWorkPatches.has(threadId)) {
    runtime.inFlightHistoryWorkPatches.set(threadId, []);
  }
  const pageSize = boundedLimit;
  const fetchLimit = pageSize < 100 ? pageSize + 1 : 100;

  let work: Promise<ThreadMessagesResponse> | null = null;
  work = (async () => {
    try {
      let sessionFetchFailed = false;
      let sessionUnavailable = false;
      let pendingFetchFailed = false;
      let hasPageError = false;
      let pageError: unknown;
      const [pageResult, rawSession, pendingInteractions, inTurn] = await Promise.all([
        fetchLatestHistoryPage(runtime, executorId, sessionId, pageSize, fetchLimit).catch((err) => {
          hasPageError = true;
          pageError = err;
          return { messages: [] as RawMessage[], hasMoreOlder: false };
        }),
        runtime.controller
          .invoke<Record<string, unknown> | null>(executorId, 'local-db:sessions:get', [sessionId])
          .then((value) => {
            const lookup = classifyThreadSessionLookup(value, sessionId);
            if (lookup.status === 'found') return lookup.session;
            if (lookup.status === 'deleted') {
              sessionUnavailable = true;
              return lookup.session;
            }
            if (lookup.status === 'missing') {
              sessionUnavailable = true;
              return null;
            }
            sessionFetchFailed = true;
            return null;
          })
          .catch((err) => {
            if (isAuthoritativeSessionNotFoundError(err)) {
              sessionUnavailable = true;
            } else {
              sessionFetchFailed = true;
            }
            return null;
          }),
        runtime.controller
          .invoke<ThreadMessagesResponse['pendingInteractions']>(
            executorId,
            'maker:get-pending-interactions',
            [sessionId],
          )
          .catch(() => {
            pendingFetchFailed = true;
            return [];
          }),
        runtime.controller.invoke<boolean>(executorId, 'maker:session-in-turn', [sessionId]).catch(() => false),
      ]);
      const prevCached = runtime.threadMessagesMemCache.get(threadId);
      const effectiveRawSession = sessionFetchFailed ? (prevCached?.session ?? null) : rawSession;
      const session = runtime.mergeNewerModelFieldsIntoSession(
        threadId,
        effectiveRawSession,
        startModelMutationSeq,
      );
      if (sessionUnavailable) {
        const unavailableResult: ThreadMessagesResponse = {
          threadId,
          executorId,
          sessionId,
          session,
          sessionKnown: true,
          messages: [],
          pendingInteractions: [],
          pendingInteractionsKnown: !pendingFetchFailed,
          inTurn: false,
          hasMoreOlder: false,
        };
        if (
          runtime.scopeGeneration === startGen &&
          runtime.threadMessagesFetchSeq.get(threadId) === fetchSeq
        ) {
          evictUnavailableThread(runtime, threadId, executorId, startScope, startGen, true);
        }
        return unavailableResult;
      }
      if (hasPageError) {
        throw pageError;
      }
      const { messages: baseList, hasMoreOlder } = pageResult;
      const midFlightPushes = runtime.inFlightPushedMessages.get(threadId) ?? [];
      let mergedList = [...baseList];
      for (const pushed of midFlightPushes) {
        const dup =
          mergedList.some(
            (m) => (m.id && m.id === pushed.id) || (m.clientId && m.clientId === pushed.clientId),
          ) || isBufferedPushCoveredByHistoryWork(pushed, mergedList);
        const closed = replaceWithSettledRow(mergedList, pushed);
        if (closed) mergedList = closed;
        else if (!dup) mergedList.push(pushed);
      }
      const midFlightTurnCosts = runtime.inFlightTurnCostPatches.get(threadId);
      if (midFlightTurnCosts && midFlightTurnCosts.size > 0) {
        for (const [clientId, patch] of midFlightTurnCosts) {
          const patched = applyTurnCostPatchToMessages(mergedList, clientId, patch);
          if (patched) mergedList = patched;
        }
      }
      const midFlightWorkPatches = runtime.inFlightHistoryWorkPatches.get(threadId);
      if (midFlightWorkPatches && midFlightWorkPatches.length > 0) {
        for (const workPatch of midFlightWorkPatches) {
          const applied = applyHistoryWorkPatchToMessages(mergedList, workPatch);
          if (applied.matched) {
            mergedList = applied.messages;
          }
        }
      }
      const liveResult: ThreadMessagesResponse = {
        threadId,
        executorId,
        sessionId,
        session,
        sessionKnown: !sessionFetchFailed,
        messages: mergedList,
        pendingInteractions: runtime.liveThreads.reconcilePendingInteractions(
          threadId,
          pendingFetchFailed ? null : (pendingInteractions ?? []),
          startedAtInteractionSeq,
        ),
        pendingInteractionsKnown: !pendingFetchFailed,
        inTurn,
        hasMoreOlder,
      };
      const isNewestFetch = runtime.threadMessagesFetchSeq.get(threadId) === fetchSeq;
      if (runtime.scopeGeneration === startGen && isNewestFetch) {
        runtime.syncSessionModelFieldsFromRead(threadId, session, startModelMutationSeq);
        runtime.threadMessagesLiveVersion.set(
          threadId,
          (runtime.threadMessagesLiveVersion.get(threadId) ?? 0) + 1,
        );
        const prevClearedAt = extractSessionClearedAt(prevCached?.session);
        const freshClearedAt = sessionFetchFailed ? prevClearedAt : extractSessionClearedAt(session);
        const clearedBoundaryChanged =
          !sessionFetchFailed && Boolean(prevCached) && prevClearedAt !== freshClearedAt;

        if (
          startScope &&
          runtime.activeScope === startScope &&
          (!hasMoreOlder || clearedBoundaryChanged)
        ) {
          if (clearedBoundaryChanged) {
            runtime.clearWorkDetailsCacheForThread(threadId);
          }
          runtime.validatedOlderAnchors.delete(threadId);
          runtime.pendingOfflineRevalidations.delete(threadId);
          void runtime.localCache.clearThreadHistoryPages(startScope, threadId);
        } else if (startScope && runtime.activeScope === startScope && !sessionFetchFailed) {
          flushPendingOfflineRevalidationsForThread(runtime, threadId);
        }

        let cacheCandidateMessages = mergedList;
        let cacheHasMoreOlder = hasMoreOlder;
        let preservedHotPrefix: RawMessage[] = [];
        const deletedMidFetch = (runtime.threadHistoryGeneration.get(threadId) ?? 0) !== startHistoryGen;
        if (prevCached && hasMoreOlder && !clearedBoundaryChanged && !deletedMidFetch) {
          const reconciled = mergeFreshLatestPage({
            prevMessages: unwrapMessages(prevCached.messages),
            prevHasMoreOlder: prevCached.hasMoreOlder,
            prevClearedAt,
            freshPage: mergedList,
            freshHasMoreOlder: hasMoreOlder,
            freshClearedAt,
          });
          cacheCandidateMessages = reconciled.messages;
          cacheHasMoreOlder = reconciled.hasMoreOlder;
          if (reconciled.preservedOlder && reconciled.messages.length > mergedList.length) {
            preservedHotPrefix = reconciled.messages.slice(
              0,
              reconciled.messages.length - mergedList.length,
            );
          }
        }

        const sortedCandidates = unwrapMessages(cacheCandidateMessages);
        const bounded = boundThreadMessagesResponse(
          { ...liveResult, messages: sortedCandidates, hasMoreOlder: cacheHasMoreOlder },
          DEFAULT_MAX_MESSAGES_PER_THREAD,
        );
        const boundedList = unwrapMessages(bounded.messages);

        if (
          startScope &&
          runtime.activeScope === startScope &&
          !sessionFetchFailed &&
          sortedCandidates.length > boundedList.length
        ) {
          const anchorId = boundedList[0]?.id?.trim();
          const overflow = sortedCandidates.slice(
            0,
            sortedCandidates.length - boundedList.length,
          );
          if (anchorId && overflow.length > 0) {
            void runtime.localCache.putOlderThreadHistoryPage(startScope, threadId, {
              anchorId,
              messages: overflow,
              reachedStart: !cacheHasMoreOlder,
              clearedAt: freshClearedAt,
            });
          }
        }

        runtime.speculativeThreadKeys.delete(threadId);
        runtime.setMemThreadMessages(threadId, bounded);
        const liveSnap = runtime.liveThreads.applyMessagesResponse(threadId, liveResult, {
          startedAtSeq,
          startedAtUsageSeq,
          startedAtInteractionSeq,
        });
        runtime.emit({ type: 'thread-live-state', data: liveSnap });
        if (startScope && runtime.activeScope === startScope) {
          runtime.persistThreadMessagesIfChanged(startScope, startGen, threadId, bounded, {
            immediate: true,
          });
        }

        if (
          startScope &&
          runtime.activeScope === startScope &&
          !sessionFetchFailed &&
          preservedHotPrefix.length > 0
        ) {
          const prefixAnchor = mergedList[0];
          const prefixAnchorId = prefixAnchor?.id?.trim();
          if (prefixAnchorId && !runtime.validatedOlderAnchors.get(threadId)?.has(prefixAnchorId)) {
            const prefixSlice =
              preservedHotPrefix.length > 100
                ? preservedHotPrefix.slice(preservedHotPrefix.length - 100)
                : preservedHotPrefix;
            scheduleOlderAnchorRevalidation(runtime, {
              scope: startScope,
              startGen,
              startHistoryGen,
              threadId,
              executorId,
              sessionId,
              beforeId: prefixAnchorId,
              beforeTs: parseMessageTimestamp(prefixAnchor?.createdAt) ?? undefined,
              beforeRowid:
                typeof prefixAnchor?.rowid === 'number' && Number.isFinite(prefixAnchor.rowid)
                  ? prefixAnchor.rowid
                  : undefined,
              pageSize: Math.min(Math.max(1, prefixSlice.length), 100),
              clearedAt: freshClearedAt,
              cachedMessages: prefixSlice,
              cachedHasMoreOlder:
                preservedHotPrefix.length > prefixSlice.length ? true : cacheHasMoreOlder,
            });
          }
        }
      }
      return liveResult;
    } finally {
      if (runtime.inFlightThreadMessageReads.get(inflightKey)?.promise === work) {
        runtime.inFlightThreadMessageReads.delete(inflightKey);
      }
      if (runtime.scopeGeneration === startGen) {
        const rem = (runtime.inFlightFetchCount.get(threadId) ?? 0) - 1;
        if (rem <= 0) {
          runtime.inFlightFetchCount.delete(threadId);
          runtime.inFlightPushedMessages.delete(threadId);
          runtime.inFlightTurnCostPatches.delete(threadId);
          runtime.inFlightHistoryWorkPatches.delete(threadId);
        } else {
          runtime.inFlightFetchCount.set(threadId, rem);
        }
        runtime.endThreadOp(threadId);
      }
    }
  })();
  runtime.inFlightThreadMessageReads.set(inflightKey, {
    promise: work,
    joinedTabs: new Set([callerTabId]),
  });
  return work;
}

export async function loadOlderThreadMessages(
  runtime: BrowserRuntimeContext,
  threadId: string,
  opts: {
        beforeId?: string;
        beforeTs?: number;
        beforeRowid?: number;
        limit?: number;
        clearedAt?: number | null;
        cacheOnly?: boolean;
      },
): Promise<OlderThreadMessagesResponse> {
  if (runtime.isFollowerProxy()) {
    return runtime.runOrProxy(
      'loadOlderThreadMessages',
      [threadId, opts],
      () => runtime.facade.loadOlderThreadMessages(threadId, opts),
      { retryOnFailover: true },
    );
  }
  const parsed = runtime.requireThreadKey(threadId);
  const { executorId, sessionId } = parsed;
  const pageSize = Math.min(Math.max(1, opts.limit ?? 80), 100);
  const startGen = runtime.scopeGeneration;
  const startScope = runtime.activeScope ?? runtime.getCurrentScope();
  const beforeId = typeof opts.beforeId === 'string' && opts.beforeId.trim() ? opts.beforeId.trim() : undefined;
  const beforeTs = typeof opts.beforeTs === 'number' && Number.isFinite(opts.beforeTs) ? opts.beforeTs : undefined;
  const beforeRowid =
    typeof opts.beforeRowid === 'number' && Number.isFinite(opts.beforeRowid) ? opts.beforeRowid : undefined;
  const clearedAt =
    opts.clearedAt !== undefined
      ? opts.clearedAt
      : extractSessionClearedAt(runtime.threadMessagesMemCache.get(threadId)?.session);

  if (!beforeId && beforeTs === undefined) {
    return { threadId, messages: [], hasMoreOlder: false, source: 'cache' };
  }

  runtime.beginThreadOp(threadId);
  const startHistoryGen = runtime.threadHistoryGeneration.get(threadId) ?? 0;

  try {
    if (startScope && beforeId) {
      const cached = await runtime.localCache.getOlderThreadHistoryPage(
        startScope,
        threadId,
        beforeId,
        clearedAt,
        pageSize,
      );
      if (
        runtime.scopeGeneration !== startGen ||
        runtime.activeScope !== startScope ||
        (runtime.threadHistoryGeneration.get(threadId) ?? 0) !== startHistoryGen
      ) {
        return { threadId, messages: [], hasMoreOlder: false, source: 'cache' };
      }
      if (cached !== null) {
        if (!opts.cacheOnly && !runtime.validatedOlderAnchors.get(threadId)?.has(beforeId)) {
          scheduleOlderAnchorRevalidation(runtime, {
            scope: startScope,
            startGen,
            startHistoryGen,
            threadId,
            executorId,
            sessionId,
            beforeId,
            beforeTs,
            beforeRowid,
            pageSize,
            clearedAt,
            cachedMessages: cached.messages,
            cachedHasMoreOlder: cached.hasMoreOlder,
          });
        } else if (opts.cacheOnly && !runtime.validatedOlderAnchors.get(threadId)?.has(beforeId)) {
          queuePendingOfflineRevalidation(runtime, threadId, {
            scope: startScope,
            executorId,
            sessionId,
            beforeId,
            beforeTs,
            beforeRowid,
            pageSize,
            clearedAt,
            cachedMessages: cached.messages,
            cachedHasMoreOlder: cached.hasMoreOlder,
          });
        }
        return {
          threadId,
          messages: cached.messages,
          hasMoreOlder: cached.hasMoreOlder,
          source: 'cache',
        };
      }
    }

    if (opts.cacheOnly) {
      return { threadId, messages: [], hasMoreOlder: true, source: 'cache' };
    }

    const remote = await runtime.runTrackedLeaderOp(() =>
      fetchOlderRemotePage(runtime, {
        executorId,
        sessionId,
        beforeId,
        beforeTs,
        beforeRowid,
        pageSize,
      }),
    );

    if (
      runtime.scopeGeneration !== startGen ||
      (runtime.threadHistoryGeneration.get(threadId) ?? 0) !== startHistoryGen
    ) {
      return { threadId, messages: [], hasMoreOlder: true, source: 'remote' };
    }

    if (beforeId && !remote.rejectedNewerThanCursor) {
      markOlderAnchorValidated(runtime, threadId, {
        scope: startScope,
        executorId,
        sessionId,
        beforeId,
        beforeTs,
        beforeRowid,
        pageSize,
        clearedAt,
        cachedMessages: remote.messages,
        cachedHasMoreOlder: remote.hasMoreOlder,
      });
    }

    if (
      startScope &&
      beforeId &&
      runtime.scopeGeneration === startGen &&
      runtime.activeScope === startScope &&
      !remote.rejectedNewerThanCursor
    ) {
      void runtime.localCache.putOlderThreadHistoryPage(startScope, threadId, {
        anchorId: beforeId,
        messages: remote.messages,
        reachedStart: !remote.hasMoreOlder,
        clearedAt,
      });
    }

    return {
      threadId,
      messages: remote.messages,
      hasMoreOlder: remote.hasMoreOlder,
      source: 'remote',
    };
  } finally {
    if (runtime.scopeGeneration === startGen) {
      runtime.endThreadOp(threadId);
    }
  }
}

export function clearWorkDetailsCacheForThread(runtime: BrowserRuntimeContext, threadId: string): void {
  const prefix = `${threadId}\0`;
  for (const key of runtime.workDetailsCache.keys()) {
    if (key.startsWith(prefix)) {
      runtime.workDetailsCache.delete(key);
    }
  }
}

function shouldTryHistoryView(runtime: BrowserRuntimeContext, executorId: string): boolean {
  if (runtime.historyViewUnsupportedExecutors.has(executorId)) return false;
  const cap = runtime.controller.peerSupportsCapability?.(
    executorId,
    DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  );
  if (cap === false) return false;
  return true;
}

function triggerGeneratedImageRecovery(runtime: BrowserRuntimeContext, executorId: string, sessionId: string): void {
  const key = `${executorId}::${sessionId}`;
  const now = Date.now();
  const last = runtime.generatedImageRecoveryAt.get(key) ?? 0;
  if (now - last < 15_000) return;
  if (runtime.generatedImageRecoveryAt.size >= 256) {
    const oldest = runtime.generatedImageRecoveryAt.keys().next().value;
    if (oldest) runtime.generatedImageRecoveryAt.delete(oldest);
  }
  runtime.generatedImageRecoveryAt.set(key, now);
  void runtime.controller
    .invoke(executorId, 'local-db:messages:list', [sessionId, { limit: 1 }])
    .catch(() => undefined);
}

async function fetchLatestHistoryPage(
  runtime: BrowserRuntimeContext,
  executorId: string,
  sessionId: string,
  pageSize: number,
  fetchLimit: number,
): Promise<{ messages: RawMessage[]; hasMoreOlder: boolean }> {
  if (shouldTryHistoryView(runtime, executorId)) {
    try {
      const raw = await runtime.controller.invoke(executorId, 'local-db:messages:view', [
        sessionId,
        { lazyDetails: true, workLines: true },
      ]);
      if (isHistoryViewPage(raw)) {
        triggerGeneratedImageRecovery(runtime, executorId, sessionId);
        const flat = flattenHistoryViewPage(raw);
        return { messages: flat.messages, hasMoreOlder: flat.hasMoreOlder };
      }
    } catch (err) {
      if (isHistoryViewPermanentlyUnsupported(err)) {
        runtime.historyViewUnsupportedExecutors.add(executorId);
      }
      if (!isHistoryViewUnavailable(err)) {
        throw err;
      }
    }
  }
  const messages = await runtime.controller.invoke(executorId, 'local-db:messages:list', [
    sessionId,
    { limit: fetchLimit },
  ]);
  return resolvePagedMessages(messages, pageSize, fetchLimit);
}

export async function loadThreadWorkDetails(
  runtime: BrowserRuntimeContext,
  threadId: string,
  ref: HistoryWorkReference & { revision?: string; contentRevision?: string },
  opts?: { signal?: AbortSignal; after?: string },
): Promise<{ messages: RawMessage[]; complete: boolean; nextCursor?: string | null }> {
  if (runtime.isFollowerProxy()) {
    return runtime.runOrProxy(
      'loadThreadWorkDetails',
      [threadId, ref, opts?.after ? { after: opts.after } : undefined],
      () => runtime.facade.loadThreadWorkDetails(threadId, ref, opts),
      { retryOnFailover: true, signal: opts?.signal },
    );
  }
  const parsed = runtime.requireThreadKey(threadId);
  const { executorId, sessionId } = parsed;
  const startGen = runtime.scopeGeneration;
  const startScope = runtime.activeScope;
  const startHistoryGen = runtime.threadHistoryGeneration.get(threadId) ?? 0;
  const isInvalidated = () =>
    runtime.scopeGeneration !== startGen ||
    runtime.activeScope !== startScope ||
    (runtime.threadHistoryGeneration.get(threadId) ?? 0) !== startHistoryGen;
  const assertActive = () => {
    if (opts?.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (isInvalidated()) {
      throw new Error('History work details invalidated');
    }
  };

  assertActive();
  const resumeAfter = opts?.after?.trim() || undefined;
  const detailRevision = ref.revision
    ? historyDetailRevision({ revision: ref.revision, contentRevision: ref.contentRevision })
    : undefined;
  const cacheKey = `${threadId}\0${ref.key}\0${ref.firstMessageId}\0${ref.lastMessageId}\0${detailRevision ?? ''}`;
  if (!resumeAfter) {
    const cached = runtime.workDetailsCache.get(cacheKey);
    if (cached) {
      runtime.workDetailsCache.delete(cacheKey);
      runtime.workDetailsCache.set(cacheKey, cached);
      return { messages: cached, complete: true, nextCursor: null };
    }
  }

  const requestRef: HistoryWorkReference = {
    key: ref.key,
    firstMessageId: ref.firstMessageId,
    lastMessageId: ref.lastMessageId,
    ...(ref.firstStoredMessageId ? { firstStoredMessageId: ref.firstStoredMessageId } : {}),
    ...(ref.lastStoredMessageId ? { lastStoredMessageId: ref.lastStoredMessageId } : {}),
    ...(Array.isArray(ref.liveMessageIds) ? { liveMessageIds: ref.liveMessageIds } : {}),
    ...(ref.parentToolUseId ? { parentToolUseId: ref.parentToolUseId } : {}),
  };

  const WORK_DETAILS_MAX_PAGES_PER_BATCH = 15;
  const WORK_DETAILS_BATCH_DEADLINE_MS = 20_000;
  const WORK_DETAILS_MIN_NEXT_PAGE_BUDGET_MS = 1_500;
  const result = await runtime.runTrackedLeaderOp(async () => {
    const rows: RawMessage[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    const batchStartedAt = Date.now();
    let after: string | undefined = resumeAfter;
    let complete = false;
    let nextCursor: string | null = null;
    if (after) seenCursors.add(after);
    for (let pageIndex = 0; pageIndex < WORK_DETAILS_MAX_PAGES_PER_BATCH; pageIndex += 1) {
      const remainingMs = WORK_DETAILS_BATCH_DEADLINE_MS - (Date.now() - batchStartedAt);
      if (pageIndex > 0 && remainingMs < WORK_DETAILS_MIN_NEXT_PAGE_BUDGET_MS) {
        complete = false;
        break;
      }
      assertActive();
      let raw: unknown;
      try {
        raw = await runtime.controller.invoke(
          executorId,
          'local-db:messages:work-details',
          [sessionId, requestRef, after ? { after } : {}],
          { timeoutMs: Math.max(WORK_DETAILS_MIN_NEXT_PAGE_BUDGET_MS, remainingMs) },
        );
      } catch (err) {
        assertActive();
        if (pageIndex > 0 && nextCursor && /timeout|timed out/i.test(String(err))) {
          complete = false;
          break;
        }
        throw err;
      }
      assertActive();
      if (!isHistoryDetailPage(raw)) {
        throw new Error('History work details are unavailable');
      }
      for (const msg of raw.messages as RawMessage[]) {
        if (!msg || typeof msg !== 'object') continue;
        const identity = msg.id || msg.clientId;
        if (identity && seenIds.has(identity)) continue;
        if (identity) seenIds.add(identity);
        rows.push(msg);
      }
      if (!raw.hasMore || !raw.nextCursor) {
        complete = true;
        nextCursor = null;
        break;
      }
      if (seenCursors.has(raw.nextCursor)) {
        complete = false;
        nextCursor = null;
        break;
      }
      seenCursors.add(raw.nextCursor);
      after = raw.nextCursor;
      nextCursor = raw.nextCursor;
    }
    return { messages: unwrapMessages(rows), complete, nextCursor: complete ? null : nextCursor };
  });

  assertActive();
  if (!resumeAfter && result.complete && detailRevision) {
    if (runtime.workDetailsCache.size >= 40) {
      const oldestKey = runtime.workDetailsCache.keys().next().value;
      if (oldestKey) runtime.workDetailsCache.delete(oldestKey);
    }
    runtime.workDetailsCache.set(cacheKey, result.messages);
  }
  return result;
}

async function fetchOlderRemotePage(
  runtime: BrowserRuntimeContext,
  params: {
      executorId: string;
      sessionId: string;
      beforeId?: string;
      beforeTs?: number;
      beforeRowid?: number;
      pageSize: number;
    },
): Promise<{
  messages: RawMessage[];
  hasMoreOlder: boolean;
  rejectedNewerThanCursor: boolean;
}> {
  const { executorId, sessionId, beforeId, beforeTs, beforeRowid, pageSize } = params;

  if (beforeId && shouldTryHistoryView(runtime, executorId)) {
    try {
      const rawView = await runtime.controller.invoke(executorId, 'local-db:messages:view', [
        sessionId,
        { before: beforeId, lazyDetails: true },
      ]);
      if (isHistoryViewPage(rawView)) {
        const flat = flattenHistoryViewPage(rawView);
        const seen = new Set<string>([beforeId]);
        const projected: RawMessage[] = [];
        for (const msg of flat.messages) {
          if (msg.id && seen.has(msg.id)) continue;
          if (msg.id) seen.add(msg.id);
          projected.push(msg);
        }
        return {
          messages: projected,
          hasMoreOlder: projected.length > 0 && flat.hasMoreOlder,
          rejectedNewerThanCursor: false,
        };
      }
    } catch (err) {
      if (isHistoryViewPermanentlyUnsupported(err)) {
        runtime.historyViewUnsupportedExecutors.add(executorId);
      }
      const recoverable =
        isHistoryViewUnavailable(err) || /History range changed|NOT_FOUND/i.test(String(err));
      if (!recoverable) {
        throw err;
      }
    }
  }

  const fetchLimit = pageSize < 100 ? pageSize + 1 : 100;
  const invokeRawList = async (query: { before?: string; beforeTs?: number }) => {
    const listOpts: Record<string, unknown> = { limit: fetchLimit, ...query };
    return runtime.controller.invoke(executorId, 'local-db:messages:list', [sessionId, listOpts]);
  };

  const fetchByTimestamp = async (): Promise<{
    messages: RawMessage[];
    hasMoreOlder: boolean;
    rejectedNewerThanCursor: boolean;
  }> => {
    if (beforeTs === undefined) {
      return { messages: [], hasMoreOlder: false, rejectedNewerThanCursor: false };
    }
    const inclusiveTs = beforeRowid !== undefined ? beforeTs + 1 : beforeTs;
    const runTsQuery = async (queryTs: number) => {
      const raw = await invokeRawList({ beforeTs: queryTs });
      const unwrapped = unwrapMessages(raw);
      const filtered = filterStrictlyOlderMessages(unwrapped, {
        beforeId,
        beforeTs,
        beforeRowid,
      });
      const effectiveMessages =
        filtered.messages.length > pageSize
          ? filtered.messages.slice(filtered.messages.length - pageSize)
          : filtered.messages;
      const trimmedByTransport = hasRemoteRowsTrimmed(raw);
      const hitFetchLimit = unwrapped.length >= fetchLimit;
      const hasMoreOlder =
        effectiveMessages.length > 0 &&
        (trimmedByTransport || filtered.messages.length > pageSize || hitFetchLimit);
      return {
        messages: effectiveMessages,
        hasMoreOlder,
        hitFetchLimit,
      };
    };

    let result = await runTsQuery(inclusiveTs);
    if (inclusiveTs !== beforeTs && result.messages.length === 0 && result.hitFetchLimit) {
      result = await runTsQuery(beforeTs);
    }
    return {
      messages: result.messages,
      hasMoreOlder: result.hasMoreOlder,
      rejectedNewerThanCursor: false,
    };
  };

  if (!beforeId) {
    return fetchByTimestamp();
  }

  const raw = await invokeRawList({ before: beforeId });
  const page = resolvePagedMessages(raw, pageSize, fetchLimit);
  const filtered = filterStrictlyOlderMessages(page.messages, {
    beforeId,
    beforeTs,
    beforeRowid,
  });

  if (beforeTs !== undefined && filtered.rejectedNewerThanCursor) {
    return fetchByTimestamp();
  }

  const effectiveMessages = filtered.messages;
  const effectiveHasMore =
    effectiveMessages.length === 0
      ? false
      : page.hasMoreOlder && !filtered.rejectedNewerThanCursor;

  return {
    messages: effectiveMessages,
    hasMoreOlder: effectiveHasMore,
    rejectedNewerThanCursor: filtered.rejectedNewerThanCursor,
  };
}

function scheduleOlderAnchorRevalidation(
  runtime: BrowserRuntimeContext,
  params: {
      scope: string;
      startGen: number;
      startHistoryGen: number;
      threadId: string;
      executorId: string;
      sessionId: string;
      beforeId: string;
      beforeTs?: number;
      beforeRowid?: number;
      pageSize: number;
      clearedAt: number | null;
      cachedMessages: RawMessage[];
      cachedHasMoreOlder: boolean;
    },
): void {
  const inflightKey = `${params.threadId}::${params.beforeId}`;
  if (runtime.inFlightOlderRevalidations.has(inflightKey)) return;
  runtime.inFlightOlderRevalidations.add(inflightKey);
  runtime.beginThreadOp(params.threadId);

  void runtime.runTrackedLeaderOp(() =>
    fetchOlderRemotePage(runtime, {
      executorId: params.executorId,
      sessionId: params.sessionId,
      beforeId: params.beforeId,
      beforeTs: params.beforeTs,
      beforeRowid: params.beforeRowid,
      pageSize: params.pageSize,
    }),
  )
    .then((remote) => {
      if (
        runtime.scopeGeneration !== params.startGen ||
        runtime.activeScope !== params.scope ||
        (runtime.threadHistoryGeneration.get(params.threadId) ?? 0) !== params.startHistoryGen ||
        remote.rejectedNewerThanCursor
      ) {
        return;
      }
      const remoteOldest = remote.messages[0];
      const remoteOldestTs = remoteOldest ? parseMessageTimestamp(remoteOldest.createdAt) : null;
      const remoteOldestRowid =
        remoteOldest && typeof remoteOldest.rowid === 'number' && Number.isFinite(remoteOldest.rowid)
          ? remoteOldest.rowid
          : null;
      const remoteIds = new Set<string>();
      for (const m of remote.messages) {
        if (m.id) remoteIds.add(m.id);
        if (m.clientId) remoteIds.add(m.clientId);
      }
      const coveredCached: RawMessage[] = [];
      const uncoveredCached: RawMessage[] = [];
      if (remote.hasMoreOlder && remoteOldestTs !== null) {
        for (const m of params.cachedMessages) {
          let covered = false;
          if ((m.id && remoteIds.has(m.id)) || (m.clientId && remoteIds.has(m.clientId))) {
            covered = true;
          } else {
            const ts = parseMessageTimestamp(m.createdAt);
            if (ts === null || ts > remoteOldestTs) {
              covered = true;
            } else if (
              ts === remoteOldestTs &&
              remoteOldestRowid !== null &&
              typeof m.rowid === 'number' &&
              Number.isFinite(m.rowid) &&
              m.rowid >= remoteOldestRowid
            ) {
              covered = true;
            }
          }
          if (covered) {
            coveredCached.push(m);
          } else {
            uncoveredCached.push(m);
          }
        }
      } else {
        coveredCached.push(...params.cachedMessages);
      }

      const splitAnchorId = remoteOldest?.id?.trim();
      const canSplitUncovered =
        uncoveredCached.length > 0 &&
        uncoveredCached.length < params.cachedMessages.length &&
        Boolean(splitAnchorId) &&
        splitAnchorId !== params.beforeId;

      markOlderAnchorValidated(runtime, params.threadId, {
        scope: params.scope,
        executorId: params.executorId,
        sessionId: params.sessionId,
        beforeId: params.beforeId,
        beforeTs: params.beforeTs,
        beforeRowid: params.beforeRowid,
        pageSize: params.pageSize,
        clearedAt: params.clearedAt,
        cachedMessages: canSplitUncovered
          ? remote.messages
          : [...uncoveredCached, ...remote.messages],
        cachedHasMoreOlder: canSplitUncovered
          ? remote.hasMoreOlder
          : uncoveredCached.length > 0
            ? params.cachedHasMoreOlder
            : remote.hasMoreOlder,
      });

      if (
        canSplitUncovered &&
        splitAnchorId &&
        !runtime.validatedOlderAnchors.get(params.threadId)?.has(splitAnchorId)
      ) {
        scheduleOlderAnchorRevalidation(runtime, {
          scope: params.scope,
          startGen: params.startGen,
          startHistoryGen: params.startHistoryGen,
          threadId: params.threadId,
          executorId: params.executorId,
          sessionId: params.sessionId,
          beforeId: splitAnchorId,
          beforeTs: remoteOldestTs ?? undefined,
          beforeRowid: remoteOldestRowid ?? undefined,
          pageSize: Math.min(Math.max(1, uncoveredCached.length), 100),
          clearedAt: params.clearedAt,
          cachedMessages: uncoveredCached,
          cachedHasMoreOlder: params.cachedHasMoreOlder,
        });
      }

      const coversAllCached = uncoveredCached.length === 0;
      const sameHasMore = !coversAllCached || remote.hasMoreOlder === params.cachedHasMoreOlder;
      const sameLength = remote.messages.length === coveredCached.length;
      const samePayload =
        sameHasMore &&
        sameLength &&
        remote.messages.every((m, idx) => {
          const prev = coveredCached[idx];
          return (
            prev !== undefined &&
            prev.id === m.id &&
            prev.clientId === m.clientId &&
            JSON.stringify(prev.content) === JSON.stringify(m.content)
          );
        });

      if (samePayload) return;

      if (uncoveredCached.length > 0 && splitAnchorId) {
        void runtime.localCache.putOlderThreadHistoryPage(params.scope, params.threadId, {
          anchorId: splitAnchorId,
          messages: uncoveredCached,
          reachedStart: !params.cachedHasMoreOlder,
          clearedAt: params.clearedAt,
        });
      }

      void runtime.localCache.putOlderThreadHistoryPage(params.scope, params.threadId, {
        anchorId: params.beforeId,
        messages: remote.messages,
        reachedStart: !remote.hasMoreOlder,
        clearedAt: params.clearedAt,
      });

      const previousIds = coveredCached
        .map((m) => m.id || m.clientId || '')
        .filter((id) => Boolean(id));

      const memHot = runtime.threadMessagesMemCache.get(params.threadId);
      if (memHot) {
        const appliedHot = applyRevalidatedOlderPage(unwrapMessages(memHot.messages), {
          anchorId: params.beforeId,
          previousIds,
          messages: remote.messages,
          hasMoreOlder: remote.hasMoreOlder,
        });
        if (appliedHot) {
          const updatedHot = boundThreadMessagesResponse(
            {
              ...memHot,
              messages: appliedHot.messages,
              hasMoreOlder: appliedHot.syncHasMoreOlder
                ? appliedHot.hasMoreOlder
                : memHot.hasMoreOlder,
            },
            DEFAULT_MAX_MESSAGES_PER_THREAD,
          );
          runtime.setMemThreadMessages(params.threadId, updatedHot);
          runtime.persistThreadMessagesIfChanged(
            params.scope,
            params.startGen,
            params.threadId,
            updatedHot,
          );
        }
      }

      runtime.inFlightOlderRevalidations.delete(inflightKey);
      runtime.emit({
        type: 'thread-history-revalidated',
        data: {
          threadId: params.threadId,
          anchorId: params.beforeId,
          previousIds,
          messages: remote.messages,
          hasMoreOlder: remote.hasMoreOlder,
        },
      });
    })
    .catch(() => {
      if (
        runtime.scopeGeneration === params.startGen &&
        runtime.activeScope === params.scope &&
        (runtime.threadHistoryGeneration.get(params.threadId) ?? 0) === params.startHistoryGen &&
        !runtime.validatedOlderAnchors.get(params.threadId)?.has(params.beforeId)
      ) {
        queuePendingOfflineRevalidation(runtime, params.threadId, {
          scope: params.scope,
          executorId: params.executorId,
          sessionId: params.sessionId,
          beforeId: params.beforeId,
          beforeTs: params.beforeTs,
          beforeRowid: params.beforeRowid,
          pageSize: params.pageSize,
          clearedAt: params.clearedAt,
          cachedMessages: params.cachedMessages,
          cachedHasMoreOlder: params.cachedHasMoreOlder,
        });
      }
    })
    .finally(() => {
      runtime.inFlightOlderRevalidations.delete(inflightKey);
      if (runtime.scopeGeneration === params.startGen) {
        runtime.endThreadOp(params.threadId);
      }
    });
}
