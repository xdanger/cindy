import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import { ChevronDown, Server, Square, SquareTerminal } from 'lucide-react';
import { api } from '../api';
import {
  BACKGROUND_COMMAND_OUTPUT_POLL_MS,
  BackgroundCommandsSync,
  backgroundCommandOutputMessageKey,
  backgroundCommandStopErrorKey,
  backgroundCommandsEngineEligible,
  backgroundCommandsIndicatorVisible,
  isBackgroundCommandChannelMissing,
  lastOutputLine,
  normalizeBackgroundCommandOutput,
  outputTailLines,
  resolveBackgroundCommandSource,
  sameBackgroundCommands,
  type BackgroundCommand,
  type BackgroundCommandOutput,
} from '../backgroundCommands';
import { useI18n, type MessageKey } from '../i18n';
import { formatActivityDuration } from '../transcriptModel';
import type { RawMessage } from '../types';
import { isImeComposing } from './ComposerPickers';

const UNSUPPORTED_RECHECK_MS = 10 * 60_000;
const unsupportedExecutors = new Map<string, number>();
const outdatedOutputExecutors = new Map<string, number>();

function knownMissing(registry: Map<string, number>, executorId: string): boolean {
  const until = registry.get(executorId);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  registry.delete(executorId);
  return false;
}

function markMissing(registry: Map<string, number>, executorId: string): void {
  registry.set(executorId, Date.now() + UNSUPPORTED_RECHECK_MS);
}

function msUntilRecheck(registry: Map<string, number>, executorId: string): number {
  return Math.max(0, (registry.get(executorId) ?? 0) - Date.now());
}
const EMPTY: BackgroundCommand[] = [];

function executorOf(threadId: string): string {
  const sep = threadId.indexOf('::');
  return sep > 0 ? threadId.slice(0, sep) : threadId;
}

const POPOVER_WIDTH = 380;
const PANE_GUTTER = 8;

export function placePopoverInPane(
  trigger: Pick<DOMRect, 'left' | 'right'>,
  pane: Pick<DOMRect, 'left' | 'width'>,
): CSSProperties {
  const width = Math.min(POPOVER_WIDTH, pane.width - PANE_GUTTER * 2);
  if (trigger.right - pane.left - PANE_GUTTER >= width) return { width };
  return { width, right: 'auto', left: pane.left + PANE_GUTTER - trigger.left };
}

const STOP_SETTLE_MS = 30_000;
const acknowledgedStops = new Map<string, number>();

interface StopState {
  stopping: boolean;
  error: MessageKey | null;
}

const IDLE_STOP: StopState = { stopping: false, error: null };
let stopStates: ReadonlyMap<string, StopState> = new Map();
const stopListeners = new Set<() => void>();

function setStopState(key: string, next: StopState | null): void {
  const copy = new Map(stopStates);
  if (next) copy.set(key, next);
  else copy.delete(key);
  stopStates = copy;
  for (const listener of stopListeners) listener();
}

function useStopStates(): ReadonlyMap<string, StopState> {
  return useSyncExternalStore(
    (listener) => {
      stopListeners.add(listener);
      return () => stopListeners.delete(listener);
    },
    () => stopStates,
  );
}

export function withoutAcknowledgedStops(
  listed: BackgroundCommand[],
  stopped: Map<string, number>,
  now: number,
  threadId?: string,
): BackgroundCommand[] {
  if (stopped.size === 0) return listed;
  const present = new Set<string>();
  const kept = listed.filter((cmd) => {
    for (const [key, until] of stopped) {
      if (!key.endsWith(`\n${cmd.taskId}`) || (threadId && !key.startsWith(`${threadId}\n`))) continue;
      present.add(key);
      if (until > now) return false;
    }
    return true;
  });
  for (const [key, until] of [...stopped]) {
    const ownThread = !threadId || key.startsWith(`${threadId}\n`);
    if (until <= now || (ownThread && !present.has(key))) stopped.delete(key);
  }
  return kept;
}

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || !document.hidden);
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const update = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return visible;
}

export function useBackgroundCommands(
  threadId: string,
  enabled: boolean,
): {
  commands: BackgroundCommand[];
  supported: boolean;
  removeCommand: (taskId: string) => void;
} {
  const executorId = executorOf(threadId);
  const documentVisible = useDocumentVisible();
  const [supported, setSupported] = useState(() => !knownMissing(unsupportedExecutors, executorId));
  const [state, setState] = useState<{ threadId: string; commands: BackgroundCommand[] }>({
    threadId,
    commands: EMPTY,
  });
  const syncRef = useRef<BackgroundCommandsSync | null>(null);
  const [probe, setProbe] = useState(0);

  useEffect(() => {
    if (supported) return;
    const timer = setTimeout(
      () => setProbe((n) => n + 1),
      msUntilRecheck(unsupportedExecutors, executorId) + 50,
    );
    return () => clearTimeout(timer);
  }, [supported, executorId, probe]);

  useEffect(() => {
    setSupported(!knownMissing(unsupportedExecutors, executorId));
    const sync = new BackgroundCommandsSync({
      load: () => api.listBackgroundCommands(threadId),
      onCommands: (listed) => {
        const commands = withoutAcknowledgedStops(listed, acknowledgedStops, Date.now(), threadId);
        setState((prev) =>
          prev.threadId === threadId && sameBackgroundCommands(prev.commands, commands)
            ? prev
            : { threadId, commands },
        );
      },
      onUnsupported: () => {
        markMissing(unsupportedExecutors, executorId);
        setSupported(false);
      },
    });
    syncRef.current = sync;
    const unsubscribe = api.subscribeEvents((event) => {
      if (event.type !== 'remote-push' || !event.data || typeof event.data !== 'object') return;
      const push = event.data as { deviceId?: unknown; channel?: unknown; payload?: unknown };
      if (push.channel !== 'maker:event' || push.deviceId !== executorId) return;
      const payload = push.payload as { sessionId?: unknown; event?: { type?: unknown } } | null;
      if (!payload || `${executorId}::${String(payload.sessionId)}` !== threadId) return;
      if (payload.event?.type === 'agent_task_update') sync.notifyChanged();
    });
    return () => {
      unsubscribe();
      sync.dispose();
      if (syncRef.current === sync) syncRef.current = null;
    };
  }, [threadId, executorId, probe]);

  const active = enabled && documentVisible && supported;
  useEffect(() => {
    syncRef.current?.setActive(active);
    if (!active) setState((prev) => (prev.commands === EMPTY ? prev : { threadId: prev.threadId, commands: EMPTY }));
  }, [active, threadId, probe]);

  const removeCommand = useCallback(
    (taskId: string) => {
      setState((prev) =>
        prev.threadId === threadId
          ? { threadId, commands: prev.commands.filter((cmd) => cmd.taskId !== taskId) }
          : prev,
      );
      syncRef.current?.discardPending();
    },
    [threadId],
  );

  return {
    commands: active && state.threadId === threadId ? state.commands : EMPTY,
    supported,
    removeCommand,
  };
}

const UNREADABLE_OUTPUT: BackgroundCommandOutput = { ok: false, reason: 'unavailable' };

export function useBackgroundCommandOutput(
  threadId: string,
  taskId: string,
  poll: boolean,
  readable = true,
): BackgroundCommandOutput | undefined {
  const executorId = executorOf(threadId);
  const documentVisible = useDocumentVisible();
  const [output, setOutput] = useState<BackgroundCommandOutput | undefined>(() =>
    knownMissing(outdatedOutputExecutors, executorId) ? { ok: false, reason: 'outdated' } : undefined,
  );
  const readOnceRef = useRef(false);
  const [probe, setProbe] = useState(0);
  const outdated = output?.ok === false && output.reason === 'outdated';

  useEffect(() => {
    if (!outdated || !poll || !documentVisible) return;
    const timer = setTimeout(
      () => setProbe((n) => n + 1),
      msUntilRecheck(outdatedOutputExecutors, executorId) + 50,
    );
    return () => clearTimeout(timer);
  }, [outdated, output, poll, documentVisible, executorId]);

  useEffect(() => {
    if (knownMissing(outdatedOutputExecutors, executorId)) {
      setOutput({ ok: false, reason: 'outdated' });
      return;
    }
    if (!documentVisible || !readable) return;
    if (!poll && readOnceRef.current) return;
    let disposed = false;
    let inFlight = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    const read = () => {
      if (inFlight) return;
      inFlight = true;
      api
        .readBackgroundCommandOutput(threadId, taskId)
        .then((raw) => {
          if (disposed) return;
          readOnceRef.current = true;
          setOutput(normalizeBackgroundCommandOutput(raw, Date.now()));
        })
        .catch((err: unknown) => {
          if (disposed) return;
          readOnceRef.current = true;
          if (isBackgroundCommandChannelMissing(err)) {
            markMissing(outdatedOutputExecutors, executorId);
            if (timer !== null) clearInterval(timer);
            timer = null;
            setOutput({ ok: false, reason: 'outdated' });
            return;
          }
          setOutput({ ok: false, reason: 'unavailable' });
        })
        .finally(() => {
          inFlight = false;
        });
    };
    read();
    if (poll) timer = setInterval(read, BACKGROUND_COMMAND_OUTPUT_POLL_MS);
    return () => {
      disposed = true;
      if (timer !== null) clearInterval(timer);
    };
  }, [threadId, taskId, executorId, poll, documentVisible, probe, readable]);

  return readable ? output : UNREADABLE_OUTPUT;
}

function useSecondTicker(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

function OutputTail({ text }: { text: string }) {
  const ref = useRef<HTMLPreElement | null>(null);
  const pinnedRef = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [text]);
  return (
    <pre
      ref={ref}
      className="nara-bgcmd-output"
      tabIndex={0}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
      }}
    >
      {text}
    </pre>
  );
}

function BackgroundCommandRow({
  threadId,
  command,
  messages,
  now,
  canStop,
  outputReadable,
  expanded,
  stopState,
  onToggle,
  onStop,
}: {
  threadId: string;
  command: BackgroundCommand;
  messages: readonly RawMessage[];
  now: number;
  canStop: boolean;
  outputReadable: boolean;
  expanded: boolean;
  stopState: StopState;
  onToggle: () => void;
  onStop: (taskId: string) => void;
}) {
  const { t, locale } = useI18n();
  const output = useBackgroundCommandOutput(threadId, command.taskId, expanded, outputReadable);
  const { stopping, error: stopError } = stopState;
  const source = useMemo(
    () => resolveBackgroundCommandSource(messages, command.toolUseId),
    [messages, command.toolUseId],
  );
  const commandText = source.command ?? command.title ?? '';
  const title = command.title ?? source.command ?? command.taskId;
  const tooltip = source.command && source.command !== title ? `${title}\n${source.command}` : title;
  const last = output?.ok ? lastOutputLine(output.text) : undefined;
  const lines = output?.ok ? outputTailLines(output.text) : [];
  const KindIcon = command.service ? Server : SquareTerminal;
  const outputId = `nara-bgcmd-output-${command.taskId}`;

  return (
    <li className={`nara-bgcmd-row ${expanded ? 'is-expanded' : ''} ${stopping ? 'is-stopping' : ''}`}>
      <div className="nara-bgcmd-row-head">
        <KindIcon size={13} className="nara-bgcmd-kind" aria-hidden="true" />
        <button
          type="button"
          className="nara-bgcmd-row-title"
          onClick={onToggle}
          title={tooltip}
          aria-expanded={expanded}
          aria-controls={outputId}
          aria-label={`${title} · ${t(expanded ? 'thread.bgCommands.hideOutput' : 'thread.bgCommands.showOutput')}`}
        >
          <span className="nara-bgcmd-row-name">{title}</span>
          <ChevronDown size={12} className="nara-bgcmd-chevron" aria-hidden="true" />
        </button>
        {canStop && (
          <button
            type="button"
            className="nara-bgcmd-stop"
            onClick={() => onStop(command.taskId)}
            aria-disabled={stopping || undefined}
            title={t(stopping ? 'thread.bgCommands.stopping' : 'thread.bgCommands.stop')}
            aria-label={t(stopping ? 'thread.bgCommands.stopping' : 'thread.bgCommands.stop')}
          >
            <Square size={10} fill="currentColor" aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="nara-bgcmd-row-meta">
        {command.service && <span>{t('thread.bgCommands.service')}</span>}
        {command.service && source.startedAtMs !== undefined && <span aria-hidden="true">·</span>}
        {source.startedAtMs !== undefined && (
          <span className="nara-bgcmd-elapsed">
            {t('thread.bgCommands.runningFor', {
              duration: formatActivityDuration(Math.max(0, now - source.startedAtMs), locale),
            })}
          </span>
        )}
      </div>
      {!expanded && last && (
        <div className="nara-bgcmd-last" title={last}>
          {last}
        </div>
      )}
      {stopError && (
        <div className="nara-bgcmd-error" role="alert">
          {t(stopError)}
        </div>
      )}
      {expanded && (
        <div className="nara-bgcmd-detail" id={outputId}>
          {commandText && commandText !== title && (
            <div className="nara-bgcmd-command" title={commandText}>
              {commandText}
            </div>
          )}
          {output === undefined ? (
            <div className="nara-bgcmd-loading" aria-hidden="true" />
          ) : output.ok ? (
            lines.length > 0 ? (
              <OutputTail text={lines.join('\n')} />
            ) : (
              <div className="nara-bgcmd-note">{t('thread.bgCommands.noOutput')}</div>
            )
          ) : (
            <div className="nara-bgcmd-note">{t(backgroundCommandOutputMessageKey(output))}</div>
          )}
        </div>
      )}
    </li>
  );
}

export function BackgroundCommandsIndicator({
  threadId,
  executorOnline,
  messages,
  canStop,
  visible,
  agentKind,
  remoteExecution = false,
  outputReadable = true,
  compact = false,
}: {
  threadId: string;
  executorOnline: boolean;
  messages: readonly RawMessage[];
  canStop: boolean;
  visible: boolean;
  agentKind?: string | null;
  remoteExecution?: boolean;
  outputReadable?: boolean;
  compact?: boolean;
}) {
  const { t, tp } = useI18n();
  const { commands: listed, supported, removeCommand } = useBackgroundCommands(
    threadId,
    visible && executorOnline && backgroundCommandsEngineEligible(agentKind, remoteExecution),
  );
  const stops = useStopStates();
  const commands = useMemo(
    () => listed.filter((cmd) => (acknowledgedStops.get(`${threadId}\n${cmd.taskId}`) ?? 0) <= Date.now()),
    [listed, threadId, stops],
  );
  const shown = backgroundCommandsIndicatorVisible({ supported, executorOnline, commands });
  const [open, setOpen] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const now = useSecondTicker(open && shown);
  const stopKey = (taskId: string) => `${threadId}\n${taskId}`;
  const stopCommand = (taskId: string) => {
    const key = stopKey(taskId);
    if (stopStates.get(key)?.stopping) return;
    setStopState(key, { stopping: true, error: null });
    api
      .stopBackgroundCommand(threadId, taskId)
      .then(() => {
        acknowledgedStops.set(key, Date.now() + STOP_SETTLE_MS);
        removeCommand(taskId);
        setStopState(key, null);
      })
      .catch((err: unknown) => setStopState(key, { stopping: false, error: backgroundCommandStopErrorKey(err) }));
  };
  const [placement, setPlacement] = useState<CSSProperties | undefined>(undefined);

  useLayoutEffect(() => {
    if (!open || compact) return;
    const wrap = wrapRef.current;
    const pane = wrap?.closest('.nara-thread-primary-pane, .nara-orca-worker-pane') ?? null;
    if (!wrap || !pane) return;
    const place = () =>
      setPlacement(placePopoverInPane(wrap.getBoundingClientRect(), pane.getBoundingClientRect()));
    place();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    observer?.observe(pane);
    window.addEventListener('resize', place);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [open, compact]);

  useEffect(() => {
    setOpen(false);
    setExpandedId(null);
  }, [threadId]);

  useEffect(() => {
    if (!shown) setOpen(false);
  }, [shown]);

  useEffect(() => {
    if (expandedId && !commands.some((cmd) => cmd.taskId === expandedId)) setExpandedId(null);
  }, [commands, expandedId]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const focusInside = !document.activeElement || document.activeElement === document.body || wrapRef.current?.contains(document.activeElement);
      if (e.key === 'Escape' && focusInside && !isImeComposing(e)) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      if (wrapRef.current && e.target instanceof Node && !wrapRef.current.contains(e.target)) setOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('focusin', onFocusIn);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('focusin', onFocusIn);
    };
  }, [open]);

  if (!shown) return null;

  const label = tp(commands.length, 'thread.bgCommands.countOne', 'thread.bgCommands.count', {
    count: commands.length,
  });

  return (
    <div className="nara-bgcmd-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`nara-bgcmd-trigger ${compact ? 'is-compact' : ''} ${open ? 'is-open' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title={label}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="dialog"
      >
        <SquareTerminal size={compact ? 15 : 13} className="nara-bgcmd-trigger-icon" aria-hidden="true" />
        <span className="nara-bgcmd-count">{commands.length}</span>
      </button>
      {open && (
        <div
          className="nara-bgcmd-popover"
          role="dialog"
          aria-label={t('thread.bgCommands.title')}
          style={compact ? undefined : placement}
        >
          <div className="nara-bgcmd-pop-head">{label}</div>
          <ul className="nara-bgcmd-list">
            {commands.map((command) => (
              <BackgroundCommandRow
                key={command.taskId}
                threadId={threadId}
                command={command}
                messages={messages}
                now={now}
                canStop={canStop}
                outputReadable={outputReadable}
                expanded={expandedId === command.taskId}
                stopState={stops.get(stopKey(command.taskId)) ?? IDLE_STOP}
                onToggle={() =>
                  setExpandedId((current) => (current === command.taskId ? null : command.taskId))
                }
                onStop={stopCommand}
              />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
