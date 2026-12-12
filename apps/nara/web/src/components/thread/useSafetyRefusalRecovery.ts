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
import {
  armSafetyRefusalAutoRetry,
  disarmSafetyRefusalAutoRetry,
  effectiveSafetyRefusalModelId,
  hasSwitchedSafetyRefusalModel,
  noteSafetyRefusalModelSwitchedInEpisode,
  safetyRefusalRefusedCanonicalModel,
  syncSafetyRefusalEpisode,
  type SafetyRefusalActiveIdentity,
  type SafetyRefusalEpisodeState,
} from '@cindy/maker-shared/safety-refusal-ui-state';
import { isSafetyRefusalError } from '../../codedError';
import type { MessageKey } from '../../i18n';
import {
  normalizeAgentDeviceId,
  type ModelPickerItem,
  type ModelPickerSources,
  type ModelSelectionState,
} from '../../modelPicker';
import {
  canonicalSafetyModelId,
  canonicalSafetyModelIdForRoute,
  hasSafetyRefusalCatalogProvider,
  type SafetyRefusalModelRoute,
} from '../../safetyRefusalModel';
import type {
  AuthoritativeThreadModelRoute,
  ThreadInputProjection,
  ThreadModelSwitchIntent,
  UnifiedThread,
} from '../../types';
import { formatErrorMessage } from './types';
import type {
  ModelSwitchSettleOutcome,
  ModelSwitchSucceededMeta,
} from './useThreadModelSwitchQueue';

interface RefusedModelSource {
  rawModel: string;
  route: SafetyRefusalModelRoute;
}

const MAX_REMEMBERED_EPISODES = 64;
const rememberedEpisodes = new Map<string, SafetyRefusalEpisodeState>();
const rememberedRefusedSources = new Map<string, RefusedModelSource>();
const confirmedSwitchedModels = new WeakSet<
  NonNullable<SafetyRefusalEpisodeState['switchedModel']>
>();
const hostPatchedUnconfirmedSwitches = new WeakSet<
  NonNullable<SafetyRefusalEpisodeState['switchedModel']>
>();

export function clearSafetyRefusalEpisodeMemory(): void {
  rememberedEpisodes.clear();
  rememberedRefusedSources.clear();
}

function rememberEpisode(storageKey: string, next: SafetyRefusalEpisodeState | null): void {
  rememberedEpisodes.delete(storageKey);
  if (!next) {
    rememberedRefusedSources.delete(storageKey);
    return;
  }
  const stored = next.pendingAutoRetry ? { ...next, pendingAutoRetry: null } : next;
  rememberedEpisodes.set(storageKey, stored);
  if (rememberedEpisodes.size > MAX_REMEMBERED_EPISODES) {
    const oldest = rememberedEpisodes.keys().next().value;
    if (oldest !== undefined) {
      rememberedEpisodes.delete(oldest);
      rememberedRefusedSources.delete(oldest);
    }
  }
}

function liveInstanceIdForProjection(projection: ThreadInputProjection | null): string | null {
  if (!projection) return null;
  if (projection.errorInstanceId) return projection.errorInstanceId;
  if (projection.tailRecovery?.id) return `tail-recovery:${projection.tailRecovery.id}`;
  if (projection.recoveryClientId) return `recovery-client:${projection.recoveryClientId}`;
  return null;
}

function syntheticRecoveryIdsForProjection(
  projection: ThreadInputProjection | null,
): readonly string[] {
  if (!projection) return [];
  const ids: string[] = [];
  if (projection.tailRecovery?.id) {
    ids.push(`tail-recovery:${projection.tailRecovery.id}`);
  }
  if (projection.recoveryClientId) {
    ids.push(`recovery-client:${projection.recoveryClientId}`);
  }
  if (projection.tailRecovery?.targetClientId) {
    ids.push(`recovery-client:${projection.tailRecovery.targetClientId}`);
  }
  return ids;
}

function upgradeSyntheticEpisodeIdentity(
  prev: SafetyRefusalEpisodeState | null,
  sessionKey: string,
  projection: ThreadInputProjection | null,
): SafetyRefusalEpisodeState | null {
  if (!prev || prev.sessionId !== sessionKey || !prev.liveInstanceId || !projection) {
    return prev;
  }
  const nextLiveId = liveInstanceIdForProjection(projection);
  if (!nextLiveId || prev.liveInstanceId === nextLiveId) {
    return prev;
  }
  const isPrevSynthetic =
    prev.liveInstanceId.startsWith('tail-recovery:') ||
    prev.liveInstanceId.startsWith('recovery-client:');
  if (!isPrevSynthetic) {
    return prev;
  }
  if (!syntheticRecoveryIdsForProjection(projection).includes(prev.liveInstanceId)) {
    return prev;
  }
  if (
    prev.persistedMessageId !== null &&
    projection.errorPersistId &&
    prev.persistedMessageId !== projection.errorPersistId
  ) {
    return prev;
  }
  return { ...prev, liveInstanceId: nextLiveId };
}

function isSameSafetyRefusalEpisode(
  prev: SafetyRefusalEpisodeState | null,
  next: SafetyRefusalEpisodeState,
): boolean {
  if (!prev || prev.sessionId !== next.sessionId) return false;
  if (prev.liveInstanceId !== null && next.liveInstanceId !== prev.liveInstanceId) {
    return false;
  }
  if (prev.persistedMessageId !== null && next.persistedMessageId !== prev.persistedMessageId) {
    return false;
  }
  return true;
}

function normalizeRouteAgentKind(agentKind: string | null | undefined): string | null {
  const trimmed = agentKind?.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === 'cc') return 'claude-code';
  return trimmed;
}

function authoritativeRouteMatchesSelected(
  authoritative: AuthoritativeThreadModelRoute,
  selected: SafetyRefusalModelRoute | undefined,
  localDeviceId: string,
): boolean {
  if (!selected) return true;
  const selProvider = selected.providerId?.trim() || null;
  if (authoritative.providerId !== undefined && selProvider !== null) {
    const authProvider = authoritative.providerId?.trim() || null;
    if (authProvider !== selProvider) return false;
  }
  if (authoritative.agentDeviceId !== undefined) {
    const authDevice = normalizeAgentDeviceId(authoritative.agentDeviceId, localDeviceId);
    const selDevice = normalizeAgentDeviceId(selected.agentDeviceId, localDeviceId);
    if (authDevice !== selDevice) return false;
  }
  const selAgent = normalizeRouteAgentKind(selected.agentKind);
  if (authoritative.agentKind !== undefined && selAgent !== null) {
    const authAgent = normalizeRouteAgentKind(authoritative.agentKind);
    if (authAgent !== selAgent) return false;
  }
  return true;
}

function mergeHydratedRefusedSource(
  existing: RefusedModelSource | null | undefined,
  rawModel: string | null | undefined,
  incomingRoute: SafetyRefusalModelRoute,
): RefusedModelSource | null {
  if (!existing) return null;
  const trimmed = rawModel?.trim();
  if (!trimmed || trimmed.toLowerCase() !== existing.rawModel.toLowerCase()) {
    return existing;
  }
  const nextProviderId = existing.route.providerId ?? incomingRoute.providerId ?? null;
  const nextAgentDeviceId = existing.route.agentDeviceId ?? incomingRoute.agentDeviceId ?? null;
  const nextLocalDeviceId = existing.route.localDeviceId ?? incomingRoute.localDeviceId ?? null;
  const nextAgentKind = existing.route.agentKind ?? incomingRoute.agentKind ?? null;
  if (
    nextProviderId === (existing.route.providerId ?? null) &&
    nextAgentDeviceId === (existing.route.agentDeviceId ?? null) &&
    nextLocalDeviceId === (existing.route.localDeviceId ?? null) &&
    nextAgentKind === (existing.route.agentKind ?? null)
  ) {
    return existing;
  }
  return {
    rawModel: existing.rawModel,
    route: {
      providerId: nextProviderId,
      agentDeviceId: nextAgentDeviceId,
      localDeviceId: nextLocalDeviceId,
      agentKind: nextAgentKind,
    },
  };
}

function syncEpisodeRefusedSource(
  storageKey: string,
  prev: SafetyRefusalEpisodeState | null,
  next: SafetyRefusalEpisodeState | null,
  rawModel: string | null | undefined,
  route: SafetyRefusalModelRoute,
): void {
  if (!next) {
    rememberedRefusedSources.delete(storageKey);
    return;
  }
  const sameEpisode = isSameSafetyRefusalEpisode(prev, next);
  const hydratedRefusedModel =
    sameEpisode &&
    prev !== null &&
    prev.refusedCanonicalModel === null &&
    prev.switchedModel === null &&
    next.refusedCanonicalModel !== null;
  if (!sameEpisode || hydratedRefusedModel) {
    const trimmed = rawModel?.trim();
    if (trimmed) {
      rememberedRefusedSources.set(storageKey, { rawModel: trimmed, route });
    } else {
      rememberedRefusedSources.delete(storageKey);
    }
    return;
  }
  if (prev !== null && prev.switchedModel === null) {
    const existing = rememberedRefusedSources.get(storageKey);
    const merged = mergeHydratedRefusedSource(existing, rawModel, route);
    if (merged && merged !== existing) {
      rememberedRefusedSources.set(storageKey, merged);
    }
  }
}

export interface UseSafetyRefusalRecoveryParams {
  accountScope: string;
  activeThread: UnifiedThread;
  mountedRef: MutableRefObject<boolean>;
  inputProjection: ThreadInputProjection | null;
  modelSwitchIntent: ThreadModelSwitchIntent | null;
  isStreaming: boolean;
  inTurn: boolean;
  awaitingTurnStart: boolean;
  autoContinueWaitActive: boolean;
  acceptsInput: boolean;
  canSwitchModel: boolean;
  catalogItems: readonly ModelPickerItem[];
  catalogSources?: ModelPickerSources;
  hideComposerForInteraction: boolean;
  modelPickerOpen: boolean;
  setModelPickerOpen: Dispatch<SetStateAction<boolean>>;
  setPermissionPickerOpen: Dispatch<SetStateAction<boolean>>;
  optimisticModelSelection: ModelSelectionState | null;
  hasPendingModelSwitch: (threadId: string) => boolean;
  onRetryInputError?: (
    confirmedRecoveryClientId: string | null,
    expectedTailRecoveryId?: string,
  ) => Promise<void>;
  setSendError: Dispatch<SetStateAction<string | null>>;
  tRef: MutableRefObject<(key: MessageKey) => string>;
}

export interface SafetyRefusalRecoveryState {
  needsModelSwitch: boolean;
  canSwitchModelAndRetry: boolean;
  retrying: boolean;
  onSwitchModelAndRetry: () => void;
  disarmAutoRetry: () => void;
  onRetryInputError: (
    confirmedRecoveryClientId: string | null,
    expectedTailRecoveryId?: string,
  ) => void;
  noteModelSwitched: (
    threadId: string,
    modelId: string,
    meta?: ModelSwitchSucceededMeta,
  ) => void;
  noteModelSwitchSettled: (
    threadId: string,
    outcome: ModelSwitchSettleOutcome,
    modelId?: string,
    route?: SafetyRefusalModelRoute,
    catalogSources?: ModelPickerSources,
  ) => void;
}

export function useSafetyRefusalRecovery({
  accountScope,
  activeThread,
  mountedRef,
  inputProjection,
  modelSwitchIntent,
  isStreaming,
  inTurn,
  awaitingTurnStart,
  autoContinueWaitActive,
  acceptsInput,
  canSwitchModel,
  catalogItems,
  catalogSources,
  hideComposerForInteraction,
  modelPickerOpen,
  setModelPickerOpen,
  setPermissionPickerOpen,
  optimisticModelSelection,
  hasPendingModelSwitch,
  onRetryInputError,
  setSendError,
  tRef,
}: UseSafetyRefusalRecoveryParams): SafetyRefusalRecoveryState {
  const sessionKey = activeThread.id;
  const storageKey = `${accountScope}\u0000${sessionKey}`;
  const threadIdRef = useRef(sessionKey);
  threadIdRef.current = sessionKey;
  const storageKeyRef = useRef(storageKey);
  storageKeyRef.current = storageKey;
  const executorIdRef = useRef(activeThread.executorId);
  executorIdRef.current = activeThread.executorId;

  const lastKnownCatalogSourcesRef = useRef<{
    executorId: string;
    sources: ModelPickerSources;
  } | null>(null);
  const hasLiveCatalogSources = Boolean(
    catalogSources && (catalogSources.base.length > 0 || catalogSources.others.length > 0),
  );
  if (hasLiveCatalogSources && catalogSources) {
    lastKnownCatalogSourcesRef.current = {
      executorId: activeThread.executorId,
      sources: catalogSources,
    };
  }
  const effectiveCatalogSources = hasLiveCatalogSources
    ? catalogSources
    : lastKnownCatalogSourcesRef.current?.executorId === activeThread.executorId
      ? lastKnownCatalogSourcesRef.current.sources
      : catalogSources;
  const effectiveCatalogSourcesRef = useRef(effectiveCatalogSources);
  effectiveCatalogSourcesRef.current = effectiveCatalogSources;

  const safetyRefusalError = isSafetyRefusalError(
    inputProjection?.error,
    inputProjection?.errorReason,
  );
  const safetyRefusalErrorRef = useRef(safetyRefusalError);
  safetyRefusalErrorRef.current = safetyRefusalError;
  const isLiveSafetyRefusalActive =
    safetyRefusalError && !isStreaming && !inTurn && !awaitingTurnStart && !autoContinueWaitActive;
  const liveInstanceId = isLiveSafetyRefusalActive
    ? liveInstanceIdForProjection(inputProjection)
    : null;
  const persistedMessageId = isLiveSafetyRefusalActive
    ? (inputProjection?.errorPersistId ?? null)
    : null;
  const activeSafetyRefusal = useMemo<SafetyRefusalActiveIdentity | null>(
    () =>
      isLiveSafetyRefusalActive
        ? {
            surface: 'live',
            liveInstanceId,
            persistedMessageId,
          }
        : null,
    [isLiveSafetyRefusalActive, liveInstanceId, persistedMessageId],
  );
  const activeRef = useRef<SafetyRefusalActiveIdentity | null>(activeSafetyRefusal);
  activeRef.current = activeSafetyRefusal;

  const [episode, setEpisode] = useState<SafetyRefusalEpisodeState | null>(
    () => rememberedEpisodes.get(storageKey) ?? null,
  );
  const episodeRef = useRef<SafetyRefusalEpisodeState | null>(episode);
  const updateEpisode = useCallback(
    (
      updater: (prev: SafetyRefusalEpisodeState | null) => SafetyRefusalEpisodeState | null,
      targetStorageKey = storageKeyRef.current,
      targetSessionKey = threadIdRef.current,
    ) => {
      const current =
        episodeRef.current?.sessionId === targetSessionKey
          ? episodeRef.current
          : (rememberedEpisodes.get(targetStorageKey) ?? null);
      const next = updater(current);
      if (next === episodeRef.current) {
        rememberEpisode(targetStorageKey, next);
        return next;
      }
      episodeRef.current = next;
      rememberEpisode(targetStorageKey, next);
      setEpisode(next);
      return next;
    },
    [],
  );

  const [switchSettledSeq, setSwitchSettledSeq] = useState(0);
  const [retryingThreads, setRetryingThreads] = useState<ReadonlySet<string>>(() => new Set());
  const retryingThreadsRef = useRef<Set<string>>(new Set());
  const retrying = retryingThreads.has(sessionKey);
  const armedSelectionReadyRef = useRef(false);
  const armedPickerWasClosedRef = useRef(false);
  const prevModelPickerOpenRef = useRef(modelPickerOpen);
  const prevSessionKeyForPickerRef = useRef(sessionKey);
  const optimisticModelSelectionRef = useRef(optimisticModelSelection);
  optimisticModelSelectionRef.current = optimisticModelSelection;

  const persistedRoute = useMemo<SafetyRefusalModelRoute>(
    () => ({
      providerId: activeThread.providerId ?? null,
      agentDeviceId: activeThread.agentDeviceId ?? null,
      localDeviceId: activeThread.executorId,
      agentKind: activeThread.agentKind ?? null,
    }),
    [
      activeThread.providerId,
      activeThread.agentDeviceId,
      activeThread.executorId,
      activeThread.agentKind,
    ],
  );
  const persistedRouteRef = useRef(persistedRoute);
  persistedRouteRef.current = persistedRoute;
  const persistedRawModelRef = useRef(activeThread.model);
  persistedRawModelRef.current = activeThread.model;

  const persistedCanonicalModel = useMemo(
    () =>
      canonicalSafetyModelIdForRoute(activeThread.model, persistedRoute, effectiveCatalogSources),
    [activeThread.model, persistedRoute, effectiveCatalogSources],
  );
  const persistedCanonicalRef = useRef<string | null>(persistedCanonicalModel);
  persistedCanonicalRef.current = persistedCanonicalModel;

  const fallbackCanonicalModel = useMemo(() => {
    if (modelSwitchIntent && modelSwitchIntent.preparation !== 'failed') {
      return canonicalSafetyModelIdForRoute(
        modelSwitchIntent.model,
        {
          providerId: modelSwitchIntent.providerId ?? null,
          agentDeviceId:
            modelSwitchIntent.agentDeviceId !== undefined
              ? modelSwitchIntent.agentDeviceId
              : (activeThread.agentDeviceId ?? null),
          localDeviceId: activeThread.executorId,
          agentKind: modelSwitchIntent.targetAgentKind,
        },
        effectiveCatalogSources,
      );
    }
    return persistedCanonicalModel;
  }, [
    modelSwitchIntent,
    activeThread.agentDeviceId,
    activeThread.executorId,
    persistedCanonicalModel,
    effectiveCatalogSources,
  ]);
  const fallbackCanonicalModelRef = useRef<string | null>(fallbackCanonicalModel);
  fallbackCanonicalModelRef.current = fallbackCanonicalModel;

  const failedIntentCanonical = useMemo(
    () =>
      modelSwitchIntent?.preparation === 'failed'
        ? canonicalSafetyModelIdForRoute(
            modelSwitchIntent.model,
            {
              providerId: modelSwitchIntent.providerId ?? null,
              agentDeviceId:
                modelSwitchIntent.agentDeviceId !== undefined
                  ? modelSwitchIntent.agentDeviceId
                  : (activeThread.agentDeviceId ?? null),
              localDeviceId: activeThread.executorId,
              agentKind: modelSwitchIntent.targetAgentKind,
            },
            effectiveCatalogSources,
          )
        : null,
    [modelSwitchIntent, activeThread.agentDeviceId, activeThread.executorId, effectiveCatalogSources],
  );
  const failedIntentCanonicalRef = useRef<string | null>(failedIntentCanonical);
  failedIntentCanonicalRef.current = failedIntentCanonical;

  const rawStoredEpisode =
    episode?.sessionId === sessionKey ? episode : (rememberedEpisodes.get(storageKey) ?? null);
  const rawBaseEpisode = isLiveSafetyRefusalActive
    ? upgradeSyntheticEpisodeIdentity(rawStoredEpisode, sessionKey, inputProjection)
    : rawStoredEpisode;
  const rememberedRefusedSource = rememberedRefusedSources.get(storageKey) ?? null;
  const effectiveRefusedSource =
    rawBaseEpisode && rawBaseEpisode.switchedModel === null
      ? mergeHydratedRefusedSource(rememberedRefusedSource, activeThread.model, persistedRoute)
      : rememberedRefusedSource;
  const refinedRefusedCanonical = useMemo(
    () =>
      effectiveRefusedSource &&
      hasSafetyRefusalCatalogProvider(effectiveRefusedSource.route, effectiveCatalogSources)
        ? canonicalSafetyModelIdForRoute(
            effectiveRefusedSource.rawModel,
            effectiveRefusedSource.route,
            effectiveCatalogSources,
          )
        : null,
    [effectiveRefusedSource, effectiveCatalogSources],
  );
  const baseEpisode =
    rawBaseEpisode &&
    refinedRefusedCanonical &&
    rawBaseEpisode.refusedCanonicalModel !== refinedRefusedCanonical
      ? { ...rawBaseEpisode, refusedCanonicalModel: refinedRefusedCanonical }
      : rawBaseEpisode;

  const baseSwitched = baseEpisode?.switchedModel ?? null;
  const baseSwitchedCanonical = baseSwitched ? canonicalSafetyModelId(baseSwitched.model) : null;
  const baseSwitchedInvalid =
    baseSwitched !== null &&
    baseSwitchedCanonical !== null &&
    ((failedIntentCanonical !== null && baseSwitchedCanonical === failedIntentCanonical) ||
      (hostPatchedUnconfirmedSwitches.has(baseSwitched) &&
        fallbackCanonicalModel !== null &&
        baseSwitchedCanonical !== fallbackCanonicalModel));
  const effectiveEpisode =
    baseEpisode && baseSwitchedInvalid ? { ...baseEpisode, switchedModel: null } : baseEpisode;

  const refusedCanonicalModel = safetyRefusalRefusedCanonicalModel(
    effectiveEpisode,
    sessionKey,
    activeSafetyRefusal,
    persistedCanonicalModel,
  );
  const hasAlternativeModel = useMemo(() => {
    if (catalogItems.length === 0) return false;
    return catalogItems.some((item) => {
      if (item.offline) return false;
      if (!refusedCanonicalModel) return true;
      if (item.harnesses.length > 0) {
        return item.harnesses.some((harness) => {
          const wireCanonical = canonicalSafetyModelIdForRoute(
            harness.wireModelId || item.modelId,
            {
              providerId: item.providerId || null,
              agentDeviceId: item.agentDeviceId ?? null,
              localDeviceId: activeThread.executorId,
              agentKind: harness.id,
            },
            effectiveCatalogSources,
          );
          return Boolean(wireCanonical && wireCanonical !== refusedCanonicalModel);
        });
      }
      const itemCanonical = canonicalSafetyModelIdForRoute(
        item.modelId,
        {
          providerId: item.providerId || null,
          agentDeviceId: item.agentDeviceId ?? null,
          localDeviceId: activeThread.executorId,
          agentKind: item.defaultHarness,
        },
        effectiveCatalogSources,
      );
      return Boolean(itemCanonical && itemCanonical !== refusedCanonicalModel);
    });
  }, [catalogItems, refusedCanonicalModel, activeThread.executorId, effectiveCatalogSources]);

  const currentCanonicalModel = effectiveSafetyRefusalModelId(
    effectiveEpisode,
    sessionKey,
    activeSafetyRefusal,
    fallbackCanonicalModel,
  );
  const modelSwitchedSinceRefusal = hasSwitchedSafetyRefusalModel(
    effectiveEpisode,
    sessionKey,
    activeSafetyRefusal,
    currentCanonicalModel,
  );
  const needsModelSwitch = safetyRefusalError && !modelSwitchedSinceRefusal;
  const canSwitchModelAndRetry =
    isLiveSafetyRefusalActive &&
    needsModelSwitch &&
    Boolean(inputProjection?.errorRetryText) &&
    Boolean(onRetryInputError) &&
    acceptsInput &&
    canSwitchModel &&
    hasAlternativeModel &&
    !hideComposerForInteraction;

  const onRetryInputErrorRef = useRef(onRetryInputError);
  onRetryInputErrorRef.current = onRetryInputError;
  const inputProjectionRef = useRef(inputProjection);
  inputProjectionRef.current = inputProjection;

  const executeRetry = useCallback(
    async (confirmedRecoveryClientId: string | null, expectedTailRecoveryId?: string) => {
      const retryFn = onRetryInputErrorRef.current;
      const targetThreadId = threadIdRef.current;
      if (
        !retryFn ||
        retryingThreadsRef.current.has(targetThreadId) ||
        hasPendingModelSwitch(targetThreadId) ||
        Boolean(optimisticModelSelectionRef.current)
      ) {
        return;
      }
      retryingThreadsRef.current.add(targetThreadId);
      setRetryingThreads((prev) => {
        if (prev.has(targetThreadId)) return prev;
        const next = new Set(prev);
        next.add(targetThreadId);
        return next;
      });
      try {
        await retryFn(confirmedRecoveryClientId, expectedTailRecoveryId);
      } catch (err) {
        if (mountedRef.current && threadIdRef.current === targetThreadId) {
          const code =
            err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
          const message = formatErrorMessage(err);
          setSendError(
            code === 'UNKNOWN_RPC' || /Unknown cross-tab RPC method/i.test(message)
              ? tRef.current('account.signOutReloadOtherTabs')
              : message,
          );
        }
      } finally {
        retryingThreadsRef.current.delete(targetThreadId);
        if (mountedRef.current) {
          setRetryingThreads((prev) => {
            if (!prev.has(targetThreadId)) return prev;
            const next = new Set(prev);
            next.delete(targetThreadId);
            return next;
          });
        }
      }
    },
    [hasPendingModelSwitch, mountedRef, setSendError, tRef],
  );

  const handleRetryInputError = useCallback(
    (confirmedRecoveryClientId: string | null, expectedTailRecoveryId?: string) => {
      void executeRetry(confirmedRecoveryClientId, expectedTailRecoveryId);
    },
    [executeRetry],
  );

  const switchInFlight = hasPendingModelSwitch(sessionKey) || Boolean(optimisticModelSelection);
  const isBusyOrRunning = isStreaming || inTurn || awaitingTurnStart || switchInFlight;

  const hasInputProjection = inputProjection !== null;

  useEffect(() => {
    if (!hasInputProjection || (safetyRefusalError && !isLiveSafetyRefusalActive)) {
      armedSelectionReadyRef.current = false;
      armedPickerWasClosedRef.current = false;
      updateEpisode(disarmSafetyRefusalAutoRetry, storageKey, sessionKey);
      return;
    }
    let prevForSource: SafetyRefusalEpisodeState | null = null;
    const next = updateEpisode(
      (prev) => {
        const upgradedPrev = isLiveSafetyRefusalActive
          ? upgradeSyntheticEpisodeIdentity(prev, sessionKey, inputProjection)
          : prev;
        prevForSource = upgradedPrev;
        const persistedForSync =
          switchInFlight && upgradedPrev?.refusedCanonicalModel === null
            ? null
            : persistedCanonicalModel;
        const synced = syncSafetyRefusalEpisode(upgradedPrev, {
          sessionId: sessionKey,
          active: activeSafetyRefusal,
          persistedCanonicalModel: persistedForSync,
          stagedSelectionKey: null,
          isBusyOrRunning,
        });
        if (!synced) return null;
        const sameEpisode = isSameSafetyRefusalEpisode(upgradedPrev, synced);
        if (!sameEpisode) return synced;
        const existingSource = rememberedRefusedSources.get(storageKey);
        const source =
          upgradedPrev !== null && upgradedPrev.switchedModel === null
            ? mergeHydratedRefusedSource(existingSource, activeThread.model, persistedRoute)
            : existingSource;
        if (!source || !hasSafetyRefusalCatalogProvider(source.route, effectiveCatalogSources)) {
          return synced;
        }
        const refined = canonicalSafetyModelIdForRoute(
          source.rawModel,
          source.route,
          effectiveCatalogSources,
        );
        if (refined && synced.refusedCanonicalModel !== refined) {
          return { ...synced, refusedCanonicalModel: refined };
        }
        return synced;
      },
      storageKey,
      sessionKey,
    );
    syncEpisodeRefusedSource(storageKey, prevForSource, next, activeThread.model, persistedRoute);
    if (!next?.pendingAutoRetry) {
      armedSelectionReadyRef.current = false;
      armedPickerWasClosedRef.current = false;
    }
  }, [
    hasInputProjection,
    safetyRefusalError,
    isLiveSafetyRefusalActive,
    inputProjection,
    storageKey,
    sessionKey,
    activeSafetyRefusal,
    persistedCanonicalModel,
    activeThread.model,
    persistedRoute,
    effectiveCatalogSources,
    switchInFlight,
    isBusyOrRunning,
    updateEpisode,
  ]);

  useEffect(() => {
    if (!hasInputProjection || (safetyRefusalError && !isLiveSafetyRefusalActive)) return;
    const current = episodeRef.current;
    const switched = current?.sessionId === sessionKey ? current.switchedModel : null;
    if (!switched) return;
    const switchedCanonical = canonicalSafetyModelId(switched.model);
    if (!switchedCanonical) return;
    if (failedIntentCanonical && failedIntentCanonical === switchedCanonical) {
      hostPatchedUnconfirmedSwitches.delete(switched);
      updateEpisode((prev) =>
        prev && prev.switchedModel === switched ? { ...prev, switchedModel: null } : prev,
      );
      return;
    }
    if (fallbackCanonicalModel === switchedCanonical) {
      const wasUnconfirmed = hostPatchedUnconfirmedSwitches.delete(switched);
      confirmedSwitchedModels.add(switched);
      if (wasUnconfirmed) {
        setSwitchSettledSeq((seq) => seq + 1);
      }
      return;
    }
    if (hostPatchedUnconfirmedSwitches.has(switched) && fallbackCanonicalModel !== null) {
      hostPatchedUnconfirmedSwitches.delete(switched);
      armedSelectionReadyRef.current = false;
      armedPickerWasClosedRef.current = false;
      updateEpisode((prev) => {
        if (!prev || prev.switchedModel !== switched) return prev;
        const disarmed = disarmSafetyRefusalAutoRetry(prev);
        return disarmed && disarmed.switchedModel !== null
          ? { ...disarmed, switchedModel: null }
          : disarmed;
      });
      return;
    }
    if (confirmedSwitchedModels.has(switched) && fallbackCanonicalModel !== null) {
      updateEpisode((prev) =>
        prev && prev.switchedModel === switched ? { ...prev, switchedModel: null } : prev,
      );
    }
  }, [
    hasInputProjection,
    safetyRefusalError,
    isLiveSafetyRefusalActive,
    episode,
    sessionKey,
    fallbackCanonicalModel,
    failedIntentCanonical,
    updateEpisode,
  ]);

  const noteModelSwitched = useCallback(
    (targetThreadId: string, wireModel: string, meta?: ModelSwitchSucceededMeta) => {
      if (targetThreadId !== threadIdRef.current) return;
      const resolvedSources = meta?.catalogSources ?? effectiveCatalogSourcesRef.current;
      const wireCanonical = canonicalSafetyModelIdForRoute(
        wireModel,
        meta?.route ? { ...meta.route, localDeviceId: executorIdRef.current } : null,
        resolvedSources,
      );
      if (!wireCanonical) return;
      const hostPatched = Boolean(meta?.hostPatchedDuringSwitch);
      let authoritativeVerified = false;
      if (hostPatched && meta?.authoritativeRoute !== undefined) {
        const authoritativeCanonical = canonicalSafetyModelIdForRoute(
          meta.authoritativeRoute.model,
          {
            providerId: meta.authoritativeRoute.providerId ?? null,
            agentDeviceId: meta.authoritativeRoute.agentDeviceId ?? null,
            localDeviceId: executorIdRef.current,
            agentKind: meta.authoritativeRoute.agentKind ?? null,
          },
          resolvedSources,
        );
        const routeMatches = authoritativeRouteMatchesSelected(
          meta.authoritativeRoute,
          meta.route,
          executorIdRef.current,
        );
        if (!routeMatches || (authoritativeCanonical !== null && authoritativeCanonical !== wireCanonical)) {
          armedSelectionReadyRef.current = false;
          armedPickerWasClosedRef.current = false;
          updateEpisode((prev) => {
            if (!prev || prev.sessionId !== targetThreadId) return prev;
            const disarmed = disarmSafetyRefusalAutoRetry(prev);
            return disarmed && disarmed.switchedModel !== null
              ? { ...disarmed, switchedModel: null }
              : disarmed;
          });
          return;
        }
        if (authoritativeCanonical !== null) {
          authoritativeVerified = true;
        }
      }
      let prevForSource: SafetyRefusalEpisodeState | null = null;
      const next = updateEpisode((prev) => {
        const upgradedPrev = activeRef.current
          ? upgradeSyntheticEpisodeIdentity(prev, targetThreadId, inputProjectionRef.current)
          : prev;
        prevForSource = upgradedPrev;
        return noteSafetyRefusalModelSwitchedInEpisode(upgradedPrev, {
          sessionId: targetThreadId,
          active: activeRef.current,
          fallbackRefusedCanonicalModel: persistedCanonicalRef.current,
          modelId: wireCanonical,
        });
      });
      syncEpisodeRefusedSource(
        storageKeyRef.current,
        prevForSource,
        next,
        persistedRawModelRef.current,
        persistedRouteRef.current,
      );
      if (hostPatched && !authoritativeVerified && next?.switchedModel) {
        hostPatchedUnconfirmedSwitches.add(next.switchedModel);
      }
      if (next && next.sessionId === targetThreadId && next.pendingAutoRetry) {
        armedSelectionReadyRef.current = true;
      }
    },
    [updateEpisode],
  );

  const noteModelSwitchSettled = useCallback(
    (
      targetThreadId: string,
      outcome: ModelSwitchSettleOutcome,
      settledModelId?: string,
      settledRoute?: SafetyRefusalModelRoute,
      settledSources?: ModelPickerSources,
    ) => {
      if (targetThreadId !== threadIdRef.current) return;
      if (outcome === 'failed') {
        armedSelectionReadyRef.current = false;
        armedPickerWasClosedRef.current = false;
        updateEpisode(disarmSafetyRefusalAutoRetry);
      } else if (outcome === 'noop') {
        const switchedCanonical = canonicalSafetyModelId(
          episodeRef.current?.switchedModel?.model,
        );
        const settledCanonical = canonicalSafetyModelIdForRoute(
          settledModelId,
          settledRoute ? { ...settledRoute, localDeviceId: executorIdRef.current } : null,
          settledSources ?? effectiveCatalogSourcesRef.current,
        );
        if (!switchedCanonical || settledCanonical !== switchedCanonical) {
          armedSelectionReadyRef.current = false;
        }
      }
      setSwitchSettledSeq((seq) => seq + 1);
    },
    [updateEpisode],
  );

  useEffect(() => {
    if (prevSessionKeyForPickerRef.current !== sessionKey) {
      prevSessionKeyForPickerRef.current = sessionKey;
      prevModelPickerOpenRef.current = modelPickerOpen;
      armedPickerWasClosedRef.current = false;
      return;
    }
    const wasOpen = prevModelPickerOpenRef.current;
    prevModelPickerOpenRef.current = modelPickerOpen;
    const current = episodeRef.current;
    if (!current || current.sessionId !== sessionKey || !current.pendingAutoRetry) {
      armedPickerWasClosedRef.current = false;
      return;
    }
    if (wasOpen && !modelPickerOpen) {
      armedPickerWasClosedRef.current = true;
      return;
    }
    if (!wasOpen && modelPickerOpen && armedPickerWasClosedRef.current) {
      armedPickerWasClosedRef.current = false;
      armedSelectionReadyRef.current = false;
      updateEpisode(disarmSafetyRefusalAutoRetry);
    }
  }, [sessionKey, modelPickerOpen, updateEpisode]);

  const triggerPendingAutoRetry = useCallback((): boolean => {
    const storedEpisode = episodeRef.current;
    const active = activeRef.current;
    const rawEpisode = active
      ? upgradeSyntheticEpisodeIdentity(storedEpisode, sessionKey, inputProjectionRef.current)
      : storedEpisode;
    if (!rawEpisode || rawEpisode.sessionId !== sessionKey || !rawEpisode.pendingAutoRetry) {
      return false;
    }
    const pending = rawEpisode.pendingAutoRetry;
    if (!active) {
      armedSelectionReadyRef.current = false;
      armedPickerWasClosedRef.current = false;
      updateEpisode(
        inputProjectionRef.current === null || safetyRefusalErrorRef.current
          ? disarmSafetyRefusalAutoRetry
          : () => null,
      );
      return false;
    }
    const currentProjection = inputProjectionRef.current;
    if (
      !currentProjection?.errorRetryText ||
      (currentProjection.recoveryClientId ?? null) !== pending.capturedRecoveryClientId ||
      currentProjection.tailRecovery?.id !== pending.capturedTailRecoveryId
    ) {
      armedSelectionReadyRef.current = false;
      armedPickerWasClosedRef.current = false;
      updateEpisode(disarmSafetyRefusalAutoRetry);
      return false;
    }
    if (
      !armedSelectionReadyRef.current ||
      !rawEpisode.switchedModel ||
      hasPendingModelSwitch(sessionKey) ||
      Boolean(optimisticModelSelection) ||
      retryingThreadsRef.current.has(sessionKey) ||
      !acceptsInput ||
      hideComposerForInteraction ||
      !onRetryInputErrorRef.current
    ) {
      return false;
    }
    const currentEpisode =
      rawEpisode.switchedModel &&
      failedIntentCanonicalRef.current &&
      canonicalSafetyModelId(rawEpisode.switchedModel.model) === failedIntentCanonicalRef.current
        ? { ...rawEpisode, switchedModel: null }
        : rawEpisode;
    if (!currentEpisode.switchedModel) {
      armedSelectionReadyRef.current = false;
      return false;
    }
    const latestCanonical = canonicalSafetyModelId(currentEpisode.switchedModel.model);
    if (hostPatchedUnconfirmedSwitches.has(currentEpisode.switchedModel)) {
      if (fallbackCanonicalModelRef.current !== latestCanonical) {
        return false;
      }
      hostPatchedUnconfirmedSwitches.delete(currentEpisode.switchedModel);
      confirmedSwitchedModels.add(currentEpisode.switchedModel);
    }
    if (!hasSwitchedSafetyRefusalModel(currentEpisode, sessionKey, active, latestCanonical)) {
      armedSelectionReadyRef.current = false;
      return false;
    }
    armedSelectionReadyRef.current = false;
    armedPickerWasClosedRef.current = false;
    updateEpisode(disarmSafetyRefusalAutoRetry);
    setModelPickerOpen(false);
    void executeRetry(pending.capturedRecoveryClientId, pending.capturedTailRecoveryId);
    return true;
  }, [
    sessionKey,
    hasPendingModelSwitch,
    optimisticModelSelection,
    acceptsInput,
    hideComposerForInteraction,
    updateEpisode,
    setModelPickerOpen,
    executeRetry,
  ]);

  useEffect(() => {
    if (!activeSafetyRefusal) return;
    if (triggerPendingAutoRetry()) return;
    if (
      !acceptsInput ||
      hideComposerForInteraction ||
      (!modelPickerOpen && !hasPendingModelSwitch(sessionKey) && !optimisticModelSelection)
    ) {
      armedSelectionReadyRef.current = false;
      armedPickerWasClosedRef.current = false;
      updateEpisode(disarmSafetyRefusalAutoRetry);
    }
  }, [
    activeSafetyRefusal,
    episode,
    currentCanonicalModel,
    inputProjection?.errorRetryText,
    inputProjection?.recoveryClientId,
    inputProjection?.tailRecovery?.id,
    modelPickerOpen,
    acceptsInput,
    hideComposerForInteraction,
    optimisticModelSelection,
    hasPendingModelSwitch,
    sessionKey,
    switchSettledSeq,
    triggerPendingAutoRetry,
    updateEpisode,
  ]);

  const handleSwitchModelAndRetry = useCallback(() => {
    const active = activeRef.current;
    const currentProjection = inputProjectionRef.current;
    if (!active || !canSwitchModelAndRetry) return;
    armedSelectionReadyRef.current = false;
    armedPickerWasClosedRef.current = false;
    let prevForSource: SafetyRefusalEpisodeState | null = null;
    const next = updateEpisode((prev) => {
      const upgradedPrev = upgradeSyntheticEpisodeIdentity(prev, sessionKey, currentProjection);
      prevForSource = upgradedPrev;
      return armSafetyRefusalAutoRetry(upgradedPrev, {
        sessionId: sessionKey,
        active,
        fallbackRefusedCanonicalModel: persistedCanonicalRef.current,
        capturedRecoveryClientId: currentProjection?.recoveryClientId ?? null,
        capturedTailRecoveryId: currentProjection?.tailRecovery?.id,
      });
    });
    syncEpisodeRefusedSource(
      storageKeyRef.current,
      prevForSource,
      next,
      persistedRawModelRef.current,
      persistedRouteRef.current,
    );
    setPermissionPickerOpen(false);
    setModelPickerOpen(true);
  }, [
    canSwitchModelAndRetry,
    sessionKey,
    updateEpisode,
    setPermissionPickerOpen,
    setModelPickerOpen,
  ]);

  const disarmAutoRetry = useCallback(() => {
    armedSelectionReadyRef.current = false;
    armedPickerWasClosedRef.current = false;
    updateEpisode(disarmSafetyRefusalAutoRetry);
  }, [updateEpisode]);

  return {
    needsModelSwitch,
    canSwitchModelAndRetry,
    retrying,
    onSwitchModelAndRetry: handleSwitchModelAndRetry,
    disarmAutoRetry,
    onRetryInputError: handleRetryInputError,
    noteModelSwitched,
    noteModelSwitchSettled,
  };
}
