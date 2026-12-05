import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Check, CircleAlert, CircleCheck, CircleDashed, Minus, X } from 'lucide-react';
import { prNumberLabel, sessionPrUrl } from '@cindy/maker-shared';
import { useI18n, type MessageKey } from '../i18n';
import type { PrCheckItem, PrCheckState, PrDetails, PrReviewer } from '../prDetails';
import { prCommentCount, resolvePrHeadline, type OkPrStatus, type PrTone, type ThreadPrEntry } from '../prStatus';
import { formatActivityDuration } from '../transcriptModel';
import { usePrDetails } from '../usePrDetails';
import { ChecksMeter, HEADLINE_ICONS, StateGlyph, prChecksLabel, prHeadlineText } from './PrStatusParts';

/** Resting on a card this long opens its panel; passing over the row on the way elsewhere does not. */
const OPEN_DELAY_MS = 320;
/** Long enough to cross the gap from the card to its panel. */
const CLOSE_DELAY_MS = 160;
/** Moving on to another card this soon after a panel closed opens the next one at once. */
const WARM_WINDOW_MS = 400;
/**
 * A panel opened without that rest (the pointer moved on from another card, or focus arrived)
 * waits this long, with the pointer or focus still on it, before asking the computer for
 * anything: a sweep along the row reads nothing.
 */
const READ_DWELL_MS = 200;
/** A click this soon after a touch began is that touch's tap. */
const TAP_WINDOW_MS = 800;
const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 8;
const PANEL_WIDTH = 372;
/** With this much room above the card the panel opens upward, away from the composer. */
const ROOM_ABOVE = 440;
const MAX_SKELETON_ROWS = 6;
/** Uneven on purpose: rows of names still to come, not a block. */
const SKELETON_WIDTHS = [62, 44, 71, 38, 55, 48];

export interface PrHoverTarget {
  key: string;
  el: HTMLElement;
  /** Opened on purpose (a rest, a tap) rather than in passing. */
  rested: boolean;
}

const panelLinks = (panel: HTMLElement | null): HTMLElement[] =>
  panel ? [...panel.querySelectorAll<HTMLElement>('a[href]')] : [];

/**
 * Which card's panel is open. A mouse opens it by resting on the card and keeps it open while over
 * the card or the panel; the keyboard opens it by focusing the card. A touch has no hover, so a tap
 * opens the panel instead of leaving for the request's page, which the panel's title then links to.
 *
 * The panel hangs off the end of the page, out of the card's place in the tab order, so Tab is
 * carried across by hand: from the card into the panel's links, and from its last link on to
 * whatever follows the card. Escape from inside the panel returns to the card. While the keyboard
 * is on the card or in the panel, the pointer wandering off does not take the panel away.
 */
export function usePrHoverCard(resetKey: string) {
  const [target, setTarget] = useState<PrHoverTarget | null>(null);
  // On its way out: neither the pointer nor focus is on the card or its panel.
  const [leaving, setLeaving] = useState(false);
  const targetRef = useRef<PrHoverTarget | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const closedAt = useRef(0);
  const touchAt = useRef(0);
  const quietFocus = useRef(false);
  // The keyboard is on the card or in its panel, having come by Tab.
  const keyboardHere = useRef(false);

  const clear = (timer: { current: number | null }) => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };
  const show = useCallback((next: PrHoverTarget | null) => {
    clear(openTimer);
    clear(closeTimer);
    if (targetRef.current && !next) closedAt.current = Date.now();
    targetRef.current = next;
    keyboardHere.current = false;
    setTarget(next);
    setLeaving(false);
  }, []);
  const dismiss = useCallback(() => show(null), [show]);
  const stay = useCallback(() => {
    clear(closeTimer);
    setLeaving(false);
  }, []);
  const closeSoon = useCallback(() => {
    clear(openTimer);
    clear(closeTimer);
    if (!targetRef.current) return;
    setLeaving(true);
    closeTimer.current = window.setTimeout(dismiss, CLOSE_DELAY_MS);
  }, [dismiss]);
  /** The pointer left: the panel goes, unless the keyboard is what holds it open. */
  const pointerLeft = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === 'mouse' && !keyboardHere.current) closeSoon();
  };
  /** Focus left for somewhere that is neither the card nor its panel. */
  const focusLeft = () => {
    keyboardHere.current = false;
    closeSoon();
  };

  // Another task's cards are other requests.
  useEffect(() => dismiss, [resetKey, dismiss]);

  const open = target !== null;
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const card = targetRef.current?.el;
      const inside = panelRef.current?.contains(document.activeElement) === true;
      dismiss();
      if (!inside || !card) return;
      // Back to the card, without that focus opening the panel again.
      quietFocus.current = true;
      card.focus();
      quietFocus.current = false;
    };
    // A press anywhere but the card or its panel puts the panel away.
    const onPointerDown = (event: PointerEvent) => {
      const at = event.target as Node | null;
      if (at && (panelRef.current?.contains(at) || targetRef.current?.el.contains(at))) return;
      dismiss();
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open, dismiss]);

  const cardProps = (key: string) => ({
    onPointerEnter: (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType !== 'mouse') return;
      const el = event.currentTarget;
      stay();
      clear(openTimer);
      if (targetRef.current?.key === key) return;
      const warm = targetRef.current !== null || Date.now() - closedAt.current < WARM_WINDOW_MS;
      if (warm) show({ key, el, rested: false });
      else {
        openTimer.current = window.setTimeout(() => el.isConnected && show({ key, el, rested: true }), OPEN_DELAY_MS);
      }
    },
    onPointerLeave: pointerLeft,
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
      touchAt.current = event.pointerType === 'mouse' ? 0 : Date.now();
    },
    onClick: (event: ReactMouseEvent<HTMLElement>) => {
      if (Date.now() - touchAt.current > TAP_WINDOW_MS) return;
      event.preventDefault();
      show(targetRef.current?.key === key ? null : { key, el: event.currentTarget, rested: true });
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
      touchAt.current = 0;
      if (event.key !== 'Tab' || event.shiftKey || targetRef.current?.key !== key) return;
      const first = panelLinks(panelRef.current)[0];
      if (!first) return;
      event.preventDefault();
      first.focus();
    },
    onFocus: (event: ReactFocusEvent<HTMLElement>) => {
      const el = event.currentTarget;
      if (quietFocus.current || typeof el.matches !== 'function' || !el.matches(':focus-visible')) return;
      stay();
      if (targetRef.current?.key !== key) show({ key, el, rested: false });
      keyboardHere.current = true;
    },
    onBlur: (event: ReactFocusEvent<HTMLElement>) => {
      if (!panelRef.current?.contains(event.relatedTarget as Node | null)) focusLeft();
    },
  });
  const panelProps = {
    onPointerEnter: stay,
    onPointerLeave: pointerLeft,
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
      const card = targetRef.current?.el;
      if (event.key !== 'Tab' || !card) return;
      const links = panelLinks(panelRef.current);
      const at = links.indexOf(event.target as HTMLElement);
      if (event.shiftKey ? at !== 0 : at !== links.length - 1) return;
      // Back onto the card. Going forward, the key then carries on from there by itself, to
      // whatever follows the card; going back, the card is where it should stop.
      if (event.shiftKey) event.preventDefault();
      quietFocus.current = true;
      card.focus();
      quietFocus.current = false;
      if (event.shiftKey) stay();
      else focusLeft();
    },
    onBlur: (event: ReactFocusEvent<HTMLElement>) => {
      const to = event.relatedTarget as Node | null;
      if (!panelRef.current?.contains(to) && !targetRef.current?.el.contains(to)) focusLeft();
    },
  };
  return { target, leaving, panelRef, cardProps, panelProps, dismiss };
}

/** A clock that ticks only while something on show is counting. */
function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
}

const CHECK_LABELS: Readonly<Record<PrCheckState, MessageKey>> = {
  failed: 'thread.pr.checks.failed',
  running: 'thread.pr.checks.running',
  queued: 'thread.pr.checks.queued',
  passed: 'thread.pr.checks.passed',
  skipped: 'thread.pr.checks.skipped',
};

function CheckIcon({ state }: { state: PrCheckState }) {
  if (state === 'running') return <span className="nara-pr-pop-spin" />;
  const Icon = state === 'failed' ? X : state === 'passed' ? Check : state === 'skipped' ? Minus : CircleDashed;
  return <Icon size={13} strokeWidth={2.4} aria-hidden="true" />;
}

function CheckRow({ check, now, index }: { check: PrCheckItem; now: number; index: number }) {
  const { t, locale } = useI18n();
  const took =
    check.startedAt === undefined || check.state === 'queued'
      ? null
      : check.state === 'running'
        ? now - check.startedAt
        : check.completedAt !== undefined
          ? check.completedAt - check.startedAt
          : null;
  const label = t(CHECK_LABELS[check.state]);
  const body = (
    <>
      <span className="nara-pr-pop-check-icon" title={label} role="img" aria-label={label}>
        <CheckIcon state={check.state} />
      </span>
      <span className="nara-pr-pop-check-name">{check.name}</span>
      {took !== null && took >= 0 && (
        <span className="nara-pr-pop-check-time">{formatActivityDuration(took, locale)}</span>
      )}
    </>
  );
  const shared = {
    className: 'nara-pr-pop-check',
    'data-state': check.state,
    style: { '--i': Math.min(index, 10) } as CSSProperties,
  };
  return (
    <li>
      {check.url ? (
        <a {...shared} href={check.url} target="_blank" rel="noreferrer">
          {body}
        </a>
      ) : (
        <span {...shared}>{body}</span>
      )}
    </li>
  );
}

/** Where the request stands with its reviewers, from GitHub's own decision or else the verdicts given. */
function approvalState(
  status: OkPrStatus,
  reviewers: readonly PrReviewer[] | null,
): { key: MessageKey; tone: PrTone } | null {
  const decision = status.reviewDecision;
  const asked = decision === 'CHANGES_REQUESTED' || reviewers?.some((r) => r.verdict === 'changesRequested');
  if (asked && decision !== 'APPROVED') return { key: 'thread.pr.headline.changesRequested', tone: 'wait' };
  if (decision === 'APPROVED') return { key: 'thread.pr.detail.approved', tone: 'good' };
  if (decision === 'REVIEW_REQUIRED') return { key: 'thread.pr.headline.reviewRequired', tone: 'wait' };
  return reviewers?.length ? { key: 'thread.pr.detail.approved', tone: 'good' } : null;
}

function Sections({ status, details, loading }: { status: OkPrStatus; details: PrDetails | null; loading: boolean }) {
  const { t, locale } = useI18n();
  const checks = status.checks ?? null;
  const rows = details?.checks ?? null;
  const now = useNow(rows?.some((check) => check.state === 'running') === true);
  const checksLabel = prChecksLabel(checks, t);
  const unresolved = status.unresolvedCount;
  const comments = prCommentCount(status);
  const reviewers = details?.reviewers ?? null;
  const approval = approvalState(status, reviewers);
  const none = <span className="nara-pr-pop-value" data-tone="none">—</span>;

  return (
    <>
      <section className="nara-pr-pop-section">
        <div className="nara-pr-pop-row-head">
          <span className="nara-pr-pop-label">{t('thread.pr.detail.checks')}</span>
          {checks && checks.total > 0 ? (
            <>
              <ChecksMeter status={status} label={checksLabel} />
              <span className="nara-pr-pop-value">{`${checks.total - checks.pending}/${checks.total}`}</span>
            </>
          ) : (
            none
          )}
        </div>
        {rows && rows.length > 0 ? (
          <ul className="nara-pr-pop-list nara-pr-pop-checks">
            {rows.map((check, index) => (
              <CheckRow key={check.id} check={check} now={now} index={index} />
            ))}
          </ul>
        ) : loading && checks && checks.total > 0 ? (
          <div className="nara-pr-pop-skeleton" aria-hidden="true">
            {Array.from({ length: Math.min(checks.total, MAX_SKELETON_ROWS) }, (_, index) => (
              <span key={index} style={{ '--i': index, '--w': `${SKELETON_WIDTHS[index % SKELETON_WIDTHS.length]}%` } as CSSProperties} />
            ))}
          </div>
        ) : (
          checksLabel && <div className="nara-pr-pop-note">{checksLabel}</div>
        )}
      </section>

      <section className="nara-pr-pop-section">
        <div className="nara-pr-pop-row-head">
          <span className="nara-pr-pop-label">{t('thread.pr.detail.comments')}</span>
          {comments != null ? (
            <span className="nara-pr-pop-value" data-tone={unresolved ? 'wait' : undefined}>
              {comments.toLocaleString(locale)}
              {unresolved ? ` · ${t('thread.pr.detail.unresolved', { count: unresolved })}` : null}
            </span>
          ) : unresolved == null ? (
            none
          ) : unresolved > 0 ? (
            <span className="nara-pr-pop-value" data-tone="wait">
              {t('thread.pr.detail.unresolved', { count: unresolved })}
            </span>
          ) : (
            <span className="nara-pr-pop-value" data-tone="good">
              {t('thread.pr.detail.noneOpen')}
            </span>
          )}
        </div>
      </section>

      <section className="nara-pr-pop-section">
        <div className="nara-pr-pop-row-head">
          <span className="nara-pr-pop-label">{t('thread.pr.detail.approvals')}</span>
          {approval ? (
            <span className="nara-pr-pop-value" data-tone={approval.tone}>
              {t(approval.key)}
            </span>
          ) : (
            none
          )}
        </div>
        {reviewers && reviewers.length > 0 && (
          <ul className="nara-pr-pop-reviewers">
            {reviewers.map((reviewer, index) => {
              const approved = reviewer.verdict === 'approved';
              const label = t(approved ? 'thread.pr.detail.approved' : 'thread.pr.headline.changesRequested');
              const Icon = approved ? CircleCheck : CircleAlert;
              return (
                <li
                  key={reviewer.login}
                  data-tone={approved ? 'good' : 'wait'}
                  title={label}
                  style={{ '--i': Math.min(index, 10) } as CSSProperties}
                >
                  <Icon size={12} strokeWidth={2.3} role="img" aria-label={label} />
                  <span>{reviewer.login}</span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
  );
}

/**
 * The panel a card opens: the request's whole title, which is the way to its page, where it
 * stands, and what is behind the card's counts. It hangs above its card (below when there is no
 * room) and follows the card as the conversation scrolls or the cards change places.
 */
export function PrHoverCard({
  threadId,
  entry,
  anchor,
  rested,
  leaving,
  panelRef,
  onDismiss,
  onPointerEnter,
  onPointerLeave,
  onKeyDown,
  onBlur,
}: {
  threadId: string;
  entry: ThreadPrEntry;
  anchor: HTMLElement;
  rested: boolean;
  leaving: boolean;
  panelRef: { current: HTMLDivElement | null };
  onDismiss: () => void;
  onPointerEnter: () => void;
  onPointerLeave: (event: ReactPointerEvent<HTMLElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  onBlur: (event: ReactFocusEvent<HTMLElement>) => void;
}) {
  const { t, locale } = useI18n();
  // Mounted anew for each card, so this counts the rest on this card's panel. Leaving starts the
  // count over: the panel outlives the pointer by a moment, and must not read in that moment.
  const [looking, setLooking] = useState(rested);
  useEffect(() => {
    if (looking || leaving) return;
    const timer = window.setTimeout(() => setLooking(true), READ_DWELL_MS);
    return () => window.clearTimeout(timer);
  }, [looking, leaving]);
  const { details, loading } = usePrDetails(threadId, entry, looking && !leaving);
  const { ref } = entry;
  const status = entry.status?.ok ? entry.status : null;
  const headline = resolvePrHeadline(entry.status);
  const HeadlineIcon = HEADLINE_ICONS[headline.key];
  const repo = `${ref.owner}/${ref.repo}`;
  const title = status?.title?.trim() || repo;
  const url = sessionPrUrl(ref);
  const branch = status?.branch?.trim();
  const baseBranch = status?.baseBranch?.trim();
  const pending = (status?.status === 'open' || status?.status === 'draft') && (status.checks?.pending ?? 0) > 0;

  // Above or below is settled once, when the panel opens, so it never jumps across its card.
  const [above] = useState(() => {
    const rect = anchor.getBoundingClientRect();
    return rect.top - VIEWPORT_MARGIN >= ROOM_ABOVE || rect.top >= window.innerHeight - rect.bottom;
  });
  // The card moves without any event to say so (the conversation grows, the cards reorder), so
  // the panel checks where its card is on every frame while it is open and writes its own place.
  useLayoutEffect(() => {
    let frame = 0;
    let last = '';
    const place = () => {
      const panel = panelRef.current;
      if (!panel) return;
      if (!anchor.isConnected) return onDismiss();
      const rect = anchor.getBoundingClientRect();
      const { innerWidth: vw, innerHeight: vh } = window;
      if (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw || rect.width === 0) return onDismiss();
      const width = Math.min(PANEL_WIDTH, vw - VIEWPORT_MARGIN * 2);
      const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, vw - width - VIEWPORT_MARGIN));
      const edge = above ? vh - rect.top + ANCHOR_GAP : rect.bottom + ANCHOR_GAP;
      const room = (above ? rect.top : vh - rect.bottom) - ANCHOR_GAP - VIEWPORT_MARGIN;
      const next = `${Math.round(left)}|${Math.round(edge)}|${Math.round(width)}|${Math.round(room)}`;
      if (next === last) return;
      last = next;
      panel.style.left = `${Math.round(left)}px`;
      panel.style.width = `${Math.round(width)}px`;
      panel.style.maxHeight = `${Math.max(120, Math.round(room))}px`;
      panel.style[above ? 'bottom' : 'top'] = `${Math.round(edge)}px`;
    };
    const tick = () => {
      place();
      frame = window.requestAnimationFrame(tick);
    };
    place();
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [above, anchor, onDismiss, panelRef]);

  return createPortal(
    <div
      ref={(el) => {
        panelRef.current = el;
      }}
      className="nara-pr-pop"
      role="dialog"
      aria-label={`${repo}${prNumberLabel(ref)} · ${title}`}
      data-state={status?.status ?? 'unknown'}
      data-place={above ? 'above' : 'below'}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
    >
      <header className="nara-pr-pop-head">
        <StateGlyph key={status?.status ?? 'unknown'} status={status} pending={pending} animate={false} />
        <div className="nara-pr-pop-heading">
          {url ? (
            <a className="nara-pr-pop-title" href={url} target="_blank" rel="noreferrer">
              {title}
              <ArrowUpRight size={13} strokeWidth={2.2} aria-hidden="true" />
            </a>
          ) : (
            <span className="nara-pr-pop-title">{title}</span>
          )}
          <div className="nara-pr-pop-sub">
            <span className="nara-pr-pop-id">{`${repo}${prNumberLabel(ref)}`}</span>
            {branch && (
              <span className="nara-pr-pop-branch" title={baseBranch ? `${branch} → ${baseBranch}` : branch}>
                <span>{branch}</span>
                {baseBranch && <span className="nara-pr-pop-base">{`→ ${baseBranch}`}</span>}
              </span>
            )}
          </div>
          <div className="nara-pr-pop-headline" data-tone={headline.tone}>
            {HeadlineIcon && <HeadlineIcon size={12} strokeWidth={2.3} aria-hidden="true" />}
            <span>{prHeadlineText(headline, locale, t)}</span>
          </div>
        </div>
      </header>
      {status && <Sections status={status} details={details} loading={loading} />}
    </div>,
    document.body,
  );
}
