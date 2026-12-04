import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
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
import { prNumberLabel, prStatusKey, sessionPrUrl } from '@cindy/maker-shared';
import { translatePlural, useI18n, type MessageKey } from '../i18n';
import {
  prCardTitle,
  resolvePrHeadline,
  type OkPrStatus,
  type PrHeadline,
  type ThreadPrEntry,
} from '../prStatus';
import { resolveHorizontalScrollEdges } from '../responsive';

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

/**
 * Check results as one bar, a segment in its own colour for each kind that has any: passed,
 * skipped, failed, then the ones still running, which carry a moving light.
 */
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
const HEADLINE_ICONS: Readonly<Partial<Record<PrHeadline['key'], LucideIcon>>> = {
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

function reducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

/**
 * One request as a card that leaves for its page. The border and glyph say what state it is in,
 * the bottom edge shows its checks, and one or two marks say what matters about it now; the words
 * for all of it are in the hover text and the card's name.
 */
function PrCard({
  entry,
  idPrefix,
  animateEnter,
}: {
  entry: ThreadPrEntry;
  /** What goes before the number when a number alone does not say which request this is. */
  idPrefix: string;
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
  const number = prNumberLabel(ref);
  const title = status?.title?.trim() || repo;
  const unresolved = status?.unresolvedCount ?? 0;
  const HeadlineIcon = HEADLINE_ICONS[headline.key];

  const checksLabel = checks
    ? (
        [
          ['thread.pr.checks.failed', checks.failed],
          ['thread.pr.checks.running', checks.pending],
          ['thread.pr.checks.passed', checks.passed],
          ['thread.pr.checks.skipped', checks.skipped],
        ] as Array<[MessageKey, number]>
      )
        .filter(([, count]) => count > 0)
        .map(([label, count]) => `${t(label)} ${count}`)
        .join(' · ')
    : '';
  const branch = status?.branch?.trim();
  const baseBranch = status?.baseBranch?.trim();
  const facts = [
    headlineText,
    checksLabel,
    unresolved > 0 && headline.key !== 'threadsOpen' ? `${t('thread.pr.threads')} ${unresolved}` : '',
  ].filter(Boolean);
  const hoverText = [
    title,
    `${repo}${number}${branch ? ` · ${branch}${baseBranch ? ` → ${baseBranch}` : ''}` : ''}`,
    facts.join(' · '),
  ].join('\n');

  // Values that replace earlier ones animate in; the ones a card is first drawn with do not.
  const seenRef = useRef(false);
  useEffect(() => {
    seenRef.current = true;
  }, []);
  const cardRef = useRef<HTMLElement | null>(null);
  const flashRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!animateEnter) return;
    playOnce(
      cardRef.current,
      [
        { opacity: 0, transform: 'scale(0.94)' },
        { opacity: 1, transform: 'scale(1)' },
      ],
      380,
    );
  }, []);
  // A status that just changed lights the card's edge once, as it slides to the front.
  const changedAt = entry.changedAt;
  useLayoutEffect(() => {
    if (!seenRef.current || changedAt === undefined) return;
    playOnce(flashRef.current, [{ opacity: 0.9 }, { opacity: 0 }], 900);
  }, [changedAt]);

  const content = (
    <>
      <StateGlyph key={status?.status ?? 'unknown'} status={status} pending={pending} animate={seenRef.current} />
      <span className="nara-pr-card-main">
        <span className="nara-pr-card-title">{prCardTitle(title)}</span>
        <span className="nara-pr-card-meta">
          <span className="nara-pr-card-id">{`${idPrefix}${number}`}</span>
          {status && live && <ChecksMeter status={status} label={checksLabel} />}
          <span className="nara-pr-card-marks">
            {HeadlineIcon && (
              <Swap
                key={`${headline.key}:${headline.count ?? ''}`}
                className="nara-pr-card-mark"
                animate={seenRef.current}
              >
                <span data-tone={headline.tone} title={headlineText}>
                  <HeadlineIcon size={12} strokeWidth={2.3} aria-hidden="true" />
                  {headline.count !== undefined && <span>{headline.count}</span>}
                </span>
              </Swap>
            )}
            {unresolved > 0 && headline.key !== 'threadsOpen' && (
              <span className="nara-pr-card-mark">
                <span data-tone="wait" title={t('thread.pr.threads')}>
                  <MessageSquare size={12} strokeWidth={2.2} aria-hidden="true" />
                  <span>{unresolved}</span>
                </span>
              </span>
            )}
          </span>
        </span>
      </span>
      <span ref={flashRef} className="nara-pr-card-flash" aria-hidden="true" />
    </>
  );
  const shared = {
    className: 'nara-pr-card',
    'data-pr-key': prStatusKey(ref),
    'data-state': status?.status ?? 'unknown',
    title: hoverText,
  };
  return url ? (
    <a
      {...shared}
      ref={(el) => {
        cardRef.current = el;
      }}
      href={url}
      target="_blank"
      rel="noreferrer"
      aria-label={`${repo}${number} · ${title} · ${facts.join(' · ')}`}
    >
      {content}
    </a>
  ) : (
    <span
      {...shared}
      ref={(el) => {
        cardRef.current = el;
      }}
    >
      {content}
    </span>
  );
}

/**
 * The pull and merge requests linked to the task, as one row of cards under the conversation:
 * the most recently active first, a fixed height however many there are, and each a link to its
 * page. When the order changes, every card slides from where it was to where it now belongs.
 */
export function PrStatusPanel({ threadId, entries }: { threadId: string; entries: readonly ThreadPrEntry[] }) {
  const { t } = useI18n();
  // Cards drawn when a task opens are simply there; a request that turns up later arrives.
  const [armedFor, setArmedFor] = useState<string | null>(null);
  useEffect(() => {
    setArmedFor(threadId);
  }, [threadId]);

  const stripRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const syncEdges = useCallback(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const next = resolveHorizontalScrollEdges(strip.scrollLeft, strip.clientWidth, strip.scrollWidth);
    setEdges((prev) => (prev.left === next.left && prev.right === next.right ? prev : next));
  }, []);
  const count = entries.length;
  useLayoutEffect(() => {
    syncEdges();
    const strip = stripRef.current;
    if (!strip || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncEdges);
    observer.observe(strip);
    return () => observer.disconnect();
    // The strip is a new element for each task, so the observer follows it.
  }, [count, syncEdges, threadId]);

  // Reorder: note where each card sits, and after the new order is laid out move it back to its
  // old place and let it slide home. `offsetLeft` ignores transforms, so a slide in flight does
  // not skew the next one.
  const order = entries.map((entry) => prStatusKey(entry.ref)).join(' ');
  const placesRef = useRef<{ threadId: string; left: Map<string, number> }>({ threadId, left: new Map() });
  useLayoutEffect(() => {
    const strip = stripRef.current;
    const before = placesRef.current;
    const left = new Map<string, number>();
    placesRef.current = { threadId, left };
    if (!strip) return;
    const cards = [...strip.children] as HTMLElement[];
    for (const card of cards) {
      if (card.dataset.prKey) left.set(card.dataset.prKey, card.offsetLeft);
    }
    if (before.threadId !== threadId || reducedMotion()) return;
    for (const card of cards) {
      const was = card.dataset.prKey ? before.left.get(card.dataset.prKey) : undefined;
      const now = card.dataset.prKey ? left.get(card.dataset.prKey) : undefined;
      if (was === undefined || now === undefined || was === now || typeof card.animate !== 'function') continue;
      card.animate([{ transform: `translateX(${was - now}px)` }, { transform: 'translateX(0)' }], {
        duration: 520,
        easing: EASE_OUT,
      });
    }
  }, [order, threadId]);

  if (count === 0) return null;
  // A number alone names a request only while the task stays in one repository. Across several,
  // the repository's name goes before it, and its owner too where two share a name (a fork).
  const repos = new Map<string, Set<string>>();
  for (const { ref } of entries) {
    const name = ref.repo.toLowerCase();
    repos.set(name, (repos.get(name) ?? new Set()).add(ref.owner.toLowerCase()));
  }
  const severalRepos = [...repos.values()].reduce((sum, owners) => sum + owners.size, 0) > 1;
  const idPrefixFor = (entry: ThreadPrEntry): string => {
    if (!severalRepos) return '';
    const { owner, repo } = entry.ref;
    return (repos.get(repo.toLowerCase())?.size ?? 0) > 1 ? `${owner}/${repo}` : repo;
  };
  return (
    <section
      className="nara-pr-panel"
      aria-label={t('thread.pr.panelLabel')}
      data-more-left={edges.left ? 'true' : undefined}
      data-more-right={edges.right ? 'true' : undefined}
    >
      {/* Keyed by task, so one task's sideways scroll is not carried into the next. */}
      <div key={threadId} ref={stripRef} className="nara-pr-strip" onScroll={syncEdges}>
        {entries.map((entry) => (
          <PrCard
            key={`${threadId}:${prStatusKey(entry.ref)}`}
            entry={entry}
            idPrefix={idPrefixFor(entry)}
            animateEnter={armedFor === threadId}
          />
        ))}
      </div>
    </section>
  );
}
