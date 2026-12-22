import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { api } from './api';
import { AsyncScope, SingleFlight } from './asyncPrimitives';
import type { MarkdownComposerHandle } from './components/MarkdownComposer';
import {
  EMPTY_SLASH_COMMANDS,
  PI_RUNTIME_SKILL_RETRY_DELAYS_MS,
  buildSlashCommandCacheKey,
  filterSlashCommands,
  firstAvailableSlashCommandIndex,
  getSlashCommandCacheGeneration,
  getSlashCommandDeviceGeneration,
  hasAvailableSlashCommand,
  hasUnavailableProjectSkillPreview,
  isSlashCommandUnavailable,
  leadingSlashInvocation,
  nextAvailableSlashCommandIndex,
  readSlashCommandCache,
  readSlashCommandCacheEntry,
  reconcileSlashCommandsRefresh,
  resolveSlashMessageForSend,
  subscribeSlashCommandInvalidations,
  writeSlashCommandCache,
  type ListSlashCommandsResult,
  type NaraDesktopSlashCommand,
  type NaraPiRuntimeCommandStatus,
  type NaraSlashCommand,
  type SlashCommandRange,
} from './slashCommands';
import type { SlashTriggerState } from './slashCommandEditor';

const TTL_CACHE_HIT_REASON = Symbol('slash-ttl-cache-hit');
const NO_SESSION_COMMANDS: readonly NaraDesktopSlashCommand[] = [];

export function unclaimedSessionCommands(
  sessionCommands: readonly NaraDesktopSlashCommand[],
  roster: readonly NaraSlashCommand[],
): NaraDesktopSlashCommand[] {
  const claimed = new Set<string>();
  for (const command of roster) {
    claimed.add(command.name.toLowerCase());
    if (command.kind === 'agent-skill' && command.runtimeCommandName) {
      claimed.add(command.runtimeCommandName.toLowerCase());
    }
  }
  return sessionCommands.filter((command) => !claimed.has(command.name.toLowerCase()));
}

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
  sessionCommands?: readonly NaraDesktopSlashCommand[];
  onRunSessionCommand?: (name: string, trigger: { from: number; query: string }) => boolean;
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
  ownsCommand: (name: string) => Promise<boolean>;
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
    sessionCommands = NO_SESSION_COMMANDS,
    onRunSessionCommand,
  } = options;

  const trimmedExecutorId = executorId?.trim() ?? '';
  const trimmedAgentDeviceId = agentDeviceId?.trim() ?? '';
  const effectiveAgentKind = agentKind?.trim() || 'claude-code';
  const contextReady = Boolean(enabled && trimmedExecutorId);

  const isPiCatalogPending = useCallback(
    (result: Pick<ListSlashCommandsResult, 'commands' | 'piRuntimeStatus'>): boolean =>
      effectiveAgentKind === 'pi' &&
      Boolean(sessionId) &&
      (result.piRuntimeStatus === 'pending' || hasUnavailableProjectSkillPreview(result.commands)),
    [effectiveAgentKind, sessionId],
  );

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
  const [loads] = useState(() => ({
    scope: new AsyncScope(),
    flight: new SingleFlight<string, NaraSlashCommand[]>(),
  }));
  const piRetryAttemptRef = useRef(0);
  const rosterStateRef = useRef(rosterState);
  rosterStateRef.current = rosterState;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loads.scope.reset();
      loads.flight.clear();
    };
  }, [loads]);

  const reloadCommands = useCallback(
    (opts?: {
      forceReload?: boolean;
      coalesceInFlight?: boolean;
      bypassTtl?: boolean;
    }): Promise<NaraSlashCommand[]> => {
      if (!contextReady || !cacheKey) {
        loads.scope.reset();
        loads.flight.clear();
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

      if (!opts?.bypassTtl) {
        const cachedEntry = readSlashCommandCacheEntry(cacheKey);
        if (cachedEntry?.fresh && !isPiCatalogPending(cachedEntry.result)) {
          const freshResult = cachedEntry.result;
          const nextState = {
            key: cacheKey,
            commands: freshResult.commands,
            piRuntimeStatus: freshResult.piRuntimeStatus ?? null,
            loading: false,
            settled: true,
            refreshTick: rosterStateRef.current.key === cacheKey ? rosterStateRef.current.refreshTick : 0,
          };
          rosterStateRef.current = nextState;
          loads.scope.reset(TTL_CACHE_HIT_REASON);
          loads.flight.clear();
          setRosterState((prev) => {
            if (
              prev.key === cacheKey &&
              prev.commands === freshResult.commands &&
              prev.piRuntimeStatus === (freshResult.piRuntimeStatus ?? null) &&
              !prev.loading &&
              prev.settled
            ) {
              return prev;
            }
            return {
              key: cacheKey,
              commands: freshResult.commands,
              piRuntimeStatus: freshResult.piRuntimeStatus ?? null,
              loading: false,
              settled: true,
              refreshTick: prev.key === cacheKey ? prev.refreshTick : 0,
            };
          });
          return Promise.resolve(freshResult.commands);
        }
      }

      const mode = opts?.coalesceInFlight !== false ? 'join' : 'replace';
      if (mode === 'join') {
        const existing = loads.flight.get(cacheKey);
        if (existing) return existing;
      }
      loads.flight.clear();
      return loads.flight.run(
        cacheKey,
        () => {
          const token = loads.scope.enter();
          const cacheGen = getSlashCommandCacheGeneration();
          const expectedDeviceGenerations: Array<readonly [string, number]> = [
            [trimmedExecutorId, getSlashCommandDeviceGeneration(trimmedExecutorId)],
            ...(trimmedAgentDeviceId && trimmedAgentDeviceId !== trimmedExecutorId
              ? [[trimmedAgentDeviceId, getSlashCommandDeviceGeneration(trimmedAgentDeviceId)] as const]
              : []),
          ];
          const isGenerationCurrent = () =>
            cacheGen === getSlashCommandCacheGeneration() &&
            expectedDeviceGenerations.every(
              ([devId, expectedGen]) => getSlashCommandDeviceGeneration(devId) === expectedGen,
            );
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
          const request = api.listSlashCommands({
            executorId: trimmedExecutorId,
            agentKind: effectiveAgentKind,
            workingDir: workingDir ?? null,
            sessionId: sessionId ?? null,
            remoteHostId: remoteHostId ?? null,
            pluginEngineActive,
            agentDeviceId: agentDeviceId ?? null,
            forceReload: opts?.forceReload,
          });
          let onAbort: (() => void) | null = null;
          const raced = new Promise<
            | { aborted: true }
            | { aborted: false; ok: true; res: ListSlashCommandsResult }
            | { aborted: false; ok: false }
          >((resolve) => {
            if (token.signal.aborted) {
              resolve({ aborted: true });
              return;
            }
            onAbort = () => resolve({ aborted: true });
            token.signal.addEventListener('abort', onAbort, { once: true });
            request.then(
              (res) => resolve({ aborted: false, ok: true, res }),
              () => resolve({ aborted: false, ok: false }),
            );
          });
          return raced.then((outcome) => {
            if (onAbort) {
              token.signal.removeEventListener('abort', onAbort);
            }
            if (!isGenerationCurrent()) {
              return EMPTY_SLASH_COMMANDS;
            }
            if (outcome.aborted || !token.isCurrent()) {
              if (
                token.signal.reason === TTL_CACHE_HIT_REASON &&
                mountedRef.current &&
                contextReadyRef.current &&
                cacheKeyRef.current === cacheKey
              ) {
                const freshEntry = readSlashCommandCacheEntry(cacheKey);
                if (freshEntry?.fresh && !isPiCatalogPending(freshEntry.result)) {
                  return freshEntry.result.commands;
                }
              }
              return EMPTY_SLASH_COMMANDS;
            }
            if (!outcome.ok) {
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
            }
            const res = outcome.res;
            const reconciled = reconcileSlashCommandsRefresh(readSlashCommandCache(cacheKey), res);
            const incomingHadData = res.builtinOk !== false || res.skillOk !== false;
            const isFreshSnapshot =
              res.builtinOk !== false &&
              res.skillOk !== false &&
              !isPiCatalogPending(reconciled);
            if (incomingHadData && (reconciled.builtinOk !== false || reconciled.skillOk !== false)) {
              writeSlashCommandCache(cacheKey, reconciled, cacheGen, {
                fresh: isFreshSnapshot,
                expectedDeviceGenerations,
              });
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
          });
        },
        { mode },
      );
    },
    [
      contextReady,
      cacheKey,
      trimmedExecutorId,
      trimmedAgentDeviceId,
      effectiveAgentKind,
      workingDir,
      sessionId,
      remoteHostId,
      pluginEngineActive,
      agentDeviceId,
      isPiCatalogPending,
      loads,
    ],
  );

  useEffect(() => {
    piRetryAttemptRef.current = 0;
    void reloadCommands({ coalesceInFlight: false });
  }, [reloadCommands]);

  const roster = rosterState.key === cacheKey ? rosterState.commands : EMPTY_SLASH_COMMANDS;
  const loading = rosterState.key === cacheKey ? rosterState.loading : contextReady;
  const piRuntimeStatus = rosterState.key === cacheKey ? rosterState.piRuntimeStatus : null;
  const refreshTick = rosterState.key === cacheKey ? rosterState.refreshTick : 0;

  const ownCommands = useMemo(
    () =>
      contextReady && !loading
        ? unclaimedSessionCommands(sessionCommands, roster)
        : NO_SESSION_COMMANDS,
    [contextReady, loading, roster, sessionCommands],
  );
  const commands = useMemo(
    () => (ownCommands.length > 0 ? [...ownCommands, ...roster] : roster),
    [ownCommands, roster],
  );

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
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    if (!contextReady || !cacheKey) return;
    return subscribeSlashCommandInvalidations((event) => {
      if (
        event.kind === 'device' &&
        event.deviceId !== trimmedExecutorId &&
        event.deviceId !== trimmedAgentDeviceId
      ) {
        return;
      }
      if (event.generationBumped) {
        loads.scope.reset();
        loads.flight.clear();
        if (rosterStateRef.current.key === cacheKey) {
          rosterStateRef.current = {
            ...rosterStateRef.current,
            loading: event.shouldRefetch ? rosterStateRef.current.commands.length === 0 : false,
            settled: false,
          };
        }
        setRosterState((prev) =>
          prev.key === cacheKey
            ? {
                ...prev,
                loading: event.shouldRefetch ? prev.commands.length === 0 : false,
                settled: false,
              }
            : prev,
        );
        if (!event.shouldRefetch) {
          return;
        }
      }
      if (event.shouldRefetch) {
        if (readSlashCommandCacheEntry(cacheKey)?.fresh) return;
        if (event.generationBumped) {
          void reloadCommands({ forceReload: true, coalesceInFlight: false, bypassTtl: true });
        } else if (
          !loads.flight.has(cacheKey) &&
          (!rosterStateRef.current.settled || openRef.current)
        ) {
          void reloadCommands({ coalesceInFlight: true });
        }
      }
    });
  }, [contextReady, cacheKey, trimmedExecutorId, trimmedAgentDeviceId, loads, reloadCommands]);

  const filteredCommands = useMemo(
    () =>
      trigger.kind === 'slash'
        ? filterSlashCommands(commands, trigger.query, 'all')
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
    if (loads.flight.has(cacheKey)) return;
    const waitingForRuntime = piRuntimeStatus === 'pending';
    const waitingForProjectSkills = hasUnavailableProjectSkillPreview(roster);
    if (!waitingForRuntime && !waitingForProjectSkills) return;
    const attempt = piRetryAttemptRef.current;
    if (attempt >= PI_RUNTIME_SKILL_RETRY_DELAYS_MS.length) return;
    piRetryAttemptRef.current = attempt + 1;
    const timer = window.setTimeout(() => {
      void reloadCommands({ forceReload: true, coalesceInFlight: true, bypassTtl: true });
    }, PI_RUNTIME_SKILL_RETRY_DELAYS_MS[attempt]);
    return () => window.clearTimeout(timer);
  }, [
    open,
    cacheKey,
    effectiveAgentKind,
    sessionId,
    piRuntimeStatus,
    roster,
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
      if (
        ownCommands.some((own) => own === command) &&
        onRunSessionCommand?.(command.name, trigger)
      ) {
        return;
      }
      composerRef.current?.insertSlashCommand(trigger, command);
    },
    [composerRef, onRunSessionCommand, ownCommands, trigger],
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
      const captureDeviceGens = () => ({
        executorGen: getSlashCommandDeviceGeneration(trimmedExecutorId),
        agentDeviceGen: trimmedAgentDeviceId
          ? getSlashCommandDeviceGeneration(trimmedAgentDeviceId)
          : 0,
      });
      let expectedDeviceGens = captureDeviceGens();
      const isContextStale = () =>
        !mountedRef.current ||
        !contextReadyRef.current ||
        cacheKeyRef.current !== startKey ||
        accountScopeRef.current !== startAccount ||
        getSlashCommandCacheGeneration() !== startGen;
      const isDeviceGenChanged = () =>
        getSlashCommandDeviceGeneration(trimmedExecutorId) !== expectedDeviceGens.executorGen ||
        (Boolean(trimmedAgentDeviceId) &&
          getSlashCommandDeviceGeneration(trimmedAgentDeviceId) !==
            expectedDeviceGens.agentDeviceGen);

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
      const canUseCachedImmediately =
        catalogSettled &&
        matchedInCache !== undefined &&
        !isSlashCommandUnavailable(matchedInCache);
      if (!canUseCachedImmediately && contextReady && startKey) {
        const inFlight = loads.flight.get(startKey);
        if (inFlight) {
          effectiveCommands = await inFlight;
        } else if (!sameContext || !rosterStateRef.current.settled) {
          effectiveCommands = await reloadCommands({ coalesceInFlight: true });
        }
        if (isContextStale()) {
          return { text, cancelled: true };
        }
        if (isDeviceGenChanged()) {
          const replacement = loads.flight.get(startKey);
          if (replacement) {
            expectedDeviceGens = captureDeviceGens();
            effectiveCommands = await replacement;
            if (isContextStale() || isDeviceGenChanged()) {
              return { text, cancelled: true };
            }
          } else {
            const freshAfterInvalidation = readSlashCommandCacheEntry(startKey);
            if (
              freshAfterInvalidation?.fresh &&
              rosterStateRef.current.key === startKey &&
              rosterStateRef.current.settled
            ) {
              effectiveCommands = freshAfterInvalidation.result.commands;
            } else {
              return { text, cancelled: true };
            }
          }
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
    [
      accountScope,
      cacheKey,
      contextReady,
      effectiveAgentKind,
      loads,
      reloadCommands,
      trimmedAgentDeviceId,
      trimmedExecutorId,
    ],
  );

  const ownsCommand = useCallback(
    async (name: string): Promise<boolean> => {
      const wanted = sessionCommands.filter((command) => command.name === name);
      if (wanted.length === 0 || !contextReady) return false;
      const current = rosterStateRef.current;
      const known =
        current.key === cacheKey && current.settled
          ? current.commands
          : await reloadCommands({ coalesceInFlight: true });
      return (
        contextReadyRef.current &&
        cacheKeyRef.current === cacheKey &&
        unclaimedSessionCommands(wanted, known).length > 0
      );
    },
    [cacheKey, contextReady, reloadCommands, sessionCommands],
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
    ownsCommand,
  };
}
