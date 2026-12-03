import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Clock, Folder, FolderClosed, Monitor } from 'lucide-react';
import type { UnifiedThread } from '../types';
import { useI18n } from '../i18n';
import { formatRelativeMessageTime } from './MessageActionBar';

const SHOW_DELAY_MS = 400;
/** Moving between rows within this window after a card closed skips the show delay. */
const WARM_WINDOW_MS = 300;
const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 8;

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

  return { hover, onRowPointerEnter, dismiss };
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
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState({ top: anchor.top, left: anchor.right + ANCHOR_GAP });

  // Keep the card inside the viewport once its real size is known.
  useLayoutEffect(() => {
    const el = cardRef.current;
    const width = el?.offsetWidth ?? 0;
    const height = el?.offsetHeight ?? 0;
    const top = Math.max(
      VIEWPORT_MARGIN,
      Math.min(anchor.top, window.innerHeight - height - VIEWPORT_MARGIN),
    );
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(anchor.right + ANCHOR_GAP, window.innerWidth - width - VIEWPORT_MARGIN),
    );
    setPosition((prev) => (prev.top === top && prev.left === left ? prev : { top, left }));
  }, [anchor.top, anchor.right, displayTitle, scheduleHint, thread]);

  const timestamp = thread.updatedAt || thread.createdAt;

  return createPortal(
    <div
      ref={cardRef}
      id={threadHoverCardId(thread.id)}
      role="tooltip"
      className="nara-thread-hover-card"
      style={{ top: position.top, left: position.left }}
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
          {!thread.executorOnline && (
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
