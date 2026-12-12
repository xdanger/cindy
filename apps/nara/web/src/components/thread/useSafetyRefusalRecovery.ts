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
import type { ModelPickerItem, ModelSelectionState } from '../../modelPicker';
import { canonicalSafetyModelId } from '../../safetyRefusalModel';
import type {
  ThreadInputProjection,
  ThreadModelSwitchIntent,
  UnifiedThread,
} from '../../types';
import { formatErrorMessage } from './types';
import type { ModelSwitchSettleOutcome } from './useThreadModelSwitchQueue';

const MAX_REMEMBERED_EPISODES = 64;
const rememberedEpisodes = new Map<string, SafetyRefusalEpisodeState>();
const confirmedSwitchedModels = new WeakSet<
  NonNullable<SafetyRefusalEpisodeState['switchedModel']>
>();

export function clearSafetyRefusalEpisodeMemory(): void {
  rememberedEpisodes.clear();
}

function rememberEpisode(storageKey: string, next: SafetyRefusalEpisodeState | null): void {
  rememberedEpisodes.delete(storageKey);
  if (!next) return;
  const stored = next.pendingAutoRetry ? { ...next, pendingAutoRetry: null } : next;
  rememberedEpisodes.set(storageKey, stored);
  if (rememberedEpisodes.size > MAX_REMEMBERED_EPISODES) {
    const oldest = rememberedEpisodes.keys().next().value;
    if (oldest !== undefined) rememberedEpisodes.delete(oldest);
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
    meta?: { hostPatchedDuringSwitch?: boolean; deferred?: boolean },
  ) => void;
  noteModelSwitchSettled: (
    threadId: string,
    outcome: ModelSwitchSettleOutcome,
    modelId?: string,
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

  const safetyRefusalError = isSafetyRefusalError(
    inputProjection?.error,
    inputProjection?.errorReason,
  );
  const safetyRefusalErrorRef = useRef(safetyRefusalError);
  safetyRefusalErrorRef.current = safetyRefusalError;
  const isLiveSafetyRefusalActive =
    safetyRefusalError && !isStreaming && !inTurn && !awaitingTurnStart && !autoContinueWaitActive;
  const liveInstanceId = isLiveSafetyRefusalActive
    ? (inputProjection?.errorInstanceId ??
        (inputProjection?.tailRecovery?.id
          ? `tail-recovery:${inputProjection.tailRecovery.id}`
          : inputProjection?.recoveryClientId
            ? `recovery-client:${inputProjection.recoveryClientId}`
            : null))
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
  const optimisticModelSelectionRef = useRef(optimisticModelSelection);
  optimisticModelSelectionRef.current = optimisticModelSelection;

  const persistedCanonicalModel = useMemo(
    () => canonicalSafetyModelId(activeThread.model),
    [activeThread.model],
  );
  const persistedCanonicalRef = useRef<string | null>(persistedCanonicalModel);
  persistedCanonicalRef.current = persistedCanonicalModel;

  const fallbackEffectiveModelId =
    modelSwitchIntent && modelSwitchIntent.preparation !== 'failed'
      ? modelSwitchIntent.model
      : (activeThread.model ?? null);
  const fallbackCanonicalModel = useMemo(
    () => canonicalSafetyModelId(fallbackEffectiveModelId),
    [fallbackEffectiveModelId],
  );
  const fallbackCanonicalModelRef = useRef<string | null>(fallbackCanonicalModel);
  fallbackCanonicalModelRef.current = fallbackCanonicalModel;

  const failedIntentCanonical =
    modelSwitchIntent?.preparation === 'failed'
      ? canonicalSafetyModelId(modelSwitchIntent.model)
      : null;
  const failedIntentCanonicalRef = useRef<string | null>(failedIntentCanonical);
  failedIntentCanonicalRef.current = failedIntentCanonical;

  const baseEpisode =
    episode?.sessionId === sessionKey ? episode : (rememberedEpisodes.get(storageKey) ?? null);
  const effectiveEpisode =
    baseEpisode &&
    baseEpisode.switchedModel &&
    failedIntentCanonical &&
    canonicalSafetyModelId(baseEpisode.switchedModel.model) === failedIntentCanonical
      ? { ...baseEpisode, switchedModel: null }
      : baseEpisode;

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
      const itemCanonical = canonicalSafetyModelId(item.modelId);
      if (itemCanonical && itemCanonical !== refusedCanonicalModel) return true;
      return item.harnesses.some((harness) => {
        const wireCanonical = canonicalSafetyModelId(harness.wireModelId || item.modelId);
        return Boolean(wireCanonical && wireCanonical !== refusedCanonicalModel);
      });
    });
  }, [catalogItems, refusedCanonicalModel]);

  const effectiveModelId = effectiveSafetyRefusalModelId(
    effectiveEpisode,
    sessionKey,
    activeSafetyRefusal,
    fallbackEffectiveModelId,
  );
  const currentCanonicalModel = useMemo(
    () => canonicalSafetyModelId(effectiveModelId),
    [effectiveModelId],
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

  const isBusyOrRunning =
    isStreaming ||
    inTurn ||
    awaitingTurnStart ||
    hasPendingModelSwitch(sessionKey) ||
    Boolean(optimisticModelSelection);

  const hasInputProjection = inputProjection !== null;

  useEffect(() => {
    if (!hasInputProjection || (safetyRefusalError && !isLiveSafetyRefusalActive)) {
      armedSelectionReadyRef.current = false;
      updateEpisode(disarmSafetyRefusalAutoRetry, storageKey, sessionKey);
      return;
    }
    const next = updateEpisode(
      (prev) =>
        syncSafetyRefusalEpisode(prev, {
          sessionId: sessionKey,
          active: activeSafetyRefusal,
          persistedCanonicalModel,
          stagedSelectionKey: null,
          isBusyOrRunning,
        }),
      storageKey,
      sessionKey,
    );
    if (!next?.pendingAutoRetry) {
      armedSelectionReadyRef.current = false;
    }
  }, [
    hasInputProjection,
    safetyRefusalError,
    isLiveSafetyRefusalActive,
    storageKey,
    sessionKey,
    activeSafetyRefusal,
    persistedCanonicalModel,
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
      updateEpisode((prev) =>
        prev && prev.switchedModel === switched ? { ...prev, switchedModel: null } : prev,
      );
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
    fallbackCanonicalModel,
    failedIntentCanonical,
    updateEpisode,
  ]);

  const noteModelSwitched = useCallback(
    (
      targetThreadId: string,
      wireModel: string,
      meta?: { hostPatchedDuringSwitch?: boolean; deferred?: boolean },
    ) => {
      if (targetThreadId !== threadIdRef.current) return;
      const wireCanonical = canonicalSafetyModelId(wireModel);
      if (meta?.hostPatchedDuringSwitch && !meta.deferred) {
        const authoritativeCanonical = fallbackCanonicalModelRef.current;
        if (
          authoritativeCanonical !== null &&
          wireCanonical !== null &&
          authoritativeCanonical !== wireCanonical
        ) {
          armedSelectionReadyRef.current = false;
          updateEpisode((prev) => {
            if (!prev || prev.sessionId !== targetThreadId) return prev;
            const disarmed = disarmSafetyRefusalAutoRetry(prev);
            return disarmed && disarmed.switchedModel !== null
              ? { ...disarmed, switchedModel: null }
              : disarmed;
          });
          return;
        }
      }
      const next = updateEpisode((prev) =>
        noteSafetyRefusalModelSwitchedInEpisode(prev, {
          sessionId: targetThreadId,
          active: activeRef.current,
          fallbackRefusedCanonicalModel: persistedCanonicalRef.current,
          modelId: wireModel,
        }),
      );
      if (meta?.hostPatchedDuringSwitch && !meta.deferred && next?.switchedModel) {
        confirmedSwitchedModels.add(next.switchedModel);
      }
      if (next && next.sessionId === targetThreadId && next.pendingAutoRetry) {
        armedSelectionReadyRef.current = true;
      }
    },
    [updateEpisode],
  );

  const noteModelSwitchSettled = useCallback(
    (targetThreadId: string, outcome: ModelSwitchSettleOutcome, settledModelId?: string) => {
      if (targetThreadId !== threadIdRef.current) return;
      if (outcome === 'failed') {
        armedSelectionReadyRef.current = false;
        updateEpisode(disarmSafetyRefusalAutoRetry);
      } else if (outcome === 'noop') {
        const switchedCanonical = canonicalSafetyModelId(
          episodeRef.current?.switchedModel?.model,
        );
        const settledCanonical = canonicalSafetyModelId(settledModelId);
        if (!switchedCanonical || settledCanonical !== switchedCanonical) {
          armedSelectionReadyRef.current = false;
        }
      }
      setSwitchSettledSeq((seq) => seq + 1);
    },
    [updateEpisode],
  );

  const triggerPendingAutoRetry = useCallback((): boolean => {
    const rawEpisode = episodeRef.current;
    if (!rawEpisode || rawEpisode.sessionId !== sessionKey || !rawEpisode.pendingAutoRetry) {
      return false;
    }
    const pending = rawEpisode.pendingAutoRetry;
    const active = activeRef.current;
    if (!active) {
      armedSelectionReadyRef.current = false;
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
    if (!hasSwitchedSafetyRefusalModel(currentEpisode, sessionKey, active, latestCanonical)) {
      armedSelectionReadyRef.current = false;
      return false;
    }
    armedSelectionReadyRef.current = false;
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
    updateEpisode((prev) =>
      armSafetyRefusalAutoRetry(prev, {
        sessionId: sessionKey,
        active,
        fallbackRefusedCanonicalModel: persistedCanonicalRef.current,
        capturedRecoveryClientId: currentProjection?.recoveryClientId ?? null,
        capturedTailRecoveryId: currentProjection?.tailRecovery?.id,
      }),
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
