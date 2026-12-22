import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Bot, ChevronRight } from 'lucide-react';
import { placePopoverInPane } from '../components/BackgroundCommandsIndicator';
import { Reveal } from '../components/Reveal';
import { useDismissableLayer } from '../components/useDismissableLayer';
import { useI18n } from '../i18n';
import type { ThreadFeatureTab } from '../threadTabs';
import { formatActivityDuration } from '../transcriptModel';
import { useVisibleClock } from '../useDocumentVisible';
import { SubagentStatusDot } from './SubagentStatusDot';
import { WorkflowCard } from './WorkflowCard';
import { subagentDurationMs, subagentTab, type SubagentRun } from './subagentModel';
import { subagentRunsStore, useSubagentRuns } from './useSubagentRuns';

const LATEST_SETTLED = 2;

export function splitLatestRuns(runs: readonly SubagentRun[]): {
  latest: SubagentRun[];
  earlier: SubagentRun[];
} {
  const running = runs.filter((run) => run.status === 'running');
  const settled = runs.filter((run) => run.status !== 'running');
  return {
    latest: [...running, ...settled.slice(0, LATEST_SETTLED)],
    earlier: settled.slice(LATEST_SETTLED),
  };
}

function RunRow({
  run,
  now,
  position,
  onOpen,
}: {
  run: SubagentRun;
  now: number;
  position: number;
  onOpen?: (run: SubagentRun) => void;
}) {
  const { t, locale } = useI18n();
  const name = run.title ?? run.description ?? t('subagents.untitled');
  const detail = run.summary ?? (run.title ? run.description : undefined);
  return (
    <li className="nara-m-rise" style={{ '--nara-i': position } as CSSProperties}>
      <button
        type="button"
        className="nara-agent-row"
        disabled={!onOpen}
        onClick={() => onOpen?.(run)}
        aria-label={`${name} · ${t(`subagents.status.${run.status}`)}`}
      >
        <span className="nara-agent-row-head">
          <SubagentStatusDot tone={run.status} />
          <span className="nara-agent-row-name">{name}</span>
          <span className="nara-agent-time">
            {formatActivityDuration(subagentDurationMs(run, now), locale)}
          </span>
        </span>
        {detail && (
          <span className="nara-agent-row-detail" title={detail}>
            {detail}
          </span>
        )}
      </button>
    </li>
  );
}

export function SubagentsIndicator({
  threadId,
  online,
  visible,
  compact = false,
  onOpenTab,
}: {
  threadId: string;
  online: boolean;
  visible: boolean;
  compact?: boolean;
  onOpenTab?: (tab: ThreadFeatureTab) => void;
}) {
  const { t, tp } = useI18n();
  const [open, setOpen] = useState(false);
  const [showEarlier, setShowEarlier] = useState(false);
  const [placement, setPlacement] = useState<CSSProperties | undefined>(undefined);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const { runs, workflowTaskIds, hasMore, loadingMore } = useSubagentRuns(threadId, {
    enabled: visible && online,
    watching: open,
  });
  const runningCount = runs.filter((run) => run.status === 'running').length;
  const now = useVisibleClock(1000, open && runningCount > 0);
  const shown = runs.length > 0 || workflowTaskIds.length > 0;

  useEffect(() => {
    setOpen(false);
    setShowEarlier(false);
  }, [threadId]);
  useEffect(() => {
    if (!shown) setOpen(false);
  }, [shown]);

  useLayoutEffect(() => {
    if (!open || compact) return;
    const wrap = wrapRef.current;
    const pane = wrap?.closest('.nara-thread-primary-pane, .nara-orca-worker-pane') ?? null;
    if (!wrap || !pane) return;
    const place = () =>
      setPlacement(placePopoverInPane(wrap.getBoundingClientRect(), pane.getBoundingClientRect()));
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open, compact]);

  useDismissableLayer({
    enabled: open,
    refs: [wrapRef],
    requireFocusWithinForEscape: true,
    onPointerDownOutside: () => setOpen(false),
    onFocusOutside: () => setOpen(false),
    onEscapeKeyDown: () => {
      setOpen(false);
      triggerRef.current?.focus();
    },
  });

  if (!shown) return null;

  const running = runningCount > 0;
  const count = running ? runningCount : runs.length;
  const label = running
    ? tp(count, 'subagents.runningOne', 'subagents.running', { count })
    : tp(count, 'subagents.countOne', 'subagents.count', { count });
  const { latest, earlier } = splitLatestRuns(runs);
  const openRun = onOpenTab
    ? (run: SubagentRun) => {
        setOpen(false);
        onOpenTab(subagentTab(run));
      }
    : undefined;

  return (
    <div className="nara-bgcmd-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`nara-bgcmd-trigger nara-agents-trigger${compact ? ' is-compact' : ''}${open ? ' is-open' : ''}${running ? ' is-running' : ''}`}
        onClick={() => setOpen((value) => !value)}
        title={label}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="dialog"
      >
        <Bot size={compact ? 16 : 14} className="nara-agents-icon" aria-hidden="true" />
        {count > 0 && <span className="nara-bgcmd-count">{count}</span>}
      </button>
      {open && (
        <div
          className="nara-bgcmd-popover nara-agents-popover"
          role="dialog"
          aria-label={t('subagents.title')}
          style={compact ? undefined : placement}
        >
          <div className="nara-bgcmd-pop-head">{label}</div>
          <ul className="nara-agents-list">
            {workflowTaskIds.map((taskId) => (
              <WorkflowCard key={taskId} threadId={threadId} taskId={taskId} />
            ))}
            {latest.map((run, index) => (
              <RunRow key={run.id} run={run} now={now} position={index} onOpen={openRun} />
            ))}
          </ul>
          {(earlier.length > 0 || hasMore) && (
            <>
              <button
                type="button"
                className="nara-agent-more"
                aria-expanded={showEarlier}
                onClick={() => setShowEarlier((value) => !value)}
              >
                <ChevronRight size={12} className="nara-agent-chevron" aria-hidden="true" />
                <span>
                  {t('subagents.earlier', { count: `${earlier.length}${hasMore ? '+' : ''}` })}
                </span>
              </button>
              <Reveal open={showEarlier}>
                <ul className="nara-agents-list">
                  {earlier.map((run, index) => (
                    <RunRow key={run.id} run={run} now={now} position={index} onOpen={openRun} />
                  ))}
                </ul>
                {hasMore && (
                  <button
                    type="button"
                    className="nara-agent-more"
                    disabled={loadingMore}
                    onClick={() => void subagentRunsStore(threadId).loadMore()}
                  >
                    {t('subagents.loadMore')}
                  </button>
                )}
              </Reveal>
            </>
          )}
        </div>
      )}
    </div>
  );
}
