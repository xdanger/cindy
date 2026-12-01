import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { api } from './api';
import type { MarkdownComposerHandle } from './components/MarkdownComposer';
import {
  EMPTY_SLASH_COMMANDS,
  PI_RUNTIME_SKILL_RETRY_DELAYS_MS,
  buildSlashCommandCacheKey,
  filterSlashCommands,
  firstAvailableSlashCommandIndex,
  getSlashCommandCacheGeneration,
  hasAvailableSlashCommand,
  hasUnavailableProjectSkillPreview,
  isSlashCommandUnavailable,
  leadingSlashInvocation,
  nextAvailableSlashCommandIndex,
  readSlashCommandCache,
  reconcileSlashCommandsRefresh,
  resolveSlashMessageForSend,
  writeSlashCommandCache,
  type NaraPiRuntimeCommandStatus,
  type NaraSlashCommand,
  type SlashCommandRange,
} from './slashCommands';
import type { SlashTriggerState } from './slashCommandEditor';

export interface UseSlashCommandsOptions {
  enabled: boolean;
  accountScope?: string | null;
  executorId: string | null | undefined;
  agentKind: string | null | undefined;
  workingDir?: string | null;
  sessionId?: string | null;
  remoteHostId?: string | null;
  pluginEngineActive?: boolean;
  agentDeviceId?: string | null;
  composerRef: RefObject<MarkdownComposerHandle | null>;
}

export interface ResolvedSlashSendPayload {
  text: string;
  slashCommandRanges?: SlashCommandRange[];
  /** True when the account, modal, or thread context changed while awaiting a cold catalog. */
  cancelled?: boolean;
}

export function slashCommandOptionId(listboxId: string, index: number): string {
  return `${listboxId}-opt-${index}`;
}

export interface UseSlashCommandsResult {
  commands: NaraSlashCommand[];
  availableCommands: NaraSlashCommand[];
  filteredCommands: NaraSlashCommand[];
  trigger: SlashTriggerState;
  open: boolean;
  loading: boolean;
  focusedIndex: number;
  listboxId: string;
  activeOptionId: string | undefined;
  setFocusedIndex: (index: number) => void;
  onTriggerChange: (next: SlashTriggerState) => void;
  onSelectCommand: (command: NaraSlashCommand) => void;
  onClosePalette: () => void;
  onKeyDownIntercept: (event: KeyboardEvent) => boolean;
  resolveSendPayload: (
    text: string,
    opts?: { isNewThread?: boolean },
  ) => Promise<ResolvedSlashSendPayload>;
}

export function useSlashCommands(options: UseSlashCommandsOptions): UseSlashCommandsResult {
  const {
    enabled,
    accountScope,
    executorId,
    agentKind,
    workingDir,
    sessionId,
    remoteHostId,
    pluginEngineActive = false,
    agentDeviceId,
    composerRef,
  } = options;

  const trimmedExecutorId = executorId?.trim() ?? '';
  const effectiveAgentKind = agentKind?.trim() || 'claude-code';
  const contextReady = Boolean(enabled && trimmedExecutorId);

  const cacheKey = useMemo(
    () =>
      contextReady
        ? buildSlashCommandCacheKey({
            accountScope,
            executorId: trimmedExecutorId,
            agentKind: effectiveAgentKind,
            workingDir,
            sessionId,
            remoteHostId,
            pluginEngineActive,
            agentDeviceId,
          })
        : '',
    [
      contextReady,
      accountScope,
      trimmedExecutorId,
      effectiveAgentKind,
      workingDir,
      sessionId,
      remoteHostId,
      pluginEngineActive,
      agentDeviceId,
    ],
  );

  const [rosterState, setRosterState] = useState<{
    key: string;
    commands: NaraSlashCommand[];
    piRuntimeStatus: NaraPiRuntimeCommandStatus | null;
    loading: boolean;
    settled: boolean;
    refreshTick: number;
  }>(() => {
    if (!cacheKey) {
      return {
        key: '',
        commands: EMPTY_SLASH_COMMANDS,
        piRuntimeStatus: null,
        loading: false,
        settled: false,
        refreshTick: 0,
      };
    }
    const cached = readSlashCommandCache(cacheKey);
    return cached
      ? {
          key: cacheKey,
          commands: cached.commands,
          piRuntimeStatus: cached.piRuntimeStatus ?? null,
          loading: false,
          settled: true,
          refreshTick: 0,
        }
      : {
          key: cacheKey,
          commands: EMPTY_SLASH_COMMANDS,
          piRuntimeStatus: null,
          loading: true,
          settled: false,
          refreshTick: 0,
        };
  });

  const [trigger, setTrigger] = useState<SlashTriggerState>({ kind: 'none' });
  const [suppressedAt, setSuppressedAt] = useState<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const listboxId = useId();

  const mountedRef = useRef(true);
  const contextReadyRef = useRef(contextReady);
  contextReadyRef.current = contextReady;
  const cacheKeyRef = useRef(cacheKey);
  cacheKeyRef.current = cacheKey;
  const accountScopeRef = useRef(accountScope ?? null);
  accountScopeRef.current = accountScope ?? null;
  const loadSeqRef = useRef(0);
  const piRetryAttemptRef = useRef(0);
  const inFlightRef = useRef<{
    key: string;
    promise: Promise<NaraSlashCommand[]>;
  } | null>(null);
  const rosterStateRef = useRef(rosterState);
  rosterStateRef.current = rosterState;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      inFlightRef.current = null;
    };
  }, []);

  const reloadCommands = useCallback(
    (opts?: { forceReload?: boolean; coalesceInFlight?: boolean }): Promise<NaraSlashCommand[]> => {
      if (!contextReady || !cacheKey) {
        loadSeqRef.current += 1;
        inFlightRef.current = null;
        setRosterState({
          key: '',
          commands: EMPTY_SLASH_COMMANDS,
          piRuntimeStatus: null,
          loading: false,
          settled: false,
          refreshTick: 0,
        });
        return Promise.resolve(EMPTY_SLASH_COMMANDS);
      }

      if (opts?.coalesceInFlight !== false && inFlightRef.current?.key === cacheKey) {
        return inFlightRef.current.promise;
      }

      const seq = ++loadSeqRef.current;
      const cacheGen = getSlashCommandCacheGeneration();
      const cached = readSlashCommandCache(cacheKey);

      setRosterState((prev) => {
        if (prev.key === cacheKey && (prev.commands.length > 0 || !prev.loading)) {
          return prev;
        }
        if (cached) {
          return {
            key: cacheKey,
            commands: cached.commands,
            piRuntimeStatus: cached.piRuntimeStatus ?? null,
            loading: false,
            settled: true,
            refreshTick: prev.key === cacheKey ? prev.refreshTick : 0,
          };
        }
        return {
          key: cacheKey,
          commands: EMPTY_SLASH_COMMANDS,
          piRuntimeStatus: null,
          loading: true,
          settled: false,
          refreshTick: prev.key === cacheKey ? prev.refreshTick : 0,
        };
      });

      const request = api
        .listSlashCommands({
          executorId: trimmedExecutorId,
          agentKind: effectiveAgentKind,
          workingDir: workingDir ?? null,
          sessionId: sessionId ?? null,
          remoteHostId: remoteHostId ?? null,
          pluginEngineActive,
          agentDeviceId: agentDeviceId ?? null,
          forceReload: opts?.forceReload,
        })
        .then((res) => {
          if (inFlightRef.current?.promise === request) {
            inFlightRef.current = null;
          }
          // Discard results from an invalidated account generation or superseded request.
          if (cacheGen !== getSlashCommandCacheGeneration() || loadSeqRef.current !== seq) {
            return EMPTY_SLASH_COMMANDS;
          }
          const reconciled = reconcileSlashCommandsRefresh(readSlashCommandCache(cacheKey), res);
          // Only cache when at least one source succeeded (or a previous snapshot was preserved).
          const anySucceeded =
            reconciled.builtinOk !== false || reconciled.skillOk !== false;
          if (anySucceeded) {
            writeSlashCommandCache(cacheKey, reconciled, cacheGen);
          }
          setRosterState((prev) => ({
            key: cacheKey,
            commands: reconciled.commands,
            piRuntimeStatus: reconciled.piRuntimeStatus ?? null,
            loading: false,
            settled: true,
            refreshTick: (prev.key === cacheKey ? prev.refreshTick : 0) + 1,
          }));
          return reconciled.commands;
        })
        .catch(() => {
          if (inFlightRef.current?.promise === request) {
            inFlightRef.current = null;
          }
          if (cacheGen !== getSlashCommandCacheGeneration() || loadSeqRef.current !== seq) {
            return EMPTY_SLASH_COMMANDS;
          }
          const fallback = readSlashCommandCache(cacheKey)?.commands ?? EMPTY_SLASH_COMMANDS;
          setRosterState((prev) =>
            prev.key === cacheKey
              ? { ...prev, loading: false, settled: true, refreshTick: prev.refreshTick + 1 }
              : {
                  key: cacheKey,
                  commands: fallback,
                  piRuntimeStatus: null,
                  loading: false,
                  settled: true,
                  refreshTick: 1,
                },
          );
          return fallback;
        });

      inFlightRef.current = { key: cacheKey, promise: request };
      return request;
    },
    [
      contextReady,
      cacheKey,
      trimmedExecutorId,
      effectiveAgentKind,
      workingDir,
      sessionId,
      remoteHostId,
      pluginEngineActive,
      agentDeviceId,
    ],
  );

  useEffect(() => {
    piRetryAttemptRef.current = 0;
    void reloadCommands({ coalesceInFlight: false });
  }, [reloadCommands]);

  const commands = rosterState.key === cacheKey ? rosterState.commands : EMPTY_SLASH_COMMANDS;
  const loading = rosterState.key === cacheKey ? rosterState.loading : contextReady;
  const piRuntimeStatus = rosterState.key === cacheKey ? rosterState.piRuntimeStatus : null;
  const refreshTick = rosterState.key === cacheKey ? rosterState.refreshTick : 0;

  const availableCommands = useMemo(
    () => commands.filter((command) => !isSlashCommandUnavailable(command)),
    [commands],
  );

  // Clear Esc suppression when trigger goes away or its position moves.
  useEffect(() => {
    if (trigger.kind === 'none') {
      if (suppressedAt !== null) setSuppressedAt(null);
      return;
    }
    if (suppressedAt !== null && suppressedAt !== trigger.from) {
      setSuppressedAt(null);
    }
  }, [trigger, suppressedAt]);

  // Close palette cleanly when disabled/context lost.
  useEffect(() => {
    if (!contextReady && trigger.kind !== 'none') {
      setTrigger({ kind: 'none' });
      setSuppressedAt(null);
    }
  }, [contextReady, trigger.kind]);

  const open = contextReady && trigger.kind === 'slash' && suppressedAt !== trigger.from;

  const filteredCommands = useMemo(
    () =>
      trigger.kind === 'slash'
        ? filterSlashCommands(commands, trigger.query)
        : EMPTY_SLASH_COMMANDS,
    [commands, trigger],
  );

  // Keep focusedIndex clamped and pointing at an available command when filtered list changes.
  useEffect(() => {
    setFocusedIndex((current) =>
      current < 0 ||
      current >= filteredCommands.length ||
      (filteredCommands[current] && isSlashCommandUnavailable(filteredCommands[current]!))
        ? firstAvailableSlashCommandIndex(filteredCommands)
        : current,
    );
  }, [filteredCommands]);

  // Silent background refresh when `/` palette opens, coalescing with any in-flight lookup for the same scope.
  useEffect(() => {
    if (!open) return;
    void reloadCommands({ forceReload: true, coalesceInFlight: true });
  }, [open, reloadCommands]);

  // Retry while Pi runtime capabilities or project skills are still loading, advancing
  // on every settled refresh tick even when a failed refresh preserves the prior snapshot.
  useEffect(() => {
    if (!open) {
      piRetryAttemptRef.current = 0;
      return;
    }
    if (effectiveAgentKind !== 'pi' || !sessionId) return;
    if (inFlightRef.current?.key === cacheKey) return;
    const waitingForRuntime = piRuntimeStatus === 'pending';
    const waitingForProjectSkills = hasUnavailableProjectSkillPreview(commands);
    if (!waitingForRuntime && !waitingForProjectSkills) return;
    const attempt = piRetryAttemptRef.current;
    if (attempt >= PI_RUNTIME_SKILL_RETRY_DELAYS_MS.length) return;
    piRetryAttemptRef.current = attempt + 1;
    const timer = window.setTimeout(() => {
      void reloadCommands({ forceReload: true, coalesceInFlight: true });
    }, PI_RUNTIME_SKILL_RETRY_DELAYS_MS[attempt]);
    return () => window.clearTimeout(timer);
  }, [
    open,
    cacheKey,
    effectiveAgentKind,
    sessionId,
    piRuntimeStatus,
    commands,
    refreshTick,
    reloadCommands,
  ]);

  const onClosePalette = useCallback(() => {
    if (trigger.kind === 'slash') {
      setSuppressedAt(trigger.from);
    }
  }, [trigger]);

  const onSelectCommand = useCallback(
    (command: NaraSlashCommand) => {
      if (trigger.kind !== 'slash' || isSlashCommandUnavailable(command)) return;
      composerRef.current?.insertSlashCommand(trigger, command);
    },
    [composerRef, trigger],
  );

  const onKeyDownIntercept = useCallback(
    (event: KeyboardEvent): boolean => {
      if (!open || trigger.kind !== 'slash') return false;
      if (event.altKey || event.ctrlKey || event.metaKey) return false;
      switch (event.key) {
        case 'ArrowDown':
          if (filteredCommands.length === 0) return false;
          event.preventDefault();
          event.stopPropagation();
          setFocusedIndex((current) => nextAvailableSlashCommandIndex(filteredCommands, current, 1));
          return true;
        case 'ArrowUp':
          if (filteredCommands.length === 0) return false;
          event.preventDefault();
          event.stopPropagation();
          setFocusedIndex((current) => nextAvailableSlashCommandIndex(filteredCommands, current, -1));
          return true;
        case 'Enter':
        case 'Tab': {
          // Preserve Shift+Enter (newline) and Shift+Tab (backward focus traversal).
          if (event.shiftKey) return false;
          event.preventDefault();
          event.stopPropagation();
          const focused = filteredCommands[focusedIndex];
          if (!focused) {
            setSuppressedAt(trigger.from);
            return true;
          }
          if (isSlashCommandUnavailable(focused)) {
            setFocusedIndex(firstAvailableSlashCommandIndex(filteredCommands));
            if (!hasAvailableSlashCommand(filteredCommands)) {
              setSuppressedAt(trigger.from);
            }
            return true;
          }
          onSelectCommand(focused);
          return true;
        }
        case 'Escape':
          event.preventDefault();
          event.stopPropagation();
          setSuppressedAt(trigger.from);
          return true;
        default:
          return false;
      }
    },
    [open, trigger, filteredCommands, focusedIndex, onSelectCommand],
  );

  const resolveSendPayload = useCallback(
    async (text: string, opts?: { isNewThread?: boolean }): Promise<ResolvedSlashSendPayload> => {
      const leading = leadingSlashInvocation(text);
      if (!leading) {
        return { text };
      }
      const startKey = cacheKey;
      const startAccount = accountScope ?? null;
      const startGen = getSlashCommandCacheGeneration();
      const isContextStale = () =>
        !mountedRef.current ||
        !contextReadyRef.current ||
        cacheKeyRef.current !== startKey ||
        accountScopeRef.current !== startAccount ||
        getSlashCommandCacheGeneration() !== startGen;

      const sameContext = rosterStateRef.current.key === startKey;
      let effectiveCommands = sameContext
        ? rosterStateRef.current.commands
        : EMPTY_SLASH_COMMANDS;
      let catalogSettled = sameContext && rosterStateRef.current.settled;
      const lower = leading.name.toLowerCase();
      const matchedInCache = effectiveCommands.find(
        (command) =>
          command.name.toLowerCase() === lower ||
          (command.kind === 'agent-skill' &&
            command.runtimeCommandName?.toLowerCase() === lower),
      );
      // Use the warm settled catalog immediately when it already resolves the command so a slow
      // background refresh opened by `/` never stalls message submission. Only wait when the
      // catalog is cold or the cached snapshot cannot resolve the leading command yet.
      const canUseCachedImmediately =
        catalogSettled &&
        matchedInCache !== undefined &&
        !isSlashCommandUnavailable(matchedInCache);
      if (!canUseCachedImmediately && contextReady && startKey) {
        if (inFlightRef.current?.key === startKey) {
          effectiveCommands = await inFlightRef.current.promise;
        } else if (!sameContext || !rosterStateRef.current.settled) {
          effectiveCommands = await reloadCommands({ coalesceInFlight: true });
        }
        if (isContextStale()) {
          return { text, cancelled: true };
        }
        catalogSettled =
          rosterStateRef.current.key === startKey && rosterStateRef.current.settled;
      }
      return resolveSlashMessageForSend(text, effectiveCommands, {
        agentKind: effectiveAgentKind,
        isNewThread: opts?.isNewThread,
        catalogSettled,
      });
    },
    [accountScope, cacheKey, contextReady, effectiveAgentKind, reloadCommands],
  );

  const activeOptionId =
    open && filteredCommands[focusedIndex]
      ? slashCommandOptionId(listboxId, focusedIndex)
      : undefined;

  return {
    commands,
    availableCommands,
    filteredCommands,
    trigger,
    open,
    loading,
    focusedIndex,
    listboxId,
    activeOptionId,
    setFocusedIndex,
    onTriggerChange: setTrigger,
    onSelectCommand,
    onClosePalette,
    onKeyDownIntercept,
    resolveSendPayload,
  };
}
