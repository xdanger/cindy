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

interface SwitchedModelBaseline {
  threadSignature: string;
  intentSignature: string;
  selectedRoute?: SafetyRefusalModelRoute;
}

const MAX_REMEMBERED_EPISODES = 64;
const MAX_REMEMBERED_ROUTE_CANONICALS = 128;
const rememberedEpisodes = new Map<string, SafetyRefusalEpisodeState>();
const rememberedRefusedSources = new Map<string, RefusedModelSource>();
const rememberedRouteCanonicals = new Map<string, string>();
const confirmedSwitchedModels = new WeakSet<
  NonNullable<SafetyRefusalEpisodeState['switchedModel']>
>();
const hostPatchedUnconfirmedSwitches = new WeakSet<
  NonNullable<SafetyRefusalEpisodeState['switchedModel']>
>();
const switchedModelBaselines = new WeakMap<
  NonNullable<SafetyRefusalEpisodeState['switchedModel']>,
  SwitchedModelBaseline
>();

export function clearSafetyRefusalEpisodeMemory(): void {
  rememberedEpisodes.clear();
  rememberedRefusedSources.clear();
  rememberedRouteCanonicals.clear();
}

function routeCanonicalMemoryKey(
  accountScope: string,
  raw: string | null | undefined,
  route: SafetyRefusalModelRoute | null | undefined,
  overrideAgentKind?: string | null,
): string | null {
  const trimmedRaw = raw?.trim().toLowerCase();
  const providerId = route?.providerId?.trim();
  const localDeviceId = route?.localDeviceId?.trim();
  if (!trimmedRaw || !providerId || !localDeviceId) return null;
  const remoteDeviceId = normalizeAgentDeviceId(route?.agentDeviceId, localDeviceId) ?? '';
  const agentKind =
    overrideAgentKind !== undefined
      ? (overrideAgentKind ?? '')
      : (normalizeRouteAgentKind(route?.agentKind) ?? '');
  return `${accountScope}\u0000${localDeviceId}\u0000${remoteDeviceId}\u0000${providerId}\u0000${agentKind}\u0000${trimmedRaw}`;
}

function rememberRouteCanonical(key: string, canonical: string): void {
  rememberedRouteCanonicals.delete(key);
  rememberedRouteCanonicals.set(key, canonical);
  if (rememberedRouteCanonicals.size > MAX_REMEMBERED_ROUTE_CANONICALS) {
    const oldest = rememberedRouteCanonicals.keys().next().value;
    if (oldest !== undefined) {
      rememberedRouteCanonicals.delete(oldest);
    }
  }
}

function resolveCanonicalWithRouteMemory(
  accountScope: string,
  raw: string | null | undefined,
  route: SafetyRefusalModelRoute | null | undefined,
  sources: ModelPickerSources | null | undefined,
  remember = true,
): string | null {
  const key = routeCanonicalMemoryKey(accountScope, raw, route);
  if (hasSafetyRefusalCatalogProvider(route, sources)) {
    const resolved = canonicalSafetyModelIdForRoute(raw, route, sources);
    if (remember && key && resolved) {
      rememberRouteCanonical(key, resolved);
    }
    return resolved;
  }
  if (key) {
    const remembered = rememberedRouteCanonicals.get(key);
    if (remembered) return remembered;
    const normalizedAgent = normalizeRouteAgentKind(route?.agentKind);
    if (
      normalizedAgent === 'claude-code' ||
      normalizedAgent === 'codex' ||
      normalizedAgent === 'pi'
    ) {
      const wildcardKey = routeCanonicalMemoryKey(accountScope, raw, route, '');
      const wildcardRemembered = wildcardKey
        ? rememberedRouteCanonicals.get(wildcardKey)
        : undefined;
      if (wildcardRemembered) return wildcardRemembered;
    }
  }
  return canonicalSafetyModelId(raw);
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
  if (!projection.errorPersistId && projection.errorRetryText) {
    return `retry-text:${projection.errorRetryText}`;
  }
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
  if (projection.errorRetryText) {
    ids.push(`retry-text:${projection.errorRetryText}`);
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
  if (prev.liveInstanceId === nextLiveId) {
    return prev;
  }
  const isPrevSynthetic =
    prev.liveInstanceId.startsWith('tail-recovery:') ||
    prev.liveInstanceId.startsWith('recovery-client:') ||
    prev.liveInstanceId.startsWith('retry-text:');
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
  if (!nextLiveId) {
    return projection.errorPersistId
      ? { ...prev, liveInstanceId: null, persistedMessageId: projection.errorPersistId }
      : prev;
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

function threadRouteSignature(thread: UnifiedThread): string {
  return [
    thread.model?.trim() ?? '',
    thread.providerId?.trim() ?? '',
    normalizeAgentDeviceId(thread.agentDeviceId, thread.executorId) ?? '',
    normalizeRouteAgentKind(thread.agentKind) ?? '',
  ].join('\u0000');
}

function intentRouteSignature(
  intent: ThreadModelSwitchIntent | null,
  thread: UnifiedThread,
): string {
  if (!intent) return '';
  const deviceId =
    intent.agentDeviceId !== undefined ? intent.agentDeviceId : (thread.agentDeviceId ?? null);
  return [
    intent.model.trim(),
    intent.providerId?.trim() ?? '',
    normalizeAgentDeviceId(deviceId, thread.executorId) ?? '',
    normalizeRouteAgentKind(intent.targetAgentKind) ?? '',
    intent.preparation ?? '',
  ].join('\u0000');
}

function effectiveFallbackRoute(
  thread: UnifiedThread,
  intent: ThreadModelSwitchIntent | null,
): AuthoritativeThreadModelRoute {
  if (intent && intent.preparation !== 'failed') {
    return {
      model: intent.model,
      providerId: intent.providerId ?? null,
      agentDeviceId:
        intent.agentDeviceId !== undefined
          ? intent.agentDeviceId
          : (thread.agentDeviceId ?? null),
      agentKind: intent.targetAgentKind,
    };
  }
  return {
    model: thread.model ?? null,
    providerId: thread.providerId ?? null,
    agentDeviceId: thread.agentDeviceId ?? null,
    agentKind: thread.agentKind ?? null,
  };
}

function unconfirmedSwitchMatchesFallback(
  switched: NonNullable<SafetyRefusalEpisodeState['switchedModel']>,
  switchedCanonical: string,
  fallbackCanonical: string | null,
  thread: UnifiedThread,
  intent: ThreadModelSwitchIntent | null,
): boolean {
  if (fallbackCanonical !== switchedCanonical) return false;
  const baseline = switchedModelBaselines.get(switched);
  if (!baseline?.selectedRoute) return true;
  return authoritativeRouteMatchesSelected(
    effectiveFallbackRoute(thread, intent),
    baseline.selectedRoute,
    thread.executorId,
  );
}

function hasConflictingPostSwitchUpdate(
  switched: NonNullable<SafetyRefusalEpisodeState['switchedModel']>,
  switchedCanonical: string,
  currentThread: UnifiedThread,
  currentIntent: ThreadModelSwitchIntent | null,
  currentThreadSignature: string,
  currentIntentSignature: string,
  currentPersistedCanonical: string | null,
  currentFallbackCanonical: string | null,
): boolean {
  const baseline = switchedModelBaselines.get(switched);
  if (!baseline) return false;
  if (
    currentIntent &&
    currentIntent.preparation !== 'failed' &&
    currentIntentSignature !== baseline.intentSignature
  ) {
    if (currentFallbackCanonical !== null && currentFallbackCanonical !== switchedCanonical) {
      return true;
    }
    const intentRoute: AuthoritativeThreadModelRoute = {
      model: currentIntent.model,
      providerId: currentIntent.providerId ?? null,
      agentDeviceId:
        currentIntent.agentDeviceId !== undefined
          ? currentIntent.agentDeviceId
          : (currentThread.agentDeviceId ?? null),
      agentKind: currentIntent.targetAgentKind,
    };
    if (
      !authoritativeRouteMatchesSelected(
        intentRoute,
        baseline.selectedRoute,
        currentThread.executorId,
      )
    ) {
      return true;
    }
  }
  if (!currentIntent && currentThreadSignature !== baseline.threadSignature) {
    if (currentPersistedCanonical !== null && currentPersistedCanonical !== switchedCanonical) {
      return true;
    }
    const committedRoute: AuthoritativeThreadModelRoute = {
      model: currentThread.model ?? null,
      providerId: currentThread.providerId ?? null,
      agentDeviceId: currentThread.agentDeviceId ?? null,
      agentKind: currentThread.agentKind ?? null,
    };
    if (
      !authoritativeRouteMatchesSelected(
        committedRoute,
        baseline.selectedRoute,
        currentThread.executorId,
      )
    ) {
      return true;
    }
  }
  return false;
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
  const routeWasUnhydrated = !existing.route.providerId;
  const nextProviderId = existing.route.providerId ?? incomingRoute.providerId ?? null;
  const nextAgentDeviceId = routeWasUnhydrated
    ? (existing.route.agentDeviceId ?? incomingRoute.agentDeviceId ?? null)
    : (existing.route.agentDeviceId ?? null);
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
  beginSendDispatch?: (threadId: string) => void;
  endSendDispatch?: (threadId: string) => void;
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
  beginSendDispatch,
  endSendDispatch,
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
  const activeThreadRef = useRef(activeThread);
  activeThreadRef.current = activeThread;
  const modelSwitchIntentRef = useRef(modelSwitchIntent);
  modelSwitchIntentRef.current = modelSwitchIntent;
  const currentThreadSignature = threadRouteSignature(activeThread);
  const currentThreadSignatureRef = useRef(currentThreadSignature);
  currentThreadSignatureRef.current = currentThreadSignature;
  const currentIntentSignature = intentRouteSignature(modelSwitchIntent, activeThread);
  const currentIntentSignatureRef = useRef(currentIntentSignature);
  currentIntentSignatureRef.current = currentIntentSignature;
  const accountScopeRef = useRef(accountScope);
  accountScopeRef.current = accountScope;
  const catalogSourcesRef = useRef(catalogSources);
  catalogSourcesRef.current = catalogSources;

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
  const armedRetryTextRef = useRef<string | null>(null);
  const armedErrorTextRef = useRef<string | null>(null);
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
      resolveCanonicalWithRouteMemory(
        accountScope,
        activeThread.model,
        persistedRoute,
        catalogSources,
      ),
    [accountScope, activeThread.model, persistedRoute, catalogSources],
  );
  const persistedCanonicalRef = useRef<string | null>(persistedCanonicalModel);
  persistedCanonicalRef.current = persistedCanonicalModel;

  const fallbackCanonicalModel = useMemo(() => {
    if (modelSwitchIntent && modelSwitchIntent.preparation !== 'failed') {
      return resolveCanonicalWithRouteMemory(
        accountScope,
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
        catalogSources,
      );
    }
    return persistedCanonicalModel;
  }, [
    accountScope,
    modelSwitchIntent,
    activeThread.agentDeviceId,
    activeThread.executorId,
    persistedCanonicalModel,
    catalogSources,
  ]);
  const fallbackCanonicalModelRef = useRef<string | null>(fallbackCanonicalModel);
  fallbackCanonicalModelRef.current = fallbackCanonicalModel;

  const failedIntentCanonical = useMemo(
    () =>
      modelSwitchIntent?.preparation === 'failed'
        ? resolveCanonicalWithRouteMemory(
            accountScope,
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
            catalogSources,
          )
        : null,
    [accountScope, modelSwitchIntent, activeThread.agentDeviceId, activeThread.executorId, catalogSources],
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
      hasSafetyRefusalCatalogProvider(effectiveRefusedSource.route, catalogSources)
        ? resolveCanonicalWithRouteMemory(
            accountScope,
            effectiveRefusedSource.rawModel,
            effectiveRefusedSource.route,
            catalogSources,
          )
        : null,
    [accountScope, effectiveRefusedSource, catalogSources],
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
        !unconfirmedSwitchMatchesFallback(
          baseSwitched,
          baseSwitchedCanonical,
          fallbackCanonicalModel,
          activeThread,
          modelSwitchIntent,
        )) ||
      hasConflictingPostSwitchUpdate(
        baseSwitched,
        baseSwitchedCanonical,
        activeThread,
        modelSwitchIntent,
        currentThreadSignature,
        currentIntentSignature,
        persistedCanonicalModel,
        fallbackCanonicalModel,
      ));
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
          const wireCanonical = resolveCanonicalWithRouteMemory(
            accountScope,
            harness.wireModelId || item.modelId,
            {
              providerId: item.providerId || null,
              agentDeviceId: item.agentDeviceId ?? null,
              localDeviceId: activeThread.executorId,
              agentKind: harness.id,
            },
            catalogSources,
            false,
          );
          return Boolean(wireCanonical && wireCanonical !== refusedCanonicalModel);
        });
      }
      const itemCanonical = resolveCanonicalWithRouteMemory(
        accountScope,
        item.modelId,
        {
          providerId: item.providerId || null,
          agentDeviceId: item.agentDeviceId ?? null,
          localDeviceId: activeThread.executorId,
          agentKind: item.defaultHarness,
        },
        catalogSources,
        false,
      );
      return Boolean(itemCanonical && itemCanonical !== refusedCanonicalModel);
    });
  }, [accountScope, catalogItems, refusedCanonicalModel, activeThread.executorId, catalogSources]);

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
  const beginSendDispatchRef = useRef(beginSendDispatch);
  beginSendDispatchRef.current = beginSendDispatch;
  const endSendDispatchRef = useRef(endSendDispatch);
  endSendDispatchRef.current = endSendDispatch;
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
      beginSendDispatchRef.current?.(targetThreadId);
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
        endSendDispatchRef.current?.(targetThreadId);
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
      armedRetryTextRef.current = null;
      armedErrorTextRef.current = null;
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
        if (!source || !hasSafetyRefusalCatalogProvider(source.route, catalogSources)) {
          return synced;
        }
        const refined = resolveCanonicalWithRouteMemory(
          accountScope,
          source.rawModel,
          source.route,
          catalogSources,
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
      armedRetryTextRef.current = null;
      armedErrorTextRef.current = null;
    }
  }, [
    accountScope,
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
    catalogSources,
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
    if (
      hasConflictingPostSwitchUpdate(
        switched,
        switchedCanonical,
        activeThread,
        modelSwitchIntent,
        currentThreadSignature,
        currentIntentSignature,
        persistedCanonicalModel,
        fallbackCanonicalModel,
      )
    ) {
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
    if (hostPatchedUnconfirmedSwitches.has(switched)) {
      if (
        unconfirmedSwitchMatchesFallback(
          switched,
          switchedCanonical,
          fallbackCanonicalModel,
          activeThread,
          modelSwitchIntent,
        )
      ) {
        hostPatchedUnconfirmedSwitches.delete(switched);
        confirmedSwitchedModels.add(switched);
        setSwitchSettledSeq((seq) => seq + 1);
        return;
      }
      if (fallbackCanonicalModel !== null) {
        hostPatchedUnconfirmedSwitches.delete(switched);
        armedSelectionReadyRef.current = false;
        armedPickerWasClosedRef.current = false;
        armedRetryTextRef.current = null;
        armedErrorTextRef.current = null;
        updateEpisode((prev) => {
          if (!prev || prev.switchedModel !== switched) return prev;
          const disarmed = disarmSafetyRefusalAutoRetry(prev);
          return disarmed && disarmed.switchedModel !== null
            ? { ...disarmed, switchedModel: null }
            : disarmed;
        });
      }
      return;
    }
    if (fallbackCanonicalModel === switchedCanonical) {
      confirmedSwitchedModels.add(switched);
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
    activeThread,
    modelSwitchIntent,
    currentThreadSignature,
    currentIntentSignature,
    persistedCanonicalModel,
    fallbackCanonicalModel,
    failedIntentCanonical,
    updateEpisode,
  ]);

  const noteModelSwitched = useCallback(
    (targetThreadId: string, wireModel: string, meta?: ModelSwitchSucceededMeta) => {
      if (targetThreadId !== threadIdRef.current) return;
      const resolvedSources = meta?.catalogSources ?? catalogSourcesRef.current;
      const wireCanonical = resolveCanonicalWithRouteMemory(
        accountScopeRef.current,
        wireModel,
        meta?.route ? { ...meta.route, localDeviceId: executorIdRef.current } : null,
        resolvedSources,
      );
      if (!wireCanonical) return;
      const hostPatched = Boolean(meta?.hostPatchedDuringSwitch);
      let authoritativeVerified = false;
      if (hostPatched && meta?.authoritativeRoute !== undefined) {
        const authoritativeCanonical = resolveCanonicalWithRouteMemory(
          accountScopeRef.current,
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
      if (next?.switchedModel) {
        switchedModelBaselines.set(next.switchedModel, {
          threadSignature: currentThreadSignatureRef.current,
          intentSignature: currentIntentSignatureRef.current,
          selectedRoute: meta?.route,
        });
      }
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
        const settledCanonical = resolveCanonicalWithRouteMemory(
          accountScopeRef.current,
          settledModelId,
          settledRoute ? { ...settledRoute, localDeviceId: executorIdRef.current } : null,
          settledSources ?? catalogSourcesRef.current,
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
    const projectionLacksIdentity =
      !currentProjection?.errorInstanceId &&
      !currentProjection?.errorPersistId &&
      !currentProjection?.tailRecovery?.id &&
      !currentProjection?.recoveryClientId;
    if (
      !currentProjection?.errorRetryText ||
      (currentProjection.recoveryClientId ?? null) !== pending.capturedRecoveryClientId ||
      currentProjection.tailRecovery?.id !== pending.capturedTailRecoveryId ||
      (armedRetryTextRef.current !== null &&
        currentProjection.errorRetryText !== armedRetryTextRef.current) ||
      (projectionLacksIdentity &&
        armedErrorTextRef.current !== null &&
        (currentProjection.error ?? null) !== armedErrorTextRef.current)
    ) {
      armedSelectionReadyRef.current = false;
      armedPickerWasClosedRef.current = false;
      armedRetryTextRef.current = null;
      armedErrorTextRef.current = null;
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
    if (
      latestCanonical &&
      hasConflictingPostSwitchUpdate(
        currentEpisode.switchedModel,
        latestCanonical,
        activeThreadRef.current,
        modelSwitchIntentRef.current,
        currentThreadSignatureRef.current,
        currentIntentSignatureRef.current,
        persistedCanonicalRef.current,
        fallbackCanonicalModelRef.current,
      )
    ) {
      hostPatchedUnconfirmedSwitches.delete(currentEpisode.switchedModel);
      armedSelectionReadyRef.current = false;
      armedPickerWasClosedRef.current = false;
      updateEpisode((prev) => {
        if (!prev || prev.sessionId !== sessionKey) return prev;
        const disarmed = disarmSafetyRefusalAutoRetry(prev);
        return disarmed && disarmed.switchedModel === currentEpisode.switchedModel
          ? { ...disarmed, switchedModel: null }
          : disarmed;
      });
      return false;
    }
    if (hostPatchedUnconfirmedSwitches.has(currentEpisode.switchedModel)) {
      if (
        !latestCanonical ||
        !unconfirmedSwitchMatchesFallback(
          currentEpisode.switchedModel,
          latestCanonical,
          fallbackCanonicalModelRef.current,
          activeThreadRef.current,
          modelSwitchIntentRef.current,
        )
      ) {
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
    armedRetryTextRef.current = null;
    armedErrorTextRef.current = null;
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
    armedRetryTextRef.current = currentProjection?.errorRetryText ?? null;
    armedErrorTextRef.current = currentProjection?.error ?? null;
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
    armedRetryTextRef.current = null;
    armedErrorTextRef.current = null;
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
