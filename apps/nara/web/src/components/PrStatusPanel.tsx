import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  Check,
  ChevronRight,
  CircleDashed,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  MessageSquare,
  Minus,
  X,
} from 'lucide-react';
import { prNumberLabel, prStatusKey, sessionPrUrl } from '@cindy/maker-shared';
import { translatePlural, useI18n, type MessageKey } from '../i18n';
import { resolvePrHeadline, type OkPrStatus, type PrHeadline, type ThreadPrEntry } from '../prStatus';

const EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';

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
function playOnce(el: HTMLElement | null, keyframes: Keyframe[], duration: number): void {
  if (!el || typeof el.animate !== 'function') return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  el.animate(keyframes, { duration, easing: EASE_OUT });
}

/** Plays its entrance when it replaces an earlier value, never for the value a row first shows. */
function Swap({ className, animate, children }: { className: string; animate: boolean; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  // Mount-only: reads the value `animate` had when this value appeared.
  useLayoutEffect(() => {
    if (!animate) return;
    playOnce(
      ref.current,
      [
        { opacity: 0, transform: 'translateY(3px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      320,
    );
  }, []);
  return (
    <span ref={ref} className={className}>
      {children}
    </span>
  );
}

function StateGlyph({ status, pending, animate }: { status: OkPrStatus | null; pending: boolean; animate: boolean }) {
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
      {pending && <span className="nara-pr-glyph-orbit" />}
      <span ref={ref} className="nara-pr-glyph-icon">
        <Icon size={13} strokeWidth={2} />
      </span>
    </span>
  );
}

/** Check results as proportions of one bar; the part still running carries a moving light. */
function ChecksMeter({ status, label }: { status: OkPrStatus; label: string }) {
  const checks = status.checks;
  if (!checks || checks.total <= 0) return null;
  const parts: Array<[kind: string, count: number]> = [
    ['passed', checks.passed],
    ['skipped', checks.skipped],
    ['failed', checks.failed],
    ['pending', checks.pending],
  ];
  return (
    <span className="nara-pr-meter" role="img" aria-label={label} title={label}>
      {parts.map(([kind, count]) => (
        <span
          key={kind}
          className="nara-pr-meter-part"
          data-kind={kind}
          style={{ flexGrow: Math.max(0, count) }}
        >
          {kind === 'pending' && count > 0 && <span className="nara-pr-meter-sheen" />}
        </span>
      ))}
    </span>
  );
}

function PrRow({
  entry,
  expanded,
  onToggle,
  animateEnter,
}: {
  entry: ThreadPrEntry;
  expanded: boolean;
  onToggle: () => void;
  animateEnter: boolean;
}) {
  const { t, locale } = useI18n();
  const { ref } = entry;
  const status = entry.status?.ok ? entry.status : null;
  const headline = resolvePrHeadline(entry.status);
  const headlineKeys = HEADLINE_KEYS[headline.key];
  const headlineText = Array.isArray(headlineKeys)
    ? translatePlural(locale, headline.count ?? 0, headlineKeys[0], headlineKeys[1])
    : t(headlineKeys);
  const checks = status?.checks ?? null;
  const live = status?.status === 'open' || status?.status === 'draft';
  const pending = live && (checks?.pending ?? 0) > 0;
  // The address is built from the request's identity, never taken from what the computer sent back.
  const url = sessionPrUrl(ref);
  const repo = `${ref.owner}/${ref.repo}`;
  const title = status?.title?.trim() || repo;

  // Values that replace earlier ones animate in; the ones a row is first drawn with do not.
  const seenRef = useRef(false);
  useEffect(() => {
    seenRef.current = true;
  }, []);
  const rowRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!animateEnter) return;
    playOnce(
      rowRef.current,
      [
        { opacity: 0, transform: 'translateY(6px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      380,
    );
  }, []);

  const counts: Array<[kind: string, count: number, label: MessageKey, icon: ReactNode]> = checks
    ? [
        ['failed', checks.failed, 'thread.pr.checks.failed', <X size={11} strokeWidth={2.4} />],
        ['pending', checks.pending, 'thread.pr.checks.running', <CircleDashed size={11} strokeWidth={2.2} />],
        ['passed', checks.passed, 'thread.pr.checks.passed', <Check size={11} strokeWidth={2.4} />],
        ['skipped', checks.skipped, 'thread.pr.checks.skipped', <Minus size={11} strokeWidth={2.2} />],
      ]
    : [];
  const shownCounts = counts.filter(([, count]) => count > 0);
  const checksLabel = shownCounts.map(([, count, label]) => `${t(label)} ${count}`).join(' · ');
  const unresolved = status?.unresolvedCount ?? 0;
  const review =
    !live || !status
      ? null
      : status.reviewDecision === 'APPROVED'
        ? t('thread.pr.review.approved')
        : status.reviewDecision === 'CHANGES_REQUESTED'
          ? t('thread.pr.headline.changesRequested')
          : status.reviewDecision === 'REVIEW_REQUIRED'
            ? t('thread.pr.headline.reviewRequired')
            : null;
  const branch = status?.branch?.trim();
  const baseBranch = status?.baseBranch?.trim();

  return (
    <div ref={rowRef} className="nara-pr-row" data-tone={headline.tone} data-expanded={expanded ? 'true' : undefined}>
      {/* The whole line opens the row. Only the number leaves for the request's page, so a click
          meant to look closer never navigates away. The button carries the keyboard and the
          expanded state; its click reaches the line like any other. */}
      <div className="nara-pr-line" onClick={onToggle}>
        <StateGlyph
          key={status?.status ?? 'unknown'}
          status={status}
          pending={pending}
          animate={seenRef.current}
        />
        {url ? (
          <a
            className="nara-pr-number"
            href={url}
            target="_blank"
            rel="noreferrer"
            title={`${repo}${prNumberLabel(ref)}`}
            // Two requests may share a number across repositories; the name tells them apart.
            aria-label={`${repo}${prNumberLabel(ref)} · ${title}`}
            onClick={(event) => event.stopPropagation()}
          >
            {prNumberLabel(ref)}
          </a>
        ) : (
          <span className="nara-pr-number">{prNumberLabel(ref)}</span>
        )}
        <button type="button" className="nara-pr-expand" aria-expanded={expanded} title={title}>
          <span className="nara-pr-title">{title}</span>
          {status && live && <ChecksMeter status={status} label={checksLabel} />}
          <Swap key={`${headline.key}:${headline.count ?? ''}`} className="nara-pr-headline" animate={seenRef.current}>
            {headlineText}
          </Swap>
          <span className="nara-pr-chevron" aria-hidden="true">
            <ChevronRight
              size={13}
              className={expanded ? 'nara-activity-chevron is-expanded' : 'nara-activity-chevron'}
            />
          </span>
        </button>
      </div>
      <div className="nara-pr-detail" data-open={expanded ? 'true' : 'false'} inert={!expanded}>
        <div className="nara-pr-detail-clip">
          <div className="nara-pr-detail-body">
            <span className="nara-pr-branches">
              <span>{repo}</span>
              {branch && (
                <>
                  <span className="nara-pr-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="nara-pr-branch">{branch}</span>
                  {baseBranch && (
                    <>
                      <span className="nara-pr-sep" aria-hidden="true">
                        →
                      </span>
                      <span className="nara-pr-branch">{baseBranch}</span>
                    </>
                  )}
                </>
              )}
            </span>
            {(shownCounts.length > 0 || unresolved > 0 || review) && (
              <span className="nara-pr-facts">
                {shownCounts.map(([kind, count, label, icon]) => (
                  <span key={kind} className="nara-pr-fact" data-kind={kind} title={t(label)}>
                    {icon}
                    <span>{count}</span>
                    <span className="nara-pr-sr">{t(label)}</span>
                  </span>
                ))}
                {unresolved > 0 && (
                  <span className="nara-pr-fact" data-kind="threads" title={t('thread.pr.threads')}>
                    <MessageSquare size={11} strokeWidth={2.2} />
                    <span>{unresolved}</span>
                    <span className="nara-pr-sr">{t('thread.pr.threads')}</span>
                  </span>
                )}
                {review && <span className="nara-pr-fact">{review}</span>}
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * The pull and merge requests linked to the task: what state each is in, how its checks stand,
 * and the one thing that matters about it now.
 */
export function PrStatusPanel({ threadId, entries }: { threadId: string; entries: readonly ThreadPrEntry[] }) {
  const { t } = useI18n();
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  // Rows drawn when a task opens are simply there; a request that turns up later arrives.
  const [armedFor, setArmedFor] = useState<string | null>(null);
  useEffect(() => {
    setArmedFor(threadId);
  }, [threadId]);

  if (entries.length === 0) return null;
  return (
    <section className="nara-pr-panel" aria-label={t('thread.pr.panelLabel')}>
      {entries.map((entry) => {
        const key = prStatusKey(entry.ref);
        return (
          <PrRow
            key={`${threadId}:${key}`}
            entry={entry}
            expanded={expandedKeys.has(key)}
            animateEnter={armedFor === threadId}
            onToggle={() =>
              setExpandedKeys((prev) => {
                const next = new Set(prev);
                if (!next.delete(key)) next.add(key);
                return next;
              })
            }
          />
        );
      })}
    </section>
  );
}
