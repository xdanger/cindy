import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { api } from '../../api';
import { KeyedSerialQueue } from '../../asyncPrimitives';
import type { MessageKey } from '../../i18n';
import {
  resolveCachedModelDisplay,
  subscribeModelNameCache,
} from '../../modelNameCache';
import {
  filterCatalogForThread,
  formatFallbackModelDisplay,
  isPluginEngineProviderId,
  matchThreadModelSelection,
  normalizeAgentDeviceId,
  normalizeAgentKindToHarness,
  resolveSelectedModel,
  type FallbackModelDisplay,
  type ModelPickerCatalog,
  type ModelPickerSources,
  type ModelSelectionState,
  type ThreadModelRoute,
} from '../../modelPicker';
import {
  getSupportedPermissionModes,
  normalizeStoredPermissionMode,
  shouldShowPermissionMenu,
  type DefaultPermissionMode,
  type SharedPermissionMode,
} from '../../permissionMode';
import { CONTEXT_WINDOW_CONFIRMATION_ERROR_CODE } from '../../runtimeErrorCodes';
import type {
  AuthoritativeThreadModelRoute,
  SwitchThreadModelPayload,
  SwitchThreadModelResult,
  ThreadModelSwitchIntent,
  UnifiedThread,
} from '../../types';
import type { SafetyRefusalModelRoute } from '../../safetyRefusalModel';
import { useRunnerModelCatalog } from '../../useRunnerModelCatalog';
import { useRecordRunnerModelNames } from '../useRecordRunnerModelNames';
import { formatErrorMessage } from './types';

interface QueuedPermissionSwitch {
  executorId: string;
  workingDirForPref?: string;
  mode: SharedPermissionMode;
}

interface QueuedModelSwitch {
  executorId: string;
  workingDirForModel?: string;
  selection: ModelSelectionState;
  catalog: ModelPickerCatalog;
}

export type ModelSwitchSettleOutcome = 'succeeded' | 'option' | 'noop' | 'failed';

export interface ModelSwitchSucceededMeta {
  hostPatchedDuringSwitch?: boolean;
  deferred?: boolean;
  route?: SafetyRefusalModelRoute;
  authoritativeRoute?: AuthoritativeThreadModelRoute;
  catalogSources?: ModelPickerSources;
}

export interface UseThreadModelSwitchQueueParams {
  accountScope: string;
  activeThread: UnifiedThread;
  activeThreadIdRef: MutableRefObject<string>;
  mountedRef: MutableRefObject<boolean>;
  acceptsInput: boolean;
  creationPending: boolean;
  covered: boolean;
  isChatTabActive: boolean;
  defaultPermissionMode: DefaultPermissionMode;
  modelSwitchIntent: ThreadModelSwitchIntent | null;
  onSwitchModel?: (
    threadId: string,
    payload: SwitchThreadModelPayload,
  ) => Promise<SwitchThreadModelResult>;
  onModelSwitchSucceeded?: (
    threadId: string,
    modelId: string,
    meta?: ModelSwitchSucceededMeta,
  ) => void;
  onModelSwitchSettled?: (
    threadId: string,
    outcome: ModelSwitchSettleOutcome,
    modelId?: string,
    route?: SafetyRefusalModelRoute,
    catalogSources?: ModelPickerSources,
  ) => void;
  onSetPermissionMode?: (threadId: string, mode: SharedPermissionMode) => Promise<void>;
  setSendError: Dispatch<SetStateAction<string | null>>;
  tRef: MutableRefObject<(key: MessageKey) => string>;
}

function isLocalUserThread(thread: UnifiedThread): boolean {
  return (
    !thread.remoteHostId &&
    !thread.isBuddyThread &&
    !thread.isAutomationThread &&
    thread.orcaRole !== 'worker' &&
    thread.source?.trim().toLowerCase() !== 'bot'
  );
}

function setThreadFlag(
  setter: Dispatch<SetStateAction<ReadonlySet<string>>>,
  threadId: string,
  present: boolean,
): void {
  setter((prev) => {
    if (prev.has(threadId) === present) return prev;
    const next = new Set(prev);
    if (present) next.add(threadId);
    else next.delete(threadId);
    return next;
  });
}

function deleteThreadEntry<T>(
  setter: Dispatch<SetStateAction<Record<string, T>>>,
  threadId: string,
): void {
  setter((prev) => {
    if (!(threadId in prev)) return prev;
    const next = { ...prev };
    delete next[threadId];
    return next;
  });
}

function resolveComposerWorkingDir(
  thread: UnifiedThread,
  preferProjectDir: boolean,
): string | undefined {
  if (!isLocalUserThread(thread)) return undefined;
  if (thread.workspaceKind === 'dialogue') return '';
  return preferProjectDir
    ? (thread.projectDir ?? thread.workingDir ?? '')
    : (thread.workingDir ?? thread.projectDir ?? '');
}

export function useThreadModelSwitchQueue({
  accountScope,
  activeThread,
  activeThreadIdRef,
  mountedRef,
  acceptsInput,
  creationPending,
  covered,
  isChatTabActive,
  defaultPermissionMode,
  modelSwitchIntent,
  onSwitchModel,
  onModelSwitchSucceeded,
  onModelSwitchSettled,
  onSetPermissionMode,
  setSendError,
  tRef,
}: UseThreadModelSwitchQueueParams) {
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [permissionPickerOpen, setPermissionPickerOpen] = useState(false);
  const [switchingPermissionThreads, setSwitchingPermissionThreads] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [optimisticPermissionByThread, setOptimisticPermissionByThread] = useState<
    Record<string, SharedPermissionMode>
  >({});
  const [switchQueue] = useState(() => new KeyedSerialQueue<string>());
  const inFlightPermissionSwitchThreadsRef = useRef<Set<string>>(new Set());
  const queuedPermissionSwitchesRef = useRef<Map<string, QueuedPermissionSwitch>>(new Map());
  const onSetPermissionModeRef = useRef(onSetPermissionMode);
  onSetPermissionModeRef.current = onSetPermissionMode;

  const [switchingModelThreads, setSwitchingModelThreads] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [optimisticModelByThread, setOptimisticModelByThread] = useState<
    Record<string, ModelSelectionState>
  >({});
  const inFlightModelSwitchThreadsRef = useRef<Set<string>>(new Set());
  const queuedModelSwitchesRef = useRef<Map<string, QueuedModelSwitch>>(new Map());
  const onSwitchModelRef = useRef(onSwitchModel);
  onSwitchModelRef.current = onSwitchModel;
  const onModelSwitchSucceededRef = useRef(onModelSwitchSucceeded);
  onModelSwitchSucceededRef.current = onModelSwitchSucceeded;
  const onModelSwitchSettledRef = useRef(onModelSwitchSettled);
  onModelSwitchSettledRef.current = onModelSwitchSettled;

  const isReviewThread = activeThread.source === 'review';
  const isSshCodexThread =
    Boolean(activeThread.remoteHostId) &&
    normalizeAgentKindToHarness(activeThread.agentKind) === 'codex';
  const switchingModel = switchingModelThreads.has(activeThread.id);
  const switchingPermission = switchingPermissionThreads.has(activeThread.id);
  const canSwitchModel =
    Boolean(onSwitchModel) &&
    acceptsInput &&
    !creationPending &&
    !isReviewThread &&
    !isSshCodexThread &&
    !switchingPermission;
  const canSwitchPermission =
    Boolean(onSetPermissionMode) &&
    acceptsInput &&
    !creationPending &&
    !isReviewThread &&
    !switchingModel &&
    !modelSwitchIntent;
  const rawCommittedPermissionMode = useMemo(
    () => normalizeStoredPermissionMode(activeThread.permissionMode),
    [activeThread.permissionMode],
  );
  const optimisticPermissionMode = optimisticPermissionByThread[activeThread.id] ?? null;
  const displayedPermissionMode: SharedPermissionMode =
    optimisticPermissionMode ?? rawCommittedPermissionMode ?? 'ask';
  const showPermissionMenu =
    shouldShowPermissionMenu(defaultPermissionMode, displayedPermissionMode) ||
    switchingPermission;
  const isCommittedAcpThread =
    isPluginEngineProviderId(activeThread.providerId) || activeThread.agentKind === 'acp';

  const {
    catalog: rawModelCatalog,
    runnerMeta: threadRunnerMeta,
    loading: loadingModelCatalog,
  } = useRunnerModelCatalog({
    executorId: activeThread.executorId,
    enabled:
      !covered &&
      activeThread.executorOnline &&
      !creationPending &&
      isChatTabActive &&
      (!isSshCodexThread || showPermissionMenu),
    pickerOpen:
      !covered &&
      (modelPickerOpen || permissionPickerOpen) &&
      isChatTabActive &&
      (!isSshCodexThread || permissionPickerOpen),
    refreshPluginsOnPickerOpen: modelPickerOpen || isCommittedAcpThread,
  });

  const modelCatalog = useMemo(
    () =>
      filterCatalogForThread(rawModelCatalog, {
        remoteHostId: activeThread.remoteHostId,
        agentKind: activeThread.agentKind,
      }),
    [rawModelCatalog, activeThread.remoteHostId, activeThread.agentKind],
  );
  const modelCatalogRef = useRef(modelCatalog);
  modelCatalogRef.current = modelCatalog;

  const committedModelRoute = useMemo<ThreadModelRoute>(
    () => ({
      agentKind: activeThread.agentKind,
      model: activeThread.model,
      providerId: activeThread.providerId ?? null,
      agentDeviceId: activeThread.agentDeviceId ?? null,
      effort: activeThread.effort ?? null,
      fastMode: activeThread.fastMode ?? false,
    }),
    [
      activeThread.agentKind,
      activeThread.model,
      activeThread.providerId,
      activeThread.agentDeviceId,
      activeThread.effort,
      activeThread.fastMode,
    ],
  );

  const effectiveModelRoute = useMemo<ThreadModelRoute>(() => {
    if (modelSwitchIntent) {
      return {
        agentKind: modelSwitchIntent.targetAgentKind,
        model: modelSwitchIntent.model,
        providerId: modelSwitchIntent.providerId,
        agentDeviceId:
          modelSwitchIntent.agentDeviceId !== undefined
            ? modelSwitchIntent.agentDeviceId
            : (activeThread.agentDeviceId ?? null),
        effort: modelSwitchIntent.effort ?? null,
        fastMode: modelSwitchIntent.fastMode ?? false,
      };
    }
    return committedModelRoute;
  }, [modelSwitchIntent, committedModelRoute, activeThread.agentDeviceId]);

  const currentModelSource = useMemo(
    () =>
      effectiveModelRoute.providerId?.trim()
        ? {
            agentDeviceId: normalizeAgentDeviceId(
              effectiveModelRoute.agentDeviceId,
              activeThread.executorId,
            ),
            providerId: effectiveModelRoute.providerId.trim(),
          }
        : null,
    [effectiveModelRoute.providerId, effectiveModelRoute.agentDeviceId, activeThread.executorId],
  );

  const [modelNameCacheVersion, setModelNameCacheVersion] = useState(0);
  useEffect(() => {
    if (!accountScope) return;
    return subscribeModelNameCache(accountScope, () => setModelNameCacheVersion((v) => v + 1));
  }, [accountScope]);
  useRecordRunnerModelNames(accountScope, activeThread.executorId, threadRunnerMeta);

  const optimisticModelSelection = optimisticModelByThread[activeThread.id] ?? null;
  const matchedModelSelection = useMemo(
    () =>
      matchThreadModelSelection(effectiveModelRoute, modelCatalog, {
        localDeviceId: activeThread.executorId,
      }),
    [effectiveModelRoute, modelCatalog, activeThread.executorId],
  );
  const displayedModelSelection = optimisticModelSelection ?? matchedModelSelection;
  const cachedEffectiveModelDisplay = useMemo(
    () =>
      resolveCachedModelDisplay(accountScope, effectiveModelRoute, {
        executorId: activeThread.executorId,
      }),
    [accountScope, effectiveModelRoute, activeThread.executorId, modelNameCacheVersion],
  );
  const fallbackModelDisplay = useMemo(
    () => formatFallbackModelDisplay(effectiveModelRoute, cachedEffectiveModelDisplay),
    [effectiveModelRoute, cachedEffectiveModelDisplay],
  );
  const cachedCommittedModelDisplay = useMemo(
    () =>
      modelSwitchIntent && !optimisticModelSelection
        ? resolveCachedModelDisplay(accountScope, committedModelRoute, {
            executorId: activeThread.executorId,
          })
        : null,
    [
      accountScope,
      modelSwitchIntent,
      optimisticModelSelection,
      committedModelRoute,
      activeThread.executorId,
      modelNameCacheVersion,
    ],
  );
  const committedModelDisplay = useMemo<FallbackModelDisplay | null>(() => {
    if (!modelSwitchIntent || optimisticModelSelection) return null;
    const matchedCommitted = matchThreadModelSelection(committedModelRoute, modelCatalog, {
      localDeviceId: activeThread.executorId,
    });
    const resolvedCommitted = resolveSelectedModel(matchedCommitted, modelCatalog);
    if (resolvedCommitted) {
      return {
        displayName: resolvedCommitted.item.displayName,
        iconKind: resolvedCommitted.item.iconKind,
        effort:
          resolvedCommitted.harness.efforts.length > 0 ? resolvedCommitted.effort : '',
        speed: resolvedCommitted.speed,
      };
    }
    return formatFallbackModelDisplay(committedModelRoute, cachedCommittedModelDisplay);
  }, [
    modelSwitchIntent,
    optimisticModelSelection,
    committedModelRoute,
    modelCatalog,
    activeThread.executorId,
    cachedCommittedModelDisplay,
  ]);

  const earliestCachedModelExpiry = useMemo(() => {
    const a = cachedEffectiveModelDisplay?.expiresAt;
    const b = cachedCommittedModelDisplay?.expiresAt;
    if (typeof a === 'number' && typeof b === 'number') return Math.min(a, b);
    return typeof a === 'number' ? a : typeof b === 'number' ? b : null;
  }, [cachedEffectiveModelDisplay?.expiresAt, cachedCommittedModelDisplay?.expiresAt]);
  useEffect(() => {
    if (earliestCachedModelExpiry === null) return;
    const delayMs = Math.max(0, earliestCachedModelExpiry - Date.now()) + 20;
    const timer = window.setTimeout(() => {
      setModelNameCacheVersion((v) => v + 1);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [earliestCachedModelExpiry]);

  const clearThreadModelSwitchUi = useCallback((targetThreadId: string) => {
    deleteThreadEntry(setOptimisticModelByThread, targetThreadId);
    setThreadFlag(setSwitchingModelThreads, targetThreadId, false);
  }, []);

  const clearThreadPermissionSwitchUi = useCallback((targetThreadId: string) => {
    setThreadFlag(setSwitchingPermissionThreads, targetThreadId, false);
    deleteThreadEntry(setOptimisticPermissionByThread, targetThreadId);
  }, []);

  const runModelSwitch = async (targetThreadId: string): Promise<void> => {
    const queued = queuedModelSwitchesRef.current.get(targetThreadId);
    if (!queued) return;
    queuedModelSwitchesRef.current.delete(targetThreadId);
    if (!mountedRef.current) return;
    let outcome: ModelSwitchSettleOutcome = 'failed';
    let settledModelId: string | undefined;
    let settledRoute: SafetyRefusalModelRoute | undefined;
    const settledCatalogSources = queued.catalog.aliasSources ?? queued.catalog.sources;
    try {
      const resolved = resolveSelectedModel(queued.selection, queued.catalog);
      const switchFn = onSwitchModelRef.current;
      if (!resolved || !switchFn) return;
      inFlightModelSwitchThreadsRef.current.add(targetThreadId);
      setThreadFlag(setSwitchingModelThreads, targetThreadId, true);
      if (activeThreadIdRef.current === targetThreadId) setSendError(null);
      const wireModel = resolved.harness.wireModelId || resolved.item.modelId;
      const switchedRoute: SafetyRefusalModelRoute = {
        providerId: resolved.item.providerId || null,
        agentDeviceId: resolved.item.agentDeviceId ?? null,
        agentKind: resolved.harness.id,
      };
      settledModelId = wireModel;
      settledRoute = switchedRoute;
      const fastMode = resolved.item.kind === 'plugin' ? false : resolved.speed;
      const res = await switchFn(targetThreadId, {
        targetAgentKind: resolved.harness.id,
        model: wireModel,
        providerId: resolved.item.providerId || null,
        agentDeviceId: resolved.item.agentDeviceId ?? null,
        effort: resolved.effort || null,
        fastMode,
      });
      if (res.superseded || res.intent?.preparation === 'failed') {
        outcome = 'failed';
      } else if (res.kind === 'set-model' || res.kind === 'switch-agent') {
        outcome = 'succeeded';
        if (mountedRef.current) {
          onModelSwitchSucceededRef.current?.(targetThreadId, wireModel, {
            hostPatchedDuringSwitch: res.hostPatchedDuringSwitch === true,
            deferred: res.deferred === true,
            route: switchedRoute,
            authoritativeRoute: res.authoritativeRoute,
            catalogSources: settledCatalogSources,
          });
        }
      } else if (res.kind === 'set-effort' || res.kind === 'set-fast-mode') {
        outcome = 'option';
      } else {
        outcome = 'noop';
      }
      if (!res.superseded && queued.executorId) {
        const effectiveSelection: ModelSelectionState = {
          itemId: resolved.item.id,
          harness: resolved.harness.id,
          effort: resolved.effort,
          speed: fastMode,
        };
        void api.saveExecutorComposerPrefs(queued.executorId, {
          lastModel: effectiveSelection,
          ...(queued.workingDirForModel !== undefined
            ? { lastModelForDir: { workingDir: queued.workingDirForModel, model: effectiveSelection } }
            : {}),
        });
      }
    } catch (err) {
      outcome = 'failed';
      if (mountedRef.current && activeThreadIdRef.current === targetThreadId) {
        const errCode = (err as { code?: unknown } | null)?.code;
        setSendError(
          errCode === CONTEXT_WINDOW_CONFIRMATION_ERROR_CODE
            ? tRef.current('thread.modelSwitchContextWindowConfirm')
            : formatErrorMessage(err),
        );
      }
    } finally {
      inFlightModelSwitchThreadsRef.current.delete(targetThreadId);
      if (mountedRef.current && !queuedModelSwitchesRef.current.has(targetThreadId)) {
        clearThreadModelSwitchUi(targetThreadId);
        onModelSwitchSettledRef.current?.(
          targetThreadId,
          outcome,
          settledModelId,
          settledRoute,
          settledCatalogSources,
        );
        if (queuedPermissionSwitchesRef.current.has(targetThreadId)) {
          void switchQueue.enqueueLatest(targetThreadId, () => runSwitchesRef.current.permission(targetThreadId));
        }
      }
    }
  };

  const runPermissionSwitch = async (targetThreadId: string): Promise<void> => {
    const queued = queuedPermissionSwitchesRef.current.get(targetThreadId);
    queuedPermissionSwitchesRef.current.delete(targetThreadId);
    if (!mountedRef.current) return;
    try {
      const setPermFn = onSetPermissionModeRef.current;
      if (!queued || !setPermFn) return;
      inFlightPermissionSwitchThreadsRef.current.add(targetThreadId);
      await setPermFn(targetThreadId, queued.mode);
      if (queued.executorId) {
        void api.saveExecutorComposerPrefs(queued.executorId, {
          lastPermissionMode: queued.mode,
          ...(queued.workingDirForPref !== undefined
            ? { lastPermissionModeForDir: { workingDir: queued.workingDirForPref, permissionMode: queued.mode } }
            : {}),
        });
      }
    } catch (err) {
      if (mountedRef.current && activeThreadIdRef.current === targetThreadId) {
        setSendError(formatErrorMessage(err));
      }
    } finally {
      inFlightPermissionSwitchThreadsRef.current.delete(targetThreadId);
      if (mountedRef.current && !queuedPermissionSwitchesRef.current.has(targetThreadId)) {
        clearThreadPermissionSwitchUi(targetThreadId);
        if (queuedModelSwitchesRef.current.has(targetThreadId)) {
          void switchQueue.enqueueLatest(targetThreadId, () => runSwitchesRef.current.model(targetThreadId));
        }
      }
    }
  };

  const runSwitchesRef = useRef({ model: runModelSwitch, permission: runPermissionSwitch });
  runSwitchesRef.current = { model: runModelSwitch, permission: runPermissionSwitch };

  const handleSelectModel = useCallback(
    (next: ModelSelectionState) => {
      if (!canSwitchModel || !onSwitchModelRef.current) return;
      const catalogSnapshot = modelCatalogRef.current;
      if (!resolveSelectedModel(next, catalogSnapshot)) return;
      const targetThreadId = activeThread.id;
      setOptimisticModelByThread((prev) => ({ ...prev, [targetThreadId]: next }));
      const workingDirForModel = resolveComposerWorkingDir(activeThread, false);
      queuedModelSwitchesRef.current.set(targetThreadId, {
        executorId: activeThread.executorId,
        ...(workingDirForModel !== undefined ? { workingDirForModel } : {}),
        selection: next,
        catalog: catalogSnapshot,
      });
      if (inFlightModelSwitchThreadsRef.current.has(targetThreadId)) {
        setThreadFlag(setSwitchingModelThreads, targetThreadId, true);
      }
      void switchQueue.enqueueLatest(targetThreadId, () => runSwitchesRef.current.model(targetThreadId));
    },
    [
      activeThread.id,
      activeThread.executorId,
      activeThread.remoteHostId,
      activeThread.isBuddyThread,
      activeThread.isAutomationThread,
      activeThread.orcaRole,
      activeThread.source,
      activeThread.workspaceKind,
      activeThread.projectDir,
      activeThread.workingDir,
      canSwitchModel,
      switchQueue,
    ],
  );

  const threadPermissionHarness = useMemo(
    () => normalizeAgentKindToHarness(committedModelRoute.agentKind ?? activeThread.agentKind),
    [committedModelRoute.agentKind, activeThread.agentKind],
  );
  const supportedPermissionModes = useMemo(
    () =>
      getSupportedPermissionModes({
        harness: threadPermissionHarness,
        providerId: committedModelRoute.providerId ?? activeThread.providerId ?? null,
        agentDeviceId: committedModelRoute.agentDeviceId ?? activeThread.agentDeviceId ?? null,
        localDeviceId: activeThread.executorId,
        runnerMeta: threadRunnerMeta,
      }),
    [
      threadPermissionHarness,
      committedModelRoute.providerId,
      committedModelRoute.agentDeviceId,
      activeThread.providerId,
      activeThread.agentDeviceId,
      activeThread.executorId,
      threadRunnerMeta,
    ],
  );
  useEffect(() => {
    if ((!showPermissionMenu || !canSwitchPermission) && permissionPickerOpen) {
      setPermissionPickerOpen(false);
    }
  }, [showPermissionMenu, canSwitchPermission, permissionPickerOpen]);

  const handleSelectPermissionMode = useCallback(
    (next: SharedPermissionMode) => {
      if (!canSwitchPermission || !onSetPermissionModeRef.current) return;
      if (next === displayedPermissionMode) return;
      const targetThreadId = activeThread.id;
      setOptimisticPermissionByThread((prev) => ({ ...prev, [targetThreadId]: next }));
      const workingDirForPref = resolveComposerWorkingDir(activeThread, true);
      queuedPermissionSwitchesRef.current.set(targetThreadId, {
        executorId: activeThread.executorId,
        ...(workingDirForPref !== undefined ? { workingDirForPref } : {}),
        mode: next,
      });
      setSendError(null);
      if (!inFlightPermissionSwitchThreadsRef.current.has(targetThreadId)) {
        setThreadFlag(setSwitchingPermissionThreads, targetThreadId, true);
      }
      void switchQueue.enqueueLatest(targetThreadId, () => runSwitchesRef.current.permission(targetThreadId));
    },
    [
      activeThread.id,
      activeThread.executorId,
      activeThread.remoteHostId,
      activeThread.isBuddyThread,
      activeThread.isAutomationThread,
      activeThread.orcaRole,
      activeThread.source,
      activeThread.workspaceKind,
      activeThread.projectDir,
      activeThread.workingDir,
      canSwitchPermission,
      displayedPermissionMode,
      setSendError,
      switchQueue,
    ],
  );

  const hasPendingModelSwitch = useCallback(
    (threadId: string) =>
      inFlightModelSwitchThreadsRef.current.has(threadId) ||
      queuedModelSwitchesRef.current.has(threadId),
    [],
  );

  return {
    modelPickerOpen,
    setModelPickerOpen,
    permissionPickerOpen,
    setPermissionPickerOpen,
    inFlightModelSwitchThreadsRef,
    inFlightPermissionSwitchThreadsRef,
    queuedPermissionSwitchesRef,
    hasPendingModelSwitch,
    isReviewThread,
    isSshCodexThread,
    switchingModel,
    switchingPermission,
    canSwitchModel,
    canSwitchPermission,
    displayedPermissionMode,
    showPermissionMenu,
    modelCatalog,
    loadingModelCatalog,
    agentCapabilities: threadRunnerMeta?.agentCapabilities,
    committedModelRoute,
    effectiveModelRoute,
    currentModelSource,
    optimisticModelSelection,
    displayedModelSelection,
    fallbackModelDisplay,
    committedModelDisplay,
    supportedPermissionModes,
    handleSelectModel,
    handleSelectPermissionMode,
  };
}
