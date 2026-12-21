import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
} from 'react';
import type { UnsentInputMutation } from '@cindy/device-link';
import { isQueueEffectivelyPaused } from '@cindy/maker-shared/queue';
import { replayLivePlanRewrites } from './agentPlan';
import { api } from './api';
import {
  hasAnyCoordinatedPendingModelSwitchForThread,
  readLiveRuntimeAuthScope,
} from './components/thread/modelSwitchCoordinator';
import type { NaraSerializedAttachment } from './attachments';
import type { HistoryWorkReference } from './historyView';
import {
  extractSessionClearedAt,
  mergeFreshLatestPage,
  parseMessageTimestamp,
  unwrapMessages,
} from './messageOrder';
import type { BackgroundToolWaitStatus } from './backgroundToolWait';
import { normalizeModelSpeed } from './modelPickerPure';
import type { ModelRetryProgress } from './modelRetry';
import { resolveSessionPatchModelSwitchIntent } from './net/browserRuntime';
import { readRemotePush } from './net/remoteEvents';
import {
  extractSessionUsageFromRecord,
  sameSessionUsage,
  type ThreadSessionUsageSnapshot,
} from './net/threadLiveState';
import {
  READ_RECEIPT_DWELL_MS,
  READ_RECEIPT_TAIL_SLACK_PX,
  ReadReceiptGate,
  UNCONFIRMED_CLEAR_RECONCILE_MS,
} from './readReceipt';
import { INPUT_RETAINED_UNSENT_ERROR_CODE } from './runtimeErrorCodes';
import type { SlashCommandRange } from './slashCommands';
import {
  EMPTY_STREAMING,
  reconcileStreamingWithMessages,
  type StreamingState,
} from './streamingReconcile';
import { nextActivityCompletionToken } from './threadMarkRead';
import {
  createSharedThreadInputActions,
  dismissPendingInteraction,
  observeActivityReadReceipt,
  shouldOptimisticallyDropInteraction,
  ThreadSessionStore,
  type ThreadLiveTelemetrySource,
} from './threadSessionStore';
import type {
  AuthoritativeThreadModelRoute,
  AuthoritativeThreadModelState,
  PendingInteractionEntry,
  QueuedInputItem,
  RawMessage,
  SwitchThreadModelPayload,
  SwitchThreadModelResult,
  ThreadInputProjection,
  ThreadModelSwitchIntent,
  UnifiedThread,
} from './types';

type WorkerModelRouteField = 'model' | 'providerId' | 'agentDeviceId' | 'agentKind';
type WorkerModelStateField = WorkerModelRouteField | 'effort' | 'fastMode';
type WorkerModelFieldValue = string | boolean | null;
type WorkerModelRouteSnapshot = Record<WorkerModelRouteField, string | null>;
type WorkerModelStateSnapshot = Record<WorkerModelStateField, WorkerModelFieldValue>;

interface WorkerModelFieldOverride {
  value: WorkerModelFieldValue;
  propAtSet: WorkerModelFieldValue;
}

interface WorkerModelOverridesForThread {
  propRouteAtSet: WorkerModelRouteSnapshot;
  fields: Partial<Record<WorkerModelStateField, WorkerModelFieldOverride>>;
}

const WORKER_MODEL_ROUTE_FIELDS: readonly WorkerModelRouteField[] = [
  'model',
  'providerId',
  'agentDeviceId',
  'agentKind',
];

const WORKER_MODEL_STATE_FIELDS: readonly WorkerModelStateField[] = [
  'model',
  'providerId',
  'agentDeviceId',
  'agentKind',
  'effort',
  'fastMode',
];

function readTrimmedStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function readWorkerModelFieldValue(
  record: Record<string, unknown> | UnifiedThread | null | undefined,
  field: WorkerModelStateField,
): WorkerModelFieldValue {
  if (!record || typeof record !== 'object') {
    return field === 'fastMode' ? false : null;
  }
  const raw = (record as Record<string, unknown>)[field];
  return field === 'fastMode' ? normalizeModelSpeed(raw) : readTrimmedStringOrNull(raw);
}

function readWorkerModelStateSnapshot(record: UnifiedThread): WorkerModelStateSnapshot {
  return {
    model: readWorkerModelFieldValue(record, 'model'),
    providerId: readWorkerModelFieldValue(record, 'providerId'),
    agentDeviceId: readWorkerModelFieldValue(record, 'agentDeviceId'),
    agentKind: readWorkerModelFieldValue(record, 'agentKind'),
    effort: readWorkerModelFieldValue(record, 'effort'),
    fastMode: readWorkerModelFieldValue(record, 'fastMode'),
  };
}

function readWorkerModelRouteSnapshot(
  snapshot: WorkerModelStateSnapshot,
): WorkerModelRouteSnapshot {
  return {
    model: snapshot.model as string | null,
    providerId: snapshot.providerId as string | null,
    agentDeviceId: snapshot.agentDeviceId as string | null,
    agentKind: snapshot.agentKind as string | null,
  };
}

function sameWorkerModelRoute(
  a: WorkerModelRouteSnapshot,
  b: WorkerModelRouteSnapshot,
): boolean {
  return (
    a.model === b.model &&
    a.providerId === b.providerId &&
    a.agentDeviceId === b.agentDeviceId &&
    a.agentKind === b.agentKind
  );
}

function shouldKeepWorkerModelOverride(
  entry: WorkerModelFieldOverride,
  propValue: WorkerModelFieldValue,
): boolean {
  return propValue === entry.propAtSet && propValue !== entry.value;
}

function reconcileWorkerOverridesWithProp(
  current: WorkerModelOverridesForThread,
  propThread: UnifiedThread,
): WorkerModelOverridesForThread | null {
  const propSnapshot = readWorkerModelStateSnapshot(propThread);
  const propRoute = readWorkerModelRouteSnapshot(propSnapshot);
  const targetRoute: WorkerModelRouteSnapshot = {
    model:
      current.fields.model !== undefined
        ? (current.fields.model.value as string | null)
        : current.propRouteAtSet.model,
    providerId:
      current.fields.providerId !== undefined
        ? (current.fields.providerId.value as string | null)
        : current.propRouteAtSet.providerId,
    agentDeviceId:
      current.fields.agentDeviceId !== undefined
        ? (current.fields.agentDeviceId.value as string | null)
        : current.propRouteAtSet.agentDeviceId,
    agentKind:
      current.fields.agentKind !== undefined
        ? (current.fields.agentKind.value as string | null)
        : current.propRouteAtSet.agentKind,
  };
  if (
    !sameWorkerModelRoute(propRoute, current.propRouteAtSet) &&
    !sameWorkerModelRoute(propRoute, targetRoute)
  ) {
    return null;
  }
  const nextFields: Partial<Record<WorkerModelStateField, WorkerModelFieldOverride>> = {};
  let hasAny = false;
  for (const field of WORKER_MODEL_STATE_FIELDS) {
    const entry = current.fields[field];
    if (!entry) continue;
    if (!shouldKeepWorkerModelOverride(entry, propSnapshot[field])) continue;
    nextFields[field] = entry;
    hasAny = true;
  }
  if (!hasAny) return null;
  return {
    propRouteAtSet: propRoute,
    fields: nextFields,
  };
}

function sameWorkerModelOverrides(
  a: WorkerModelOverridesForThread,
  b: WorkerModelOverridesForThread,
): boolean {
  if (!sameWorkerModelRoute(a.propRouteAtSet, b.propRouteAtSet)) return false;
  for (const field of WORKER_MODEL_STATE_FIELDS) {
    const left = a.fields[field];
    const right = b.fields[field];
    if (left === right) continue;
    if (!left || !right) return false;
    if (left.value !== right.value || left.propAtSet !== right.propAtSet) return false;
  }
  return true;
}

export interface UseWorkerThreadSessionResult {
  workerThread: UnifiedThread | null;
  messages: RawMessage[];
  streaming: StreamingState;
  pendingInteractions: PendingInteractionEntry[];
  pendingInteractionsKnown: boolean;
  inputProjection: ThreadInputProjection | null;
  modelSwitchIntent: ThreadModelSwitchIntent | null;
  inTurn: boolean;
  modelRetry: ModelRetryProgress | null;
  backgroundToolWait: BackgroundToolWaitStatus | null;
  telemetrySource: ThreadLiveTelemetrySource;
  sessionUsage: ThreadSessionUsageSnapshot | null;
  awaitingTurnStart: boolean;
  loadingMessages: boolean;
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: (opts?: { beforeApply?: () => void }) => Promise<{
    loadedCount: number;
    hasMoreOlder: boolean;
    cacheExhaustedOffline?: boolean;
    failed?: boolean;
  }>;
  onLoadWorkDetails: (
    ref: HistoryWorkReference & { revision?: string },
    opts?: { signal?: AbortSignal; after?: string },
  ) => Promise<{ messages: RawMessage[]; complete: boolean; nextCursor?: string | null }>;
  workDetailsInvalidationRev: number;
  onTrimToRecentWindow: () => void;
  onRegisterScrollAnchorCapture: (capture: (() => void) | null) => void;
  onSend: (
    text: string,
    mode: 'send' | 'steer' | 'enqueue',
    attachments?: readonly NaraSerializedAttachment[],
    opts?: { clientId?: string; slashCommandRanges?: readonly SlashCommandRange[] },
  ) => Promise<void>;
  onAbort: () => Promise<void>;
  onResumeQueue: () => Promise<void>;
  onRetryInputError: (
    confirmedRecoveryClientId: string | null,
    expectedTailRecoveryId?: string,
  ) => Promise<void>;
  onClearInputError: (expectedTailRecoveryId?: string) => Promise<void>;
  onCancelAutoContinue: () => Promise<void>;
  onRemoveQueuedInput: (clientId: string) => Promise<void>;
  onMoveQueuedInput: (clientId: string, anchorId: string, direction: 'up' | 'down') => Promise<void>;
  onMutateUnsentInput: (mutation: UnsentInputMutation) => Promise<void>;
  onWithdrawQueuedInput: (
    threadId: string,
    clientId: string,
    opts?: { hadEditLock?: boolean },
  ) => Promise<{ removed: boolean; inputProjection: ThreadInputProjection | null }>;
  onGetQueuedInputReceipt: (
    threadId: string,
    clientId: string,
    opts?: { hadEditLock?: boolean; sinceTimestamp?: number },
  ) => Promise<{
    state: 'removed' | 'accepted' | 'pending' | 'unknown';
    inputProjection: ThreadInputProjection | null;
  }>;
  onSetQueuedInputEditLock: (
    threadId: string,
    clientId: string,
    locked: boolean,
  ) => Promise<ThreadInputProjection | null>;
  onSteerQueuedInput: (item: QueuedInputItem) => Promise<boolean>;
  onResolveInteraction: (requestId: string, decision: unknown) => Promise<void>;
  onSwitchModel: (
    threadId: string,
    payload: SwitchThreadModelPayload,
  ) => Promise<SwitchThreadModelResult>;
}

export function useWorkerThreadSession({
  workerThread,
  enabled,
  controllerOnline,
  covered = false,
  readReceiptGateRef: externalReadReceiptGateRef,
  onStaleReceipt,
  onToast,
}: {
  workerThread: UnifiedThread | null;
  enabled: boolean;
  controllerOnline: boolean;
  covered?: boolean;
  readReceiptGateRef?: MutableRefObject<ReadReceiptGate>;
  onStaleReceipt?: (executorId: string) => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}): UseWorkerThreadSessionResult {
  const threadId = enabled && workerThread ? workerThread.id : null;
  const workerNeedsAttention = Boolean(enabled && workerThread?.needsYou);
  const [store] = useState(() => new ThreadSessionStore(true));
  store.setTargetThreadIdSilently(threadId);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);

  const workerModelStateRevsByThreadRef = useRef<Map<string, Map<WorkerModelStateField, number>>>(
    new Map(),
  );
  const getWorkerModelStateRev = useCallback(
    (targetId: string, field: WorkerModelStateField) =>
      workerModelStateRevsByThreadRef.current.get(targetId)?.get(field) ?? 0,
    [],
  );
  const bumpWorkerModelStateRev = useCallback(
    (targetId: string, field: WorkerModelStateField) => {
      let fieldMap = workerModelStateRevsByThreadRef.current.get(targetId);
      if (!fieldMap) {
        fieldMap = new Map();
        workerModelStateRevsByThreadRef.current.set(targetId, fieldMap);
      }
      const next = (fieldMap.get(field) ?? 0) + 1;
      fieldMap.set(field, next);
      return next;
    },
    [],
  );

  const rawWorkerThreadRef = useRef<UnifiedThread | null>(workerThread);
  rawWorkerThreadRef.current = workerThread;
  const lastObservedPropByThreadRef = useRef<Map<string, WorkerModelStateSnapshot>>(new Map());
  if (workerThread) {
    const nextPropSnapshot = readWorkerModelStateSnapshot(workerThread);
    const prevPropSnapshot = lastObservedPropByThreadRef.current.get(workerThread.id);
    if (prevPropSnapshot) {
      const routeChanged = !sameWorkerModelRoute(
        readWorkerModelRouteSnapshot(prevPropSnapshot),
        readWorkerModelRouteSnapshot(nextPropSnapshot),
      );
      if (routeChanged) {
        for (const field of WORKER_MODEL_STATE_FIELDS) {
          bumpWorkerModelStateRev(workerThread.id, field);
        }
      } else {
        for (const field of WORKER_MODEL_STATE_FIELDS) {
          if (prevPropSnapshot[field] !== nextPropSnapshot[field]) {
            bumpWorkerModelStateRev(workerThread.id, field);
          }
        }
      }
    }
    lastObservedPropByThreadRef.current.set(workerThread.id, nextPropSnapshot);
  }

  const [reconciledModelOverrides, setReconciledModelOverrides] = useState<
    Record<string, WorkerModelOverridesForThread>
  >({});
  const applyWorkerModelOverrides = useCallback(
    (
      targetId: string,
      patch: AuthoritativeThreadModelState,
      opts?: { onlyIfExisting?: boolean; bumpStateRev?: boolean; fromFreshRead?: boolean },
    ) => {
      const presentFields = WORKER_MODEL_STATE_FIELDS.filter(
        (field) => field in patch && patch[field] !== undefined,
      );
      if (presentFields.length === 0) return;
      const isTrackedThread =
        rawWorkerThreadRef.current?.id === targetId ||
        lastObservedPropByThreadRef.current.has(targetId);
      if (opts?.onlyIfExisting && !isTrackedThread) return;
      if (opts?.bumpStateRev !== false) {
        for (const field of presentFields) {
          bumpWorkerModelStateRev(targetId, field);
        }
      }
      setReconciledModelOverrides((prev) => {
        const rawCurrent = prev[targetId];
        const currentPropThread =
          rawWorkerThreadRef.current?.id === targetId ? rawWorkerThreadRef.current : null;
        const current =
          rawCurrent && currentPropThread
            ? (reconcileWorkerOverridesWithProp(rawCurrent, currentPropThread) ?? undefined)
            : rawCurrent;
        if (opts?.onlyIfExisting && !current && !lastObservedPropByThreadRef.current.has(targetId)) {
          return prev;
        }
        const propBaseline = currentPropThread
          ? readWorkerModelStateSnapshot(currentPropThread)
          : lastObservedPropByThreadRef.current.get(targetId);
        const propRouteBaseline: WorkerModelRouteSnapshot = propBaseline
          ? readWorkerModelRouteSnapshot(propBaseline)
          : (current?.propRouteAtSet ?? {
              model: null,
              providerId: null,
              agentDeviceId: null,
              agentKind: null,
            });
        const nextFields: Partial<Record<WorkerModelStateField, WorkerModelFieldOverride>> = {
          ...(current?.fields ?? {}),
        };
        let changed = current !== rawCurrent;
        for (const field of presentFields) {
          const nextValue: WorkerModelFieldValue =
            field === 'fastMode'
              ? normalizeModelSpeed(patch.fastMode)
              : readTrimmedStringOrNull(patch[field]);
          const existing = current?.fields[field];
          const hasPropBaseline = propBaseline !== undefined;
          const propValue = hasPropBaseline ? propBaseline[field] : existing?.propAtSet;
          if (hasPropBaseline && nextValue === propValue) {
            if (existing) {
              delete nextFields[field];
              changed = true;
            }
            continue;
          }
          const basePropAtSet = opts?.fromFreshRead
            ? (propValue !== undefined ? propValue : field === 'fastMode' ? false : null)
            : (existing?.propAtSet ??
              (propValue !== undefined ? propValue : field === 'fastMode' ? false : null));
          if (!existing || existing.value !== nextValue || existing.propAtSet !== basePropAtSet) {
            nextFields[field] = {
              value: nextValue,
              propAtSet: basePropAtSet,
            };
            changed = true;
          }
        }
        const nextPropRouteAtSet = opts?.fromFreshRead
          ? propRouteBaseline
          : (current?.propRouteAtSet ?? propRouteBaseline);
        if (current && !sameWorkerModelRoute(current.propRouteAtSet, nextPropRouteAtSet)) {
          changed = true;
        }
        if (!changed) return prev;
        if (Object.keys(nextFields).length === 0) {
          if (!(targetId in prev)) return prev;
          const next = { ...prev };
          delete next[targetId];
          return next;
        }
        return {
          ...prev,
          [targetId]: {
            propRouteAtSet: nextPropRouteAtSet,
            fields: nextFields,
          },
        };
      });
    },
    [bumpWorkerModelStateRev],
  );
  const reconcileWorkerModelFromFreshSession = useCallback(
    (
      targetId: string,
      session: Record<string, unknown>,
      startStateRevs: Record<WorkerModelStateField, number>,
    ) => {
      if (session.status === 'deleted') return;
      const freshPatch: AuthoritativeThreadModelState = {};
      let hasAny = false;
      for (const field of WORKER_MODEL_STATE_FIELDS) {
        if (!(field in session) || session[field] === undefined) continue;
        if (getWorkerModelStateRev(targetId, field) !== startStateRevs[field]) continue;
        hasAny = true;
        if (field === 'fastMode') {
          freshPatch.fastMode = normalizeModelSpeed(session.fastMode);
        } else {
          freshPatch[field] = readTrimmedStringOrNull(session[field]);
        }
      }
      if (!hasAny) return;
      applyWorkerModelOverrides(targetId, freshPatch, {
        bumpStateRev: false,
        fromFreshRead: true,
      });
    },
    [applyWorkerModelOverrides, getWorkerModelStateRev],
  );
  useEffect(() => {
    if (!workerThread) return;
    const targetId = workerThread.id;
    setReconciledModelOverrides((prev) => {
      const current = prev[targetId];
      if (!current) return prev;
      const reconciled = reconcileWorkerOverridesWithProp(current, workerThread);
      if (reconciled === null) {
        const next = { ...prev };
        delete next[targetId];
        return next;
      }
      if (sameWorkerModelOverrides(current, reconciled)) {
        return prev;
      }
      return { ...prev, [targetId]: reconciled };
    });
  }, [workerThread]);
  const displayedWorkerThread = useMemo(() => {
    if (!workerThread) return null;
    const rawOverrides = reconciledModelOverrides[workerThread.id];
    if (!rawOverrides) return workerThread;
    const overrides = reconcileWorkerOverridesWithProp(rawOverrides, workerThread);
    if (!overrides) return workerThread;
    let merged: UnifiedThread | null = null;
    for (const field of WORKER_MODEL_STATE_FIELDS) {
      const entry = overrides.fields[field];
      if (!entry) continue;
      if (!merged) merged = { ...workerThread };
      if (field === 'fastMode') {
        merged.fastMode = entry.value as UnifiedThread['fastMode'];
      } else {
        merged[field] = entry.value as string | null;
      }
    }
    return merged ?? workerThread;
  }, [workerThread, reconciledModelOverrides]);
  const threadRef = useRef<UnifiedThread | null>(displayedWorkerThread);
  threadRef.current = displayedWorkerThread;
  const coveredRef = useRef(covered);
  const modelSwitchIntentsByThreadRef = useRef<Map<string, ThreadModelSwitchIntent | null>>(
    new Map(),
  );
  const modelIntentUpdateRevByThreadRef = useRef<Map<string, number>>(new Map());
  const modelIntentReadRevRef = useRef(0);
  const hostModelFieldsByThreadRef = useRef<
    Map<string, Map<WorkerModelRouteField, { rev: number; value: string | null }>>
  >(new Map());
  const hostModelFieldRevsByThreadRef = useRef<Map<string, Map<WorkerModelStateField, number>>>(
    new Map(),
  );
  const hostModelPatchRevByThreadRef = useRef<Map<string, number>>(new Map());
  const getWorkerModelFieldRev = useCallback(
    (targetId: string, field: WorkerModelStateField) =>
      hostModelFieldRevsByThreadRef.current.get(targetId)?.get(field) ?? 0,
    [],
  );
  const getWorkerThreadIntentRev = useCallback(
    (targetId: string) => modelIntentUpdateRevByThreadRef.current.get(targetId) ?? 0,
    [],
  );
  const bumpWorkerThreadIntentRev = useCallback((targetId: string) => {
    const next = (modelIntentUpdateRevByThreadRef.current.get(targetId) ?? 0) + 1;
    modelIntentUpdateRevByThreadRef.current.set(targetId, next);
    return next;
  }, []);
  const getWorkerModelPatchRev = useCallback(
    (targetId: string) => hostModelPatchRevByThreadRef.current.get(targetId) ?? 0,
    [],
  );
  coveredRef.current = covered;
  const loadSeqRef = useRef(0);
  const prevSubscribedIdRef = useRef<string | null>(null);
  const captureScrollAnchorRef = useRef<(() => void) | null>(null);
  const awaitingTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const activeThreadId = snapshot.threadId;
    if (!activeThreadId || !snapshot.streaming.settling) return;
    const fallbackTimer = window.setTimeout(() => {
      if (
        store.getTargetThreadId() === activeThreadId &&
        store.getSnapshot().streaming.settling
      ) {
        if ((store.historyLoadsInFlight.get(activeThreadId) ?? 0) > 0) {
          pendingHistoryRefreshRef.current = activeThreadId;
        } else {
          void loadMessagesRef.current?.(activeThreadId, {
            silent: true,
            reason: 'maker:settle-fallback',
          });
        }
      }
    }, 1200);
    const hardClearTimer = window.setTimeout(() => {
      if (
        store.getTargetThreadId() === activeThreadId &&
        store.getSnapshot().streaming.settling
      ) {
        store.updateStreaming((prev) => (prev.settling ? EMPTY_STREAMING : prev));
      }
    }, 3500);
    return () => {
      window.clearTimeout(fallbackTimer);
      window.clearTimeout(hardClearTimer);
    };
  }, [snapshot.threadId, snapshot.streaming.settling, store]);
  const localReadReceiptGateRef = useRef(new ReadReceiptGate());
  const readReceiptGateRef = externalReadReceiptGateRef ?? localReadReceiptGateRef;
  const onStaleReceiptRef = useRef(onStaleReceipt);
  onStaleReceiptRef.current = onStaleReceipt;
  const unconfirmedClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconciledUnconfirmedKeyRef = useRef<string | null>(null);
  const [readReceiptTick, setReadReceiptTick] = useState(0);
  const latestCompletionTokenRef = useRef<{
    threadId: string | null;
    token: string | null;
    propToken: string | null | undefined;
    propRunning: boolean;
    propUnread: boolean;
  }>({
    threadId: null,
    token: null,
    propToken: undefined,
    propRunning: false,
    propUnread: false,
  });
  const propCompletionToken = workerThread?.activityCompletionToken;
  const propRunning = Boolean(workerThread?.running);
  const propUnread = Boolean(workerThread?.unreadAttention);
  if (latestCompletionTokenRef.current.threadId !== threadId) {
    latestCompletionTokenRef.current = {
      threadId,
      token: propCompletionToken ?? null,
      propToken: propCompletionToken,
      propRunning,
      propUnread,
    };
    reconciledUnconfirmedKeyRef.current = null;
  } else {
    const tokenPropChanged = propCompletionToken !== latestCompletionTokenRef.current.propToken;
    const turnedRunning = propRunning && !latestCompletionTokenRef.current.propRunning;
    const clearedUnread = !propUnread && latestCompletionTokenRef.current.propUnread;
    if (tokenPropChanged || turnedRunning || clearedUnread) {
      latestCompletionTokenRef.current.propToken = propCompletionToken;
      latestCompletionTokenRef.current.propRunning = propRunning;
      latestCompletionTokenRef.current.propUnread = propUnread;
      latestCompletionTokenRef.current.token = propCompletionToken ?? null;
    } else {
      latestCompletionTokenRef.current.propRunning = propRunning;
      latestCompletionTokenRef.current.propUnread = propUnread;
    }
  }
  const pendingHistoryRefreshRef = useRef<string | null>(null);
  const loadMessagesRef = useRef<
    ((targetId: string, opts?: { silent?: boolean; forceReplace?: boolean; reason?: string }) => Promise<void>) | null
  >(null);

  const clearAwaitingTurnStart = useCallback(() => {
    if (awaitingTimerRef.current !== null) {
      window.clearTimeout(awaitingTimerRef.current);
      awaitingTimerRef.current = null;
    }
    store.patch({ awaitingTurnStart: false });
  }, [store]);

  const loadMessages = useCallback(
    async (targetId: string, opts?: { silent?: boolean; forceReplace?: boolean; reason?: string }) => {
      const seq = ++loadSeqRef.current;
      const revAtStart = store.liveRevision;
      const startedSettling = Boolean(store.getSnapshot().streaming.settling);
      const startStateRevs: Record<WorkerModelStateField, number> = {
        model: getWorkerModelStateRev(targetId, 'model'),
        providerId: getWorkerModelStateRev(targetId, 'providerId'),
        agentDeviceId: getWorkerModelStateRev(targetId, 'agentDeviceId'),
        agentKind: getWorkerModelStateRev(targetId, 'agentKind'),
        effort: getWorkerModelStateRev(targetId, 'effort'),
        fastMode: getWorkerModelStateRev(targetId, 'fastMode'),
      };
      if (pendingHistoryRefreshRef.current === targetId) {
        pendingHistoryRefreshRef.current = null;
      }
      store.batch(() => {
        store.beginHistoryLoad(targetId);
        if (!opts?.silent) {
          store.patch({ loadingMessages: true });
        }
      });
      try {
        const res = await api.getThreadMessages(targetId, 80);
        if (store.getTargetThreadId() !== targetId || loadSeqRef.current !== seq) return;
        if (
          res.sessionKnown !== false &&
          res.session &&
          typeof res.session === 'object' &&
          !Array.isArray(res.session)
        ) {
          reconcileWorkerModelFromFreshSession(
            targetId,
            res.session as Record<string, unknown>,
            startStateRevs,
          );
        }
        const fresh = replayLivePlanRewrites(
          unwrapMessages(res.messages),
          store.livePlanRewrites,
          targetId,
          revAtStart,
        );
        const prevClearedAt = store.clearedAt;
        const freshClearedAt = extractSessionClearedAt(res.session);
        store.clearedAt = freshClearedAt;
        const freshHasMore = Boolean(res.hasMoreOlder);
        const current = store.getSnapshot();
        let nextMessages = fresh;
        store.batch(() => {
          if (opts?.forceReplace) {
            store.patch({ messages: fresh, hasMoreOlder: freshHasMore });
          } else {
            const merged = mergeFreshLatestPage({
              prevMessages: current.messages,
              prevHasMoreOlder: current.hasMoreOlder,
              prevClearedAt,
              freshPage: fresh,
              freshHasMoreOlder: freshHasMore,
              freshClearedAt,
            });
            nextMessages = merged.messages;
            store.patch({ messages: merged.messages, hasMoreOlder: merged.hasMoreOlder });
          }
          store.markFreshHistory(targetId);
          const latestLiveForUsage = api.peekThreadLiveState(targetId);
          const prevWorkerUsage =
            current.sessionUsage?.threadId === targetId ? current.sessionUsage.usage : undefined;
          const nextWorkerUsage =
            latestLiveForUsage?.sessionUsage ??
            extractSessionUsageFromRecord(res.session, prevWorkerUsage) ??
            prevWorkerUsage ??
            null;
          if (
            nextWorkerUsage &&
            !(
              current.sessionUsage?.threadId === targetId &&
              sameSessionUsage(current.sessionUsage.usage, nextWorkerUsage)
            )
          ) {
            store.patch({ sessionUsage: { threadId: targetId, usage: nextWorkerUsage } });
          }
          if (store.liveRevision === revAtStart) {
            const latestLive = api.peekThreadLiveState(targetId);
            if (latestLive) {
              store.patch({
                inTurn: latestLive.inTurn,
                pendingInteractions: latestLive.pendingInteractions,
                pendingInteractionsKnown: true,
              });
              if (latestLive.inTurn) clearAwaitingTurnStart();
              if (latestLive.inputProjection) {
                store.applyInputProjection(targetId, latestLive.inputProjection);
              }
            } else {
              if (Array.isArray(res.pendingInteractions)) {
                store.patch({
                  pendingInteractions: res.pendingInteractions,
                  pendingInteractionsKnown: true,
                });
              }
              if (typeof res.inTurn === 'boolean') {
                store.patch({ inTurn: res.inTurn });
                if (res.inTurn) clearAwaitingTurnStart();
              }
            }
          }
          const preserveUnpersistedSettling =
            opts?.reason === 'maker:done' || opts?.reason === 'maker:status-idle';
          const isTerminalClearReason =
            opts?.reason === 'maker:settle-fallback' ||
            opts?.reason === 'maker:error' ||
            opts?.reason === 'maker:aborted';
          store.updateStreaming((prev) => {
            const latestInTurn = store.getSnapshot().inTurn;
            if (store.liveRevision === revAtStart) {
              return reconcileStreamingWithMessages(prev, nextMessages, latestInTurn, {
                preserveUnpersistedSettling,
              });
            }
            if (prev.settling && !latestInTurn) {
              return reconcileStreamingWithMessages(prev, nextMessages, false, {
                preserveUnpersistedSettling:
                  preserveUnpersistedSettling || (!startedSettling && !isTerminalClearReason),
              });
            }
            return reconcileStreamingWithMessages(prev, nextMessages, true);
          });
        });
        void api
          .getThreadInputProjection(targetId)
          .then((proj) => {
            if (store.getTargetThreadId() === targetId && store.liveRevision === revAtStart) {
              if (proj) {
                store.applyInputProjection(targetId, proj);
              } else if (!store.getSnapshot().inputProjection) {
                store.patch({ inputProjection: null });
              }
            }
          })
          .catch(() => undefined);
      } catch {
        undefined;
      } finally {
        let remaining = 0;
        store.batch(() => {
          remaining = store.endHistoryLoad(targetId);
          if (store.getTargetThreadId() === targetId && loadSeqRef.current === seq) {
            store.patch({ loadingMessages: false });
          }
        });
        if (remaining <= 0 && pendingHistoryRefreshRef.current === targetId) {
          const tabHidden =
            typeof document !== 'undefined' && document.visibilityState === 'hidden';
          if (!tabHidden && store.getTargetThreadId() === targetId) {
            pendingHistoryRefreshRef.current = null;
            void loadMessagesRef.current?.(targetId, { silent: true });
          }
        }
      }
    },
    [clearAwaitingTurnStart, getWorkerModelStateRev, reconcileWorkerModelFromFreshSession, store],
  );
  loadMessagesRef.current = loadMessages;

  const scheduleCoalescedHistoryRefresh = useCallback(
    (targetId: string) => {
      if (store.getTargetThreadId() !== targetId) return;
      const tabHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (tabHidden || (store.historyLoadsInFlight.get(targetId) ?? 0) > 0) {
        pendingHistoryRefreshRef.current = targetId;
        return;
      }
      void loadMessages(targetId, { silent: true });
    },
    [loadMessages, store],
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') return;
      const activeId = store.getTargetThreadId();
      if (!activeId || pendingHistoryRefreshRef.current !== activeId) return;
      if ((store.historyLoadsInFlight.get(activeId) ?? 0) > 0) return;
      pendingHistoryRefreshRef.current = null;
      void loadMessagesRef.current?.(activeId, { silent: true });
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [store]);

  const workerAvailable = Boolean(controllerOnline && workerThread?.executorOnline);

  useEffect(() => {
    pendingHistoryRefreshRef.current = null;
    if (!threadId) {
      store.clearedAt = null;
      store.batch(() => {
        clearAwaitingTurnStart();
        store.patch({
          threadId: null,
          freshHistoryThreadId: null,
          messages: [],
          streaming: EMPTY_STREAMING,
          pendingInteractions: [],
          pendingInteractionsKnown: true,
          inputProjection: null,
          modelSwitchIntent: null,
          inTurn: false,
          modelRetry: null,
          backgroundToolWait: null,
          liveGeneration: null,
          sessionUsage: null,
          loadingMessages: false,
          hasMoreOlder: false,
          loadingOlder: false,
        });
      });
      return;
    }

    const mem = api.peekCachedThreadMessages(threadId);
    const live = api.peekThreadLiveState(threadId);
    const initialMsgs = mem ? unwrapMessages(mem.messages) : [];
    store.clearedAt = extractSessionClearedAt(mem?.session);
    store.batch(() => {
      clearAwaitingTurnStart();
      store.patch({
        threadId,
        freshHistoryThreadId: null,
        messages: initialMsgs,
        hasMoreOlder: Boolean(mem?.hasMoreOlder),
        streaming: live?.streaming ?? EMPTY_STREAMING,
        pendingInteractions: live?.pendingInteractions ?? mem?.pendingInteractions ?? [],
        pendingInteractionsKnown: true,
        inputProjection: live?.inputProjection ?? null,
        inTurn: live?.inTurn ?? mem?.inTurn ?? Boolean(threadRef.current?.running),
        modelRetry: live?.modelRetry ? { threadId, progress: live.modelRetry } : null,
        backgroundToolWait: live?.backgroundToolWait
          ? { threadId, status: live.backgroundToolWait }
          : null,
        liveGeneration: live?.generation ? { threadId, generation: live.generation } : null,
        sessionUsage: (() => {
          const u = live?.sessionUsage ?? extractSessionUsageFromRecord(mem?.session);
          return u ? { threadId, usage: u } : null;
        })(),
        modelSwitchIntent: hasAnyCoordinatedPendingModelSwitchForThread(threadId)
          ? (modelSwitchIntentsByThreadRef.current.get(threadId) ?? null)
          : null,
      });
    });

    let cancelled = false;
    if (!mem) {
      void api.getCachedThreadMessages(threadId).then((cached) => {
        if (cancelled || store.getTargetThreadId() !== threadId || !cached) return;
        if (store.getSnapshot().messages.length === 0) {
          store.patch({
            messages: unwrapMessages(cached.messages),
            hasMoreOlder: Boolean(cached.hasMoreOlder),
          });
        }
      });
    }

    return () => {
      cancelled = true;
    };
  }, [threadId, clearAwaitingTurnStart, store]);

  useEffect(() => {
    const prevId = prevSubscribedIdRef.current;
    if (prevId && prevId !== threadId) {
      if (!hasAnyCoordinatedPendingModelSwitchForThread(prevId)) {
        modelSwitchIntentsByThreadRef.current.delete(prevId);
      }
      hostModelFieldsByThreadRef.current.delete(prevId);
    }
    if (!threadId) {
      if (prevId) {
        prevSubscribedIdRef.current = null;
        void api.unsubscribeThread(prevId).catch(() => undefined);
      }
      return;
    }
    if (!hasAnyCoordinatedPendingModelSwitchForThread(threadId)) {
      modelSwitchIntentsByThreadRef.current.delete(threadId);
    }

    let cancelled = false;
    prevSubscribedIdRef.current = threadId;
    if (workerAvailable) {
      void api
        .subscribeThread(threadId, prevId && prevId !== threadId ? prevId : null)
        .catch(() => undefined);
      void loadMessages(threadId, { silent: store.getSnapshot().messages.length > 0 });
      const startIntentReadRev = modelIntentReadRevRef.current;
      void api
        .getThreadModelSwitchIntent(threadId)
        .then((intent) => {
          if (
            !cancelled &&
            store.getTargetThreadId() === threadId &&
            modelIntentReadRevRef.current === startIntentReadRev
          ) {
            modelSwitchIntentsByThreadRef.current.set(threadId, intent);
            store.patch({ modelSwitchIntent: intent });
          }
        })
        .catch(() => undefined);
    } else if (prevId && prevId !== threadId) {
      void api.unsubscribeThread(prevId).catch(() => undefined);
    }

    return () => {
      cancelled = true;
    };
  }, [threadId, workerAvailable, loadMessages, store]);

  useEffect(() => {
    const onFocusOrVisible = () => {
      readReceiptGateRef.current.resetRetries();
      setReadReceiptTick((n) => n + 1);
    };
    window.addEventListener('focus', onFocusOrVisible);
    window.addEventListener('blur', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      window.removeEventListener('blur', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, []);

  useEffect(
    () => readReceiptGateRef.current.subscribe(() => setReadReceiptTick((n) => n + 1)),
    [readReceiptGateRef],
  );

  useEffect(
    () => () => {
      if (unconfirmedClearTimerRef.current !== null) {
        clearTimeout(unconfirmedClearTimerRef.current);
        unconfirmedClearTimerRef.current = null;
      }
      readReceiptGateRef.current.next({
        threadId: null,
        visible: false,
        focused: false,
        contentReady: false,
        needsAttention: false,
      });
    },
    [readReceiptGateRef],
  );

  const hasRenderedMessages = snapshot.messages.length > 0;
  const workerCompletionToken =
    (latestCompletionTokenRef.current.threadId === threadId
      ? latestCompletionTokenRef.current.token
      : null) ??
    workerThread?.activityCompletionToken ??
    null;
  useEffect(() => {
    const gate = readReceiptGateRef.current;
    const scroller = document.querySelector<HTMLElement>(
      '.nara-orca-worker-pane .nara-thread-scroll',
    );
    const isTailVisible = () =>
      !coveredRef.current &&
      scroller !== null &&
      scroller.clientHeight > 0 &&
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <=
        READ_RECEIPT_TAIL_SLACK_PX;
    const tailVisible = isTailVisible();
    const targetId = gate.next({
      threadId,
      visible: typeof document !== 'undefined' && document.visibilityState === 'visible',
      focused: typeof document !== 'undefined' && document.hasFocus(),
      contentReady:
        threadId !== null &&
        threadId === snapshot.freshHistoryThreadId &&
        hasRenderedMessages &&
        !snapshot.loadingMessages &&
        !store.historyLoadsInFlight.has(threadId) &&
        tailVisible,
      needsAttention: workerNeedsAttention,
      completionToken: workerCompletionToken,
    });
    if (!targetId) {
      const retryDelay = gate.pendingRetryDelay();
      const wakeTimer =
        retryDelay === null
          ? undefined
          : setTimeout(() => setReadReceiptTick((n) => n + 1), retryDelay);
      const watchScroll = Boolean(threadId && scroller && !tailVisible);
      const onScroll = () => {
        if (isTailVisible()) setReadReceiptTick((n) => n + 1);
      };
      if (watchScroll) scroller?.addEventListener('scroll', onScroll, { passive: true });
      return () => {
        clearTimeout(wakeTimer);
        if (watchScroll) scroller?.removeEventListener('scroll', onScroll);
      };
    }
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const dwellTimer = setTimeout(() => {
      if (!isTailVisible()) {
        setReadReceiptTick((n) => n + 1);
        return;
      }
      if (gate.isManualUnreadHeld(targetId)) return;
      gate.begin(targetId);
      const settle = (delivered: boolean) => {
        const retryDelay = gate.settle(targetId, delivered);
        if (retryDelay === 0) {
          gate.notify();
        } else if (retryDelay !== null) {
          retryTimer = setTimeout(() => gate.notify(), retryDelay);
        }
      };
      const stillReading = () =>
        gate.isCurrent(targetId) &&
        !gate.isManualUnreadHeld(targetId) &&
        document.visibilityState === 'visible' &&
        document.hasFocus() &&
        isTailVisible();
      const expectedCompletionToken =
        (latestCompletionTokenRef.current.threadId === targetId
          ? latestCompletionTokenRef.current.token
          : null) ??
        threadRef.current?.activityCompletionToken ??
        undefined;
      api.clearThreadAttention(targetId, stillReading, expectedCompletionToken).then(
        (result) => {
          const stillActiveVisit =
            gate.isCurrent(targetId) && store.getTargetThreadId() === targetId;
          if (result === 'stale-token') {
            if (stillActiveVisit && unconfirmedClearTimerRef.current !== null) {
              clearTimeout(unconfirmedClearTimerRef.current);
              unconfirmedClearTimerRef.current = null;
            }
            const refreshedToken =
              (latestCompletionTokenRef.current.threadId === targetId
                ? latestCompletionTokenRef.current.token
                : null) ??
              threadRef.current?.activityCompletionToken ??
              null;
            if (refreshedToken && refreshedToken !== (expectedCompletionToken ?? null)) {
              gate.settle(targetId, true);
              gate.observeResult(targetId, refreshedToken);
              gate.notify();
              return;
            }
            if (stillActiveVisit && threadRef.current?.executorId) {
              onStaleReceiptRef.current?.(threadRef.current.executorId);
            }
            settle(false);
            return;
          }
          settle(true);
          if (
            stillActiveVisit &&
            (result === 'unconfirmed' || (result === true && expectedCompletionToken))
          ) {
            const reconcileKey = `${targetId}\0${expectedCompletionToken ?? ''}`;
            if (reconciledUnconfirmedKeyRef.current !== reconcileKey) {
              if (unconfirmedClearTimerRef.current !== null) {
                clearTimeout(unconfirmedClearTimerRef.current);
              }
              unconfirmedClearTimerRef.current = setTimeout(() => {
                unconfirmedClearTimerRef.current = null;
                if (gate.isManualUnreadHeld(targetId)) return;
                if (store.getTargetThreadId() !== targetId) return;
                const currentToken =
                  (latestCompletionTokenRef.current.threadId === targetId
                    ? latestCompletionTokenRef.current.token
                    : null) ??
                  threadRef.current?.activityCompletionToken ??
                  null;
                if (
                  threadRef.current?.unreadAttention === true &&
                  currentToken === (expectedCompletionToken ?? null)
                ) {
                  reconciledUnconfirmedKeyRef.current = reconcileKey;
                  onStaleReceiptRef.current?.(threadRef.current.executorId);
                }
              }, UNCONFIRMED_CLEAR_RECONCILE_MS);
            }
          }
        },
        () => settle(false),
      );
    }, READ_RECEIPT_DWELL_MS);
    return () => {
      clearTimeout(dwellTimer);
      clearTimeout(retryTimer);
    };
  }, [
    threadId,
    workerNeedsAttention,
    workerCompletionToken,
    hasRenderedMessages,
    snapshot.loadingMessages,
    snapshot.historyLoadsRev,
    snapshot.freshHistoryThreadId,
    snapshot.freshHistoryRev,
    covered,
    readReceiptGateRef,
    readReceiptTick,
    store,
  ]);

  useEffect(() => {
    if (!threadId) return;
    if (readReceiptGateRef.current.observeAttention(threadId, workerNeedsAttention)) {
      setReadReceiptTick((n) => n + 1);
    }
  }, [threadId, workerNeedsAttention]);

  useEffect(() => {
    return () => {
      clearAwaitingTurnStart();
      modelSwitchIntentsByThreadRef.current.clear();
      hostModelFieldsByThreadRef.current.clear();
      const last = prevSubscribedIdRef.current;
      if (last) {
        prevSubscribedIdRef.current = null;
        void api.unsubscribeThread(last).catch(() => undefined);
      }
    };
  }, [clearAwaitingTurnStart]);

  useEffect(() => {
    return api.subscribeEvents((event) => {
      const activeId = store.getTargetThreadId();
      if (!activeId) return;

      if (event.type === 'tab-leadership' && event.data === 'leader') {
        void api.subscribeThread(activeId).catch(() => undefined);
        void loadMessages(activeId, { silent: true });
        return;
      }

      if (event.type === 'thread-live-generation-cleared') {
        store.clearLiveGenerationFor(event.data.threadIds);
        return;
      }

      if (event.type === 'thread-live-state') {
        store.applyLiveStateSnapshot(event.data, {
          setInteractionsKnown: true,
          onClearAwaitingTurnStart: clearAwaitingTurnStart,
        });
        return;
      }

      if (event.type === 'thread-history-revalidated') {
        store.applyHistoryRevalidation(event.data, () => captureScrollAnchorRef.current?.());
        return;
      }

      if (event.type !== 'remote-push') return;
      const push = readRemotePush(event.data);
      if (!push) return;
      if (push.kind === 'session-patched' && push.threadId && push.patch) {
        const patch = push.patch;
        let fieldRevs = hostModelFieldRevsByThreadRef.current.get(push.threadId);
        const pushedModelState: AuthoritativeThreadModelState = {};
        let hasPushedModelState = false;
        for (const field of WORKER_MODEL_STATE_FIELDS) {
          if (field in patch && patch[field] !== undefined) {
            if (!fieldRevs) {
              fieldRevs = new Map();
              hostModelFieldRevsByThreadRef.current.set(push.threadId, fieldRevs);
            }
            fieldRevs.set(field, (fieldRevs.get(field) ?? 0) + 1);
            hasPushedModelState = true;
            if (field === 'fastMode') {
              pushedModelState.fastMode = normalizeModelSpeed(patch.fastMode);
            } else {
              pushedModelState[field] = readTrimmedStringOrNull(patch[field]);
            }
          }
        }
        if (hasPushedModelState) {
          applyWorkerModelOverrides(push.threadId, pushedModelState, {
            onlyIfExisting: push.threadId !== store.getTargetThreadId(),
          });
        }
        const hasModelField = WORKER_MODEL_ROUTE_FIELDS.some(
          (field) => field in patch && patch[field] !== undefined,
        );
        if (hasModelField) {
          const nextRev = (hostModelPatchRevByThreadRef.current.get(push.threadId) ?? 0) + 1;
          hostModelPatchRevByThreadRef.current.set(push.threadId, nextRev);
          let fields = hostModelFieldsByThreadRef.current.get(push.threadId);
          if (!fields) {
            fields = new Map();
            hostModelFieldsByThreadRef.current.set(push.threadId, fields);
          }
          for (const field of WORKER_MODEL_ROUTE_FIELDS) {
            if (field in patch && patch[field] !== undefined) {
              fields.set(field, { rev: nextRev, value: readTrimmedStringOrNull(patch[field]) });
            }
          }
        }
        if (push.threadId !== store.getTargetThreadId()) {
          const intentUpdate = resolveSessionPatchModelSwitchIntent(patch);
          if (intentUpdate.present) {
            modelSwitchIntentsByThreadRef.current.set(push.threadId, intentUpdate.intent);
            bumpWorkerThreadIntentRev(push.threadId);
          }
        }
      }
      if (push.kind === 'interaction-request' && push.threadId === activeId) {
        const prev = latestCompletionTokenRef.current;
        latestCompletionTokenRef.current = {
          threadId: activeId,
          token: null,
          propToken: prev.threadId === activeId ? prev.propToken : undefined,
          propRunning: prev.threadId === activeId ? prev.propRunning : false,
          propUnread: prev.threadId === activeId ? prev.propUnread : false,
        };
      }
      store.applyRemotePush(push, {
          bumpInteractionLiveRev: true,
          bumpInputProjectionLiveRev: true,
          acceptActivityPhaseAliases: true,
          onModelSwitchIntent: (targetId, nextIntent) => {
            modelSwitchIntentsByThreadRef.current.set(targetId, nextIntent);
            bumpWorkerThreadIntentRev(targetId);
            modelIntentReadRevRef.current += 1;
            store.patch({ modelSwitchIntent: nextIntent });
          },
          onActivity: (targetId, info) => {
            if (targetId === store.getTargetThreadId()) {
              const prevToken =
                latestCompletionTokenRef.current.threadId === targetId
                  ? latestCompletionTokenRef.current.token
                  : null;
              const nextToken = nextActivityCompletionToken(
                prevToken,
                info.classified === 'interaction' ? 'needs-interaction' : info.classified,
                info.attention,
                info.completionToken,
              );
              if (nextToken !== undefined) {
                const prev = latestCompletionTokenRef.current;
                latestCompletionTokenRef.current = {
                  threadId: targetId,
                  token: nextToken,
                  propToken: prev.threadId === targetId ? prev.propToken : undefined,
                  propRunning: prev.threadId === targetId ? prev.propRunning : false,
                  propUnread: prev.threadId === targetId ? prev.propUnread : false,
                };
              }
            }
            if (
              observeActivityReadReceipt(
                readReceiptGateRef.current,
                targetId,
                info.classified,
                info.attention,
                info.completionToken,
              )
            ) {
              setReadReceiptTick((n) => n + 1);
            }
          },
          onReloadMessages: (targetId, reason, opts) => {
            void loadMessages(targetId, { ...opts, reason });
          },
          onScheduleCoalescedRefresh: (targetId) => {
            scheduleCoalescedHistoryRefresh(targetId);
          },
          onClearAwaitingTurnStart: clearAwaitingTurnStart,
        },
      );
    });
  }, [
    applyWorkerModelOverrides,
    bumpWorkerThreadIntentRev,
    loadMessages,
    scheduleCoalescedHistoryRefresh,
    clearAwaitingTurnStart,
    store,
  ]);

  const onLoadOlder = useCallback(
    async (opts?: { beforeApply?: () => void }) => {
      const activeId = store.getTargetThreadId();
      const current = store.getSnapshot();
      if (!activeId || current.loadingOlder || current.messages.length === 0) {
        return { loadedCount: 0, hasMoreOlder: current.hasMoreOlder };
      }
      const oldest = current.messages[0];
      if (!oldest) return { loadedCount: 0, hasMoreOlder: false };
      store.patch({ loadingOlder: true });
      try {
        const res = await api.loadOlderThreadMessages(activeId, {
          beforeId: oldest.id,
          beforeTs: parseMessageTimestamp(oldest.createdAt) ?? undefined,
          beforeRowid: typeof oldest.rowid === 'number' ? oldest.rowid : undefined,
          limit: 50,
          clearedAt: store.clearedAt,
        });
        if (store.getTargetThreadId() !== activeId) {
          return { loadedCount: 0, hasMoreOlder: false };
        }
        const olderRows = unwrapMessages(res.messages);
        if (olderRows.length > 0) {
          opts?.beforeApply?.();
          store.updateMessages((prev) => {
            const seen = new Set(prev.map((m) => m.id ?? m.clientId));
            const uniqueOlder = olderRows.filter((m) => !seen.has(m.id ?? m.clientId));
            return [...uniqueOlder, ...prev];
          });
        }
        store.patch({ hasMoreOlder: Boolean(res.hasMoreOlder) });
        return {
          loadedCount: olderRows.length,
          hasMoreOlder: Boolean(res.hasMoreOlder),
        };
      } catch {
        return { loadedCount: 0, hasMoreOlder: store.getSnapshot().hasMoreOlder, failed: true };
      } finally {
        store.patch({ loadingOlder: false });
      }
    },
    [store],
  );

  const onTrimToRecentWindow = useCallback(() => {
    store.trimMessages(120, 80);
  }, [store]);

  const onRegisterScrollAnchorCapture = useCallback((capture: (() => void) | null) => {
    captureScrollAnchorRef.current = capture;
  }, []);

  const sharedInputActions = useMemo(
    () =>
      createSharedThreadInputActions(
        () => store.getTargetThreadId(),
        store.applyInputProjection,
      ),
    [store],
  );

  const onSend = useCallback(
    async (
      text: string,
      mode: 'send' | 'steer' | 'enqueue',
      attachments?: readonly NaraSerializedAttachment[],
      opts?: { clientId?: string; slashCommandRanges?: readonly SlashCommandRange[] },
    ) => {
      const activeId = store.getTargetThreadId();
      if (!activeId) return;
      if (mode === 'send' && !store.getSnapshot().inTurn) {
        store.patch({ awaitingTurnStart: true });
        if (awaitingTimerRef.current !== null) window.clearTimeout(awaitingTimerRef.current);
        awaitingTimerRef.current = window.setTimeout(() => {
          store.patch({ awaitingTurnStart: false });
          awaitingTimerRef.current = null;
        }, 12_000);
      }
      try {
        const res = await api.sendMessage(activeId, text, mode, attachments ?? [], opts);
        if (res.inputProjection) {
          store.applyInputProjection(activeId, res.inputProjection);
        }
        const sameTarget = store.getTargetThreadId() === activeId;
        const current = sameTarget
          ? (store.getSnapshot().inputProjection ?? res.inputProjection ?? null)
          : (res.inputProjection ?? null);
        const rejectedOrPaused = Boolean(
          current && (isQueueEffectivelyPaused(current) || current.error),
        );
        if (sameTarget && rejectedOrPaused) {
          clearAwaitingTurnStart();
        } else if (
          sameTarget &&
          !rejectedOrPaused &&
          readReceiptGateRef.current.releaseManualUnreadHold(activeId, { oweIfAttention: true })
        ) {
          setReadReceiptTick((n) => n + 1);
        }
      } catch (err) {
        clearAwaitingTurnStart();
        if ((err as { code?: unknown } | null)?.code !== INPUT_RETAINED_UNSENT_ERROR_CODE) {
          onToast?.(err instanceof Error ? err.message : String(err), 'error');
        }
        throw err;
      }
    },
    [clearAwaitingTurnStart, onToast, store],
  );

  const onAbort = useCallback(async () => {
    const activeId = store.getTargetThreadId();
    if (!activeId) return;
    const res = await api.abortThread(activeId);
    store.batch(() => {
      clearAwaitingTurnStart();
      if (res.inputProjection) {
        store.applyInputProjection(activeId, res.inputProjection);
      }
    });
  }, [clearAwaitingTurnStart, store]);

  const onResumeQueue = useCallback(async () => {
    const activeId = store.getTargetThreadId();
    if (!activeId) return;
    const proj = await api.resumeThreadQueue(activeId);
    if (proj) store.applyInputProjection(activeId, proj);
  }, [store]);

  const onRetryInputError = useCallback(
    async (confirmedRecoveryClientId: string | null, expectedTailRecoveryId?: string) => {
      const activeId = store.getTargetThreadId();
      if (!activeId) return;
      const proj = await api.retryThreadInputError(
        activeId,
        confirmedRecoveryClientId,
        expectedTailRecoveryId,
      );
      if (proj) store.applyInputProjection(activeId, proj);
    },
    [store],
  );

  const onResolveInteraction = useCallback(
    async (requestId: string, decision: unknown) => {
      const th = threadRef.current;
      if (!th) return;
      await api.resolveInteraction(th.executorId, requestId, decision);
      if (shouldOptimisticallyDropInteraction(decision)) {
        store.updatePendingInteractions((prev) => dismissPendingInteraction(prev, requestId));
      }
    },
    [store],
  );

  const onLoadWorkDetails = useCallback(
    async (
      ref: HistoryWorkReference & { revision?: string },
      opts?: { signal?: AbortSignal; after?: string },
    ): Promise<{ messages: RawMessage[]; complete: boolean; nextCursor?: string | null }> => {
      const activeId = store.getTargetThreadId();
      if (!activeId) return { messages: [], complete: true, nextCursor: null };
      return api.loadThreadWorkDetails(activeId, ref, opts);
    },
    [store],
  );

  const onSwitchModel = useCallback(
    async (
      targetThreadId: string,
      payload: SwitchThreadModelPayload,
    ): Promise<SwitchThreadModelResult> => {
      let pendingIntent: ThreadModelSwitchIntent | null;
      if (store.getTargetThreadId() === targetThreadId) {
        pendingIntent =
          store.getSnapshot().modelSwitchIntent ??
          modelSwitchIntentsByThreadRef.current.get(targetThreadId) ??
          null;
      } else {
        const startAuthScope = readLiveRuntimeAuthScope();
        const preIntentRev = getWorkerThreadIntentRev(targetThreadId);
        const fallbackIntent = modelSwitchIntentsByThreadRef.current.get(targetThreadId) ?? null;
        try {
          const refreshedIntent = await api.getThreadModelSwitchIntent(targetThreadId);
          pendingIntent =
            getWorkerThreadIntentRev(targetThreadId) === preIntentRev
              ? refreshedIntent
              : modelSwitchIntentsByThreadRef.current.has(targetThreadId)
                ? (modelSwitchIntentsByThreadRef.current.get(targetThreadId) ?? null)
                : refreshedIntent;
        } catch (err) {
          if ((err as { code?: unknown } | null)?.code === 'ACCOUNT_SCOPE_CHANGED') {
            return {
              deferred: false,
              superseded: false,
              kind: 'noop',
              intent: null,
            };
          }
          pendingIntent =
            getWorkerThreadIntentRev(targetThreadId) === preIntentRev
              ? fallbackIntent
              : modelSwitchIntentsByThreadRef.current.has(targetThreadId)
                ? (modelSwitchIntentsByThreadRef.current.get(targetThreadId) ?? null)
                : fallbackIntent;
        }
        if (readLiveRuntimeAuthScope() !== startAuthScope) {
          return {
            deferred: false,
            superseded: false,
            kind: 'noop',
            intent: null,
          };
        }
      }
      const isActiveAtStart = store.getTargetThreadId() === targetThreadId;
      const startModelPatchRev = getWorkerModelPatchRev(targetThreadId);
      const startFieldRevs = {
        model: getWorkerModelFieldRev(targetThreadId, 'model'),
        providerId: getWorkerModelFieldRev(targetThreadId, 'providerId'),
        agentDeviceId: getWorkerModelFieldRev(targetThreadId, 'agentDeviceId'),
        agentKind: getWorkerModelFieldRev(targetThreadId, 'agentKind'),
        effort: getWorkerModelFieldRev(targetThreadId, 'effort'),
        fastMode: getWorkerModelFieldRev(targetThreadId, 'fastMode'),
      };
      const startStateRevs = {
        model: getWorkerModelStateRev(targetThreadId, 'model'),
        providerId: getWorkerModelStateRev(targetThreadId, 'providerId'),
        agentDeviceId: getWorkerModelStateRev(targetThreadId, 'agentDeviceId'),
        agentKind: getWorkerModelStateRev(targetThreadId, 'agentKind'),
        effort: getWorkerModelStateRev(targetThreadId, 'effort'),
        fastMode: getWorkerModelStateRev(targetThreadId, 'fastMode'),
      };
      const startThreadIntentRev = bumpWorkerThreadIntentRev(targetThreadId);
      if (isActiveAtStart) {
        modelIntentReadRevRef.current += 1;
      }
      const res = await api.switchThreadModel(targetThreadId, payload, {
        pendingIntent,
      });
      const activeTarget = store.getTargetThreadId() === targetThreadId;
      const newerIntentForTarget =
        getWorkerThreadIntentRev(targetThreadId) !== startThreadIntentRev;
      const latestThread = threadRef.current?.id === targetThreadId ? threadRef.current : null;
      const localModelPatchChanged = getWorkerModelPatchRev(targetThreadId) !== startModelPatchRev;
      const isFieldUnchangedSinceStart = (field: WorkerModelStateField): boolean =>
        getWorkerModelFieldRev(targetThreadId, field) === startFieldRevs[field] &&
        getWorkerModelStateRev(targetThreadId, field) === startStateRevs[field];
      const localRouteStateChanged =
        localModelPatchChanged ||
        WORKER_MODEL_ROUTE_FIELDS.some(
          (field) => getWorkerModelStateRev(targetThreadId, field) !== startStateRevs[field],
        );
      const patchedFields = hostModelFieldsByThreadRef.current.get(targetThreadId);
      const readPatchedField = (
        field: WorkerModelRouteField,
      ): { present: boolean; value: string | null } => {
        const entry = patchedFields?.get(field);
        if (entry && entry.rev > startModelPatchRev) {
          return { present: true, value: entry.value };
        }
        return { present: false, value: null };
      };
      const readPatchedAuthoritativeRoute = (): AuthoritativeThreadModelRoute => {
        const readRouteField = (field: WorkerModelRouteField): string | null => {
          const patched = readPatchedField(field);
          if (patched.present) return patched.value;
          if (res.authoritativeRoute && res.authoritativeRoute[field] !== undefined) {
            return res.authoritativeRoute[field] ?? null;
          }
          return latestThread?.[field] ?? null;
        };
        return {
          model: readRouteField('model'),
          providerId: readRouteField('providerId'),
          agentDeviceId: readRouteField('agentDeviceId'),
          agentKind: readRouteField('agentKind'),
        };
      };
      const filterUnchangedAuthoritativeState = (
        state: AuthoritativeThreadModelState,
      ): AuthoritativeThreadModelState | undefined => {
        const filtered: AuthoritativeThreadModelState = {};
        let hasAny = false;
        for (const field of WORKER_MODEL_STATE_FIELDS) {
          if (!(field in state) || state[field] === undefined) continue;
          if (!isFieldUnchangedSinceStart(field)) {
            continue;
          }
          hasAny = true;
          if (field === 'fastMode') {
            filtered.fastMode = state.fastMode;
          } else {
            filtered[field] = state[field];
          }
        }
        return hasAny ? filtered : undefined;
      };
      const sanitizedRes = res.authoritativeState
        ? {
            ...res,
            authoritativeState: filterUnchangedAuthoritativeState(res.authoritativeState),
          }
        : res;
      if (sanitizedRes.superseded) {
        if (sanitizedRes.intentReconciled && !newerIntentForTarget) {
          modelSwitchIntentsByThreadRef.current.set(targetThreadId, sanitizedRes.intent ?? null);
          if (activeTarget) {
            modelIntentReadRevRef.current += 1;
            store.patch({ modelSwitchIntent: sanitizedRes.intent ?? null });
          }
        }
        if (sanitizedRes.authoritativeState) {
          applyWorkerModelOverrides(targetThreadId, sanitizedRes.authoritativeState);
        }
        if (localModelPatchChanged) {
          return {
            ...sanitizedRes,
            hostPatchedDuringSwitch: true,
            authoritativeRoute: readPatchedAuthoritativeRoute(),
          };
        }
        return sanitizedRes;
      }
      if (!newerIntentForTarget) {
        modelSwitchIntentsByThreadRef.current.set(targetThreadId, sanitizedRes.intent ?? null);
        if (activeTarget) {
          modelIntentReadRevRef.current += 1;
          store.patch({ modelSwitchIntent: sanitizedRes.intent ?? null });
        }
      }
      if (!sanitizedRes.deferred && sanitizedRes.kind !== 'noop') {
        if (sanitizedRes.authoritativeState) {
          applyWorkerModelOverrides(targetThreadId, sanitizedRes.authoritativeState);
        } else if (!res.authoritativeState && sanitizedRes.hostPatchedDuringSwitch !== true) {
          const isModelOrAgent =
            sanitizedRes.kind === 'set-model' || sanitizedRes.kind === 'switch-agent';
          const fallbackPatch: AuthoritativeThreadModelState =
            sanitizedRes.kind === 'set-effort'
              ? isFieldUnchangedSinceStart('effort')
                ? { effort: payload.effort ?? null }
                : {}
              : sanitizedRes.kind === 'set-fast-mode'
                ? isFieldUnchangedSinceStart('fastMode')
                  ? { fastMode: payload.fastMode ?? false }
                  : {}
                : isModelOrAgent && !localRouteStateChanged
                  ? {
                      agentKind:
                        payload.targetAgentKind === 'claude-code' ? 'cc' : payload.targetAgentKind,
                      model: payload.model,
                      providerId: payload.providerId ?? null,
                      ...(sanitizedRes.kind === 'switch-agent' && payload.agentDeviceId !== undefined
                        ? { agentDeviceId: payload.agentDeviceId }
                        : {}),
                      ...(isFieldUnchangedSinceStart('effort')
                        ? { effort: payload.effort ?? null }
                        : {}),
                      ...(isFieldUnchangedSinceStart('fastMode')
                        ? { fastMode: payload.fastMode ?? false }
                        : {}),
                    }
                  : {};
          applyWorkerModelOverrides(targetThreadId, fallbackPatch);
        }
      }
      const resolveFallbackAgentDeviceId = (): string | null => {
        const patchedDevice = readPatchedField('agentDeviceId');
        if (patchedDevice.present) return patchedDevice.value;
        if (sanitizedRes.authoritativeRoute?.agentDeviceId !== undefined) {
          return sanitizedRes.authoritativeRoute.agentDeviceId ?? null;
        }
        return latestThread?.agentDeviceId ?? null;
      };
      const isModelOrAgentSwitch =
        sanitizedRes.kind === 'set-model' || sanitizedRes.kind === 'switch-agent';
      if (isModelOrAgentSwitch && newerIntentForTarget) {
        const latestIntent =
          (activeTarget ? store.getSnapshot().modelSwitchIntent : null) ??
          (modelSwitchIntentsByThreadRef.current.has(targetThreadId)
            ? (modelSwitchIntentsByThreadRef.current.get(targetThreadId) ?? null)
            : null);
        if (latestIntent?.preparation === 'failed') {
          return { ...sanitizedRes, superseded: true, intent: latestIntent };
        }
        if (latestIntent) {
          return {
            ...sanitizedRes,
            hostPatchedDuringSwitch: true,
            authoritativeRoute: {
              model: latestIntent.model,
              providerId: latestIntent.providerId ?? null,
              agentDeviceId:
                latestIntent.agentDeviceId !== undefined
                  ? latestIntent.agentDeviceId
                  : resolveFallbackAgentDeviceId(),
              agentKind: latestIntent.targetAgentKind,
            },
          };
        }
        if (sanitizedRes.deferred) {
          const authoritativeRoute = localModelPatchChanged
            ? readPatchedAuthoritativeRoute()
            : sanitizedRes.authoritativeRoute;
          return {
            ...sanitizedRes,
            hostPatchedDuringSwitch: true,
            ...(authoritativeRoute ? { authoritativeRoute } : {}),
          };
        }
      }
      if (sanitizedRes.deferred && isModelOrAgentSwitch) {
        if (
          sanitizedRes.hostPatchedDuringSwitch &&
          sanitizedRes.intent &&
          sanitizedRes.intent.preparation !== 'failed'
        ) {
          return {
            ...sanitizedRes,
            authoritativeRoute: {
              model: sanitizedRes.intent.model,
              providerId: sanitizedRes.intent.providerId ?? null,
              agentDeviceId:
                sanitizedRes.intent.agentDeviceId !== undefined
                  ? sanitizedRes.intent.agentDeviceId
                  : resolveFallbackAgentDeviceId(),
              agentKind: sanitizedRes.intent.targetAgentKind,
            },
          };
        }
        return sanitizedRes;
      }
      if (isModelOrAgentSwitch && localModelPatchChanged) {
        return {
          ...sanitizedRes,
          hostPatchedDuringSwitch: true,
          authoritativeRoute: readPatchedAuthoritativeRoute(),
        };
      }
      return sanitizedRes;
    },
    [
      applyWorkerModelOverrides,
      bumpWorkerThreadIntentRev,
      getWorkerModelFieldRev,
      getWorkerModelPatchRev,
      getWorkerModelStateRev,
      getWorkerThreadIntentRev,
      store,
    ],
  );

  const snapshotMatchesThread = Boolean(threadId && snapshot.threadId === threadId);

  return {
    workerThread: displayedWorkerThread,
    messages: snapshot.messages,
    streaming: snapshot.streaming,
    pendingInteractions: snapshot.pendingInteractions,
    pendingInteractionsKnown: snapshot.pendingInteractionsKnown,
    inputProjection: snapshotMatchesThread ? snapshot.inputProjection : null,
    modelSwitchIntent: snapshotMatchesThread ? snapshot.modelSwitchIntent : null,
    inTurn: snapshot.inTurn,
    modelRetry: snapshot.modelRetry?.progress ?? null,
    backgroundToolWait:
      snapshotMatchesThread && snapshot.backgroundToolWait?.threadId === threadId
        ? snapshot.backgroundToolWait.status
        : null,
    telemetrySource: store.telemetrySource,
    sessionUsage:
      snapshotMatchesThread && snapshot.sessionUsage?.threadId === threadId
        ? snapshot.sessionUsage.usage
        : null,
    awaitingTurnStart: snapshot.awaitingTurnStart,
    loadingMessages: snapshot.loadingMessages,
    hasMoreOlder: snapshot.hasMoreOlder,
    loadingOlder: snapshot.loadingOlder,
    onLoadOlder,
    onLoadWorkDetails,
    workDetailsInvalidationRev: snapshot.workDetailsInvalidationRev,
    onTrimToRecentWindow,
    onRegisterScrollAnchorCapture,
    onSend,
    onAbort,
    onResumeQueue,
    onRetryInputError,
    onClearInputError: sharedInputActions.onClearInputError,
    onCancelAutoContinue: sharedInputActions.onCancelAutoContinue,
    onRemoveQueuedInput: sharedInputActions.onRemoveQueuedInput,
    onMoveQueuedInput: sharedInputActions.onMoveQueuedInput,
    onMutateUnsentInput: sharedInputActions.onMutateUnsentInputSimple,
    onWithdrawQueuedInput: sharedInputActions.onWithdrawQueuedInput,
    onGetQueuedInputReceipt: sharedInputActions.onGetQueuedInputReceipt,
    onSetQueuedInputEditLock: sharedInputActions.onSetQueuedInputEditLock,
    onSteerQueuedInput: sharedInputActions.onSteerQueuedInput,
    onResolveInteraction,
    onSwitchModel,
  };
}
