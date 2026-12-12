import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Clock, Cpu, Folder, FolderClosed, Monitor } from 'lucide-react';
import type { UnifiedThread } from '../types';
import { useI18n, type MessageKey } from '../i18n';
import { useExecutorPresence } from '../executorPresence';
import { getThreadRecencyTimestamp } from '../threadFilters';
import { formatRelativeMessageTime } from './MessageActionBar';
import { useDismissableLayer } from './useDismissableLayer';

const SHOW_DELAY_MS = 400;
/** Moving between rows within this window after a card closed skips the show delay. */
const WARM_WINDOW_MS = 300;
const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 8;
/** Below this width the card would be unreadable, so it stays hidden instead of covering the row. */
const MIN_CARD_WIDTH = 200;

export interface ThreadHoverAnchor {
  top: number;
  right: number;
}

export interface ThreadHoverState {
  threadId: string;
  anchor: ThreadHoverAnchor;
}

/**
 * Tracks which thread row the mouse rests on. Touch and pen pointers never open the card,
 * and `dismiss` keeps it closed until the pointer enters a row again.
 */
export function useThreadHoverCard(enabled: boolean) {
  const [hover, setHover] = useState<ThreadHoverState | null>(null);
  const timerRef = useRef<number | null>(null);
  const openRef = useRef(false);
  const closedAtRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const dismiss = useCallback(() => {
    clearTimer();
    if (openRef.current) {
      openRef.current = false;
      closedAtRef.current = Date.now();
    }
    setHover(null);
  }, [clearTimer]);

  const onRowPointerEnter = useCallback(
    (e: ReactPointerEvent<HTMLElement>, threadId: string) => {
      if (!enabled || e.pointerType !== 'mouse') return;
      clearTimer();
      const el = e.currentTarget;
      const open = () => {
        timerRef.current = null;
        if (!el.isConnected) return;
        const rect = el.getBoundingClientRect();
        openRef.current = true;
        setHover({ threadId, anchor: { top: rect.top, right: rect.right } });
      };
      if (openRef.current || Date.now() - closedAtRef.current < WARM_WINDOW_MS) {
        open();
      } else {
        timerRef.current = window.setTimeout(open, SHOW_DELAY_MS);
      }
    },
    [enabled, clearTimer],
  );

  useEffect(() => {
    if (!enabled) dismiss();
  }, [enabled, dismiss]);

  useEffect(() => clearTimer, [clearTimer]);

  // The anchor is measured once; a resized window invalidates it, so close instead of drifting.
  const isOpen = hover !== null;
  useDismissableLayer({
    enabled: isOpen,
    preventEscapeDefault: false,
    stopEscapePropagation: false,
    onEscapeKeyDown: dismiss,
  });
  useEffect(() => {
    if (!isOpen) return;
    window.addEventListener('resize', dismiss);
    return () => window.removeEventListener('resize', dismiss);
  }, [isOpen, dismiss]);

  return { hover, onRowPointerEnter, dismiss };
}

const WORKER_EFFORT_KEYS: Readonly<Record<string, MessageKey>> = {
  minimal: 'newThread.effort.minimal',
  low: 'newThread.effort.low',
  medium: 'newThread.effort.medium',
  high: 'newThread.effort.high',
  xhigh: 'newThread.effort.xhigh',
  max: 'newThread.effort.max',
  ultra: 'newThread.effort.ultra',
};

function simplifyWorkerModelName(model: string | null | undefined): string | null {
  const trimmed = model?.trim() ?? '';
  if (!trimmed) return null;
  const slash = trimmed.lastIndexOf('/');
  const tail = slash >= 0 ? trimmed.slice(slash + 1).trim() : trimmed;
  return tail || trimmed;
}

export function formatWorkerModelSummary(
  thread: Pick<UnifiedThread, 'model' | 'effort' | 'orcaRole' | 'orcaRemoteLead'>,
  offline: boolean,
  t: (key: MessageKey) => string,
): string | null {
  const isWorker =
    thread.orcaRole === 'worker' ||
    (thread.orcaRemoteLead != null && thread.orcaRemoteLead.releasedAt == null);
  if (!isWorker || offline) return null;
  const modelName = simplifyWorkerModelName(thread.model);
  if (!modelName) return null;
  const effortKey = thread.effort ? WORKER_EFFORT_KEYS[thread.effort.trim().toLowerCase()] : undefined;
  return effortKey ? `${modelName}\u00a0·\u00a0${t(effortKey)}` : modelName;
}

export function threadHoverCardId(threadId: string): string {
  return `nara-thread-hover-${threadId}`;
}

export function ThreadHoverCard({
  thread,
  displayTitle,
  scheduleHint,
  anchor,
}: {
  thread: UnifiedThread;
  displayTitle: string;
  scheduleHint?: string;
  anchor: ThreadHoverAnchor;
}) {
  const { t, tp } = useI18n();
  const resolvedPresence = useExecutorPresence()(thread.executorId, thread.executorOnline);
  const offline = thread.orcaWorkerState === 'unreachable' || resolvedPresence === 'offline';
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [top, setTop] = useState(anchor.top);
  // The card only ever sits beside the row: it shrinks to the free space and never slides over it.
  const left = anchor.right + ANCHOR_GAP;
  const availableWidth = window.innerWidth - left - VIEWPORT_MARGIN;

  // Keep the card inside the viewport vertically once its real height is known.
  useLayoutEffect(() => {
    const height = cardRef.current?.offsetHeight ?? 0;
    setTop(
      Math.max(VIEWPORT_MARGIN, Math.min(anchor.top, window.innerHeight - height - VIEWPORT_MARGIN)),
    );
  }, [anchor.top, availableWidth, displayTitle, scheduleHint, thread]);

  const timestamp = getThreadRecencyTimestamp(thread);
  const workerModelSummary = formatWorkerModelSummary(thread, offline, t);

  if (availableWidth < MIN_CARD_WIDTH) return null;

  return createPortal(
    <div
      ref={cardRef}
      id={threadHoverCardId(thread.id)}
      role="tooltip"
      className="nara-thread-hover-card"
      style={{ top, left, maxWidth: Math.min(360, availableWidth) }}
    >
      <div className="nara-thread-hover-title">{displayTitle}</div>
      {timestamp > 0 && (
        <div className="nara-thread-hover-time">{formatRelativeMessageTime(timestamp, t, tp)}</div>
      )}
      <dl className="nara-thread-hover-meta">
        {thread.projectName && (
          <>
            <dt>{t('threads.filter.project')}</dt>
            <dd>
              <FolderClosed size={12} aria-hidden="true" />
              <span>{thread.projectName}</span>
            </dd>
          </>
        )}
        <dt>{t('newThread.deviceLabel')}</dt>
        <dd>
          <Monitor size={12} aria-hidden="true" />
          <span>{thread.executorName}</span>
          {offline && (
            <span className="nara-thread-hover-offline">{t('status.devices.offline')}</span>
          )}
        </dd>
        {thread.workingDir && (
          <>
            <dt>{t('newThread.workdirPillEmpty')}</dt>
            <dd>
              <Folder size={12} aria-hidden="true" />
              <span>{thread.workingDir}</span>
            </dd>
          </>
        )}
        {workerModelSummary && (
          <>
            <dt>{t('newThread.modelLabel')}</dt>
            <dd>
              <Cpu size={12} aria-hidden="true" />
              <span>{workerModelSummary}</span>
            </dd>
          </>
        )}
        {scheduleHint && (
          <>
            <dt>{t('automations.field.schedule')}</dt>
            <dd>
              <Clock size={12} aria-hidden="true" />
              <span>{scheduleHint}</span>
            </dd>
          </>
        )}
      </dl>
    </div>,
    document.body,
  );
}
