import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Clock, Cpu, Folder, FolderClosed, Monitor, Users } from 'lucide-react';
import type { BuddyProfile, UnifiedThread } from '../types';
import { getEffortLabelKey } from '../effortLabel';
import { useI18n, type MessageKey } from '../i18n';
import { useExecutorPresence } from '../executorPresence';
import { originGroupName } from '../net/threadAggregator/normalize';
import { getThreadRecencyTimestamp } from '../threadFilters';
import { useKnownThreadPrs } from '../usePrMarks';
import { BuddyAvatar } from './BuddyAvatar';
import { formatRelativeMessageTime } from './MessageActionBar';
import { PrHoverLines } from './PrMarks';
import { useDismissableLayer } from './useDismissableLayer';

const SHOW_DELAY_MS = 400;
const WARM_WINDOW_MS = 300;
const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 8;
const MIN_CARD_WIDTH = 200;

export interface ThreadHoverAnchor {
  top: number;
  right: number;
}

export interface ThreadHoverState {
  threadId: string;
  anchor: ThreadHoverAnchor;
  describedEl: HTMLElement | null;
}

export interface ThreadHoverEntry {
  thread: UnifiedThread;
  displayTitle: string;
  creatorBuddy?: BuddyProfile | null;
  getScheduleHint?: () => string;
}

export interface ThreadHoverCardController {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => ThreadHoverState | null;
  onRowPointerEnter: (e: ReactPointerEvent<HTMLElement>, threadId: string) => void;
  dismiss: () => void;
  syncEnabled: (enabled: boolean) => void;
  clearPending: () => void;
}

function createThreadHoverCardStore(initialEnabled: boolean): ThreadHoverCardController {
  let enabled = initialEnabled;
  let snapshot: ThreadHoverState | null = null;
  let timer: number | null = null;
  let open = false;
  let closedAt = 0;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const setSnapshot = (next: ThreadHoverState | null) => {
    if (snapshot === next) return;
    snapshot = next;
    emit();
  };

  const clearPending = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };

  const dismiss = () => {
    clearPending();
    if (open) {
      open = false;
      closedAt = Date.now();
    }
    setSnapshot(null);
  };

  const onRowPointerEnter = (e: ReactPointerEvent<HTMLElement>, threadId: string) => {
    if (!enabled || e.pointerType !== 'mouse') return;
    clearPending();
    const el = e.currentTarget;
    const openCard = () => {
      timer = null;
      if (!enabled || !el.isConnected) return;
      const rect = el.getBoundingClientRect();
      const describedEl = el.querySelector<HTMLElement>('a.nara-thread-row');
      open = true;
      setSnapshot({
        threadId,
        anchor: { top: rect.top, right: rect.right },
        describedEl,
      });
    };
    if (open || Date.now() - closedAt < WARM_WINDOW_MS) {
      openCard();
    } else {
      timer = window.setTimeout(openCard, SHOW_DELAY_MS);
    }
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    onRowPointerEnter,
    dismiss,
    syncEnabled: (nextEnabled) => {
      enabled = nextEnabled;
    },
    clearPending,
  };
}

export function useThreadHoverCardController(enabled: boolean): ThreadHoverCardController {
  const controllerRef = useRef<ThreadHoverCardController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createThreadHoverCardStore(enabled);
  }
  const controller = controllerRef.current;
  controller.syncEnabled(enabled);

  useEffect(() => {
    if (!enabled) controller.dismiss();
  }, [enabled, controller]);

  useEffect(() => () => controller.clearPending(), [controller]);

  return controller;
}

export function ThreadHoverCardPortal({
  controller,
  enabled,
  entries,
}: {
  controller: ThreadHoverCardController;
  enabled: boolean;
  entries: ReadonlyMap<string, ThreadHoverEntry>;
}) {
  const hover = useSyncExternalStore(controller.subscribe, controller.getSnapshot, () => null);
  const entry = enabled && hover ? (entries.get(hover.threadId) ?? null) : null;
  const isOpen = entry !== null && hover !== null;

  useDismissableLayer({
    enabled: isOpen,
    preventEscapeDefault: false,
    stopEscapePropagation: false,
    onEscapeKeyDown: controller.dismiss,
  });

  useEffect(() => {
    if (!isOpen) return;
    window.addEventListener('resize', controller.dismiss);
    return () => window.removeEventListener('resize', controller.dismiss);
  }, [isOpen, controller.dismiss]);

  useEffect(() => {
    if (hover && !entry) controller.dismiss();
  }, [hover, entry, controller]);

  if (!isOpen || !entry || !hover) return null;
  return (
    <ThreadHoverCard
      thread={entry.thread}
      displayTitle={entry.displayTitle}
      creatorBuddy={entry.creatorBuddy}
      scheduleHint={entry.getScheduleHint?.() ?? ''}
      anchor={hover.anchor}
      describedEl={hover.describedEl}
    />
  );
}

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
  const effortKey = getEffortLabelKey(thread.effort);
  return effortKey ? `${modelName}\u00a0·\u00a0${t(effortKey)}` : modelName;
}

export function threadHoverCardId(threadId: string): string {
  return `nara-thread-hover-${threadId}`;
}

export function ThreadHoverCard({
  thread,
  displayTitle,
  creatorBuddy,
  scheduleHint,
  anchor,
  describedEl,
}: {
  thread: UnifiedThread;
  displayTitle: string;
  creatorBuddy?: BuddyProfile | null;
  scheduleHint?: string;
  anchor: ThreadHoverAnchor;
  describedEl?: HTMLElement | null;
}) {
  const { t, tp } = useI18n();
  const resolvedPresence = useExecutorPresence()(thread.executorId, thread.executorOnline);
  const offline = thread.orcaWorkerState === 'unreachable' || resolvedPresence === 'offline';
  const prs = useKnownThreadPrs(thread.id);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [top, setTop] = useState(anchor.top);
  const left = anchor.right + ANCHOR_GAP;
  const availableWidth = window.innerWidth - left - VIEWPORT_MARGIN;
  const canShow = availableWidth >= MIN_CARD_WIDTH;

  useLayoutEffect(() => {
    if (!canShow) return;
    const height = cardRef.current?.offsetHeight ?? 0;
    setTop(
      Math.max(VIEWPORT_MARGIN, Math.min(anchor.top, window.innerHeight - height - VIEWPORT_MARGIN)),
    );
  }, [anchor.top, availableWidth, canShow, creatorBuddy, displayTitle, prs, scheduleHint, thread]);

  useLayoutEffect(() => {
    if (!canShow || !describedEl) return;
    const id = threadHoverCardId(thread.id);
    describedEl.setAttribute('aria-describedby', id);
    return () => {
      if (describedEl.getAttribute('aria-describedby') === id) {
        describedEl.removeAttribute('aria-describedby');
      }
    };
  }, [canShow, describedEl, thread.id]);

  const timestamp = getThreadRecencyTimestamp(thread);
  const groupName = originGroupName(thread);
  const workerModelSummary = formatWorkerModelSummary(thread, offline, t);

  if (!canShow) return null;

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
        {creatorBuddy && (
          <>
            <dt>{t('threads.createdByLabel')}</dt>
            <dd className="nara-thread-hover-buddy">
              <BuddyAvatar buddy={creatorBuddy} size={14} />
              <span>{creatorBuddy.name}</span>
            </dd>
          </>
        )}
        {groupName && (
          <>
            <dt>{t('threads.originGroupLabel')}</dt>
            <dd>
              <Users size={12} aria-hidden="true" />
              <span>{groupName}</span>
            </dd>
          </>
        )}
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
      <PrHoverLines threadId={thread.id} online={!offline} />
    </div>,
    document.body,
  );
}
