import { useLayoutEffect, useRef } from 'react';
import {
  ArrowDown,
  Check,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleHelp,
  Eye,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  MessageSquare,
  TriangleAlert,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { PrChecksSummary } from '@cindy/maker-shared';
import { translatePlural, type MessageKey, type SupportedLocale } from '../i18n';
import type { OkPrStatus, PrHeadline } from '../prStatus';

/** What a request's card and the panel that opens from it both draw with. */

export const EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';

const HEADLINE_KEYS: Readonly<Record<PrHeadline['key'], MessageKey | [one: MessageKey, many: MessageKey]>> = {
  merged: 'thread.pr.headline.merged',
  closed: 'thread.pr.headline.closed',
  checksFailed: ['thread.pr.headline.checksFailedOne', 'thread.pr.headline.checksFailedMany'],
  conflict: 'thread.pr.headline.conflict',
  changesRequested: 'thread.pr.headline.changesRequested',
  checksRunning: ['thread.pr.headline.checksRunningOne', 'thread.pr.headline.checksRunningMany'],
  threadsOpen: ['thread.pr.headline.threadsOpenOne', 'thread.pr.headline.threadsOpenMany'],
  draft: 'thread.pr.headline.draft',
  ready: 'thread.pr.headline.ready',
  behind: 'thread.pr.headline.behind',
  reviewRequired: 'thread.pr.headline.reviewRequired',
  checksPassed: 'thread.pr.headline.checksPassed',
  open: 'thread.pr.headline.open',
  unavailable: 'thread.pr.headline.unavailable',
};

/**
 * One-shot motion through the Web Animations API, so it cannot replay when the transcript returns
 * from `display: none` (the chat tab stays mounted).
 */
export function playOnce(el: HTMLElement | null, keyframes: Keyframe[], duration: number): void {
  if (!el || typeof el.animate !== 'function') return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  el.animate(keyframes, { duration, easing: EASE_OUT });
}

export function StateGlyph({ status, pending, animate }: { status: OkPrStatus | null; pending: boolean; animate: boolean }) {
  const state = status?.status ?? 'unknown';
  const Icon =
    state === 'merged'
      ? GitMerge
      : state === 'closed'
        ? GitPullRequestClosed
        : state === 'draft'
          ? GitPullRequestDraft
          : GitPullRequest;
  const ref = useRef<HTMLSpanElement>(null);
  const rippleRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!animate) return;
    playOnce(
      ref.current,
      [
        { opacity: 0, transform: 'scale(0.6)' },
        { opacity: 1, transform: 'scale(1)' },
      ],
      420,
    );
    playOnce(
      rippleRef.current,
      [
        { opacity: 0.5, transform: 'scale(1)' },
        { opacity: 0, transform: 'scale(1.9)' },
      ],
      620,
    );
  }, []);
  return (
    <span className="nara-pr-glyph" data-state={state} aria-hidden="true">
      <span ref={rippleRef} className="nara-pr-glyph-ripple" />
      {pending && <span className="nara-pr-glyph-breath" />}
      <span ref={ref} className="nara-pr-glyph-icon">
        <Icon size={13} strokeWidth={2} />
      </span>
    </span>
  );
}

/**
 * Check results as one bar, a segment in its own colour for each kind that has any: passed,
 * skipped, failed, then the ones still running, which carry a moving light.
 */
export function ChecksMeter({ status, label }: { status: OkPrStatus; label: string }) {
  const checks = status.checks;
  if (!checks || checks.total <= 0) return null;
  const parts: Array<[kind: string, count: number]> = [
    ['passed', checks.passed],
    ['skipped', checks.skipped],
    ['failed', checks.failed],
    ['pending', checks.pending],
  ];
  return (
    <span className="nara-pr-meter" role="img" aria-label={label}>
      {parts.filter(([, count]) => count > 0).map(([kind, count]) => (
        <span
          key={kind}
          className="nara-pr-meter-part"
          data-kind={kind}
          style={{ flexGrow: Math.max(0, count) }}
        >
          {kind === 'pending' && <span className="nara-pr-meter-sheen" />}
        </span>
      ))}
    </span>
  );
}

/** The headline as a mark on the card. States the border and glyph already show need none. */
export const HEADLINE_ICONS: Readonly<Partial<Record<PrHeadline['key'], LucideIcon>>> = {
  checksFailed: X,
  conflict: TriangleAlert,
  changesRequested: CircleAlert,
  checksRunning: CircleDashed,
  threadsOpen: MessageSquare,
  ready: CircleCheck,
  behind: ArrowDown,
  reviewRequired: Eye,
  checksPassed: Check,
  unavailable: CircleHelp,
};

export function reducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

/** The headline in words. */
export function prHeadlineText(
  headline: PrHeadline,
  locale: SupportedLocale,
  t: (key: MessageKey) => string,
): string {
  const keys = HEADLINE_KEYS[headline.key];
  return Array.isArray(keys) ? translatePlural(locale, headline.count ?? 0, keys[0], keys[1]) : t(keys);
}

/** The check counts in words, the kinds that have any: `Failed 2 · Running 1 · Passed 3`. */
export function prChecksLabel(checks: PrChecksSummary | null | undefined, t: (key: MessageKey) => string): string {
  if (!checks) return '';
  return (
    [
      ['thread.pr.checks.failed', checks.failed],
      ['thread.pr.checks.running', checks.pending],
      ['thread.pr.checks.passed', checks.passed],
      ['thread.pr.checks.skipped', checks.skipped],
    ] as Array<[MessageKey, number]>
  )
    .filter(([, count]) => count > 0)
    .map(([label, count]) => `${t(label)} ${count}`)
    .join(' · ');
}
