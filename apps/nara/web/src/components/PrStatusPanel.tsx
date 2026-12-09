import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { MessageSquare } from 'lucide-react';
import { prNumberLabel, prStatusKey, sessionPrUrl } from '@cindy/maker-shared';
import { useI18n } from '../i18n';
import { prCardTitle, resolvePrHeadline, type ThreadPrEntry } from '../prStatus';
import { resolveHorizontalScrollEdges } from '../responsive';
import { edgeOrbitLapFractionNearest, startEdgeOrbitAt } from './prEdgeLight';
import { PrHoverCard, usePrHoverCard } from './PrHoverCard';
import {
  ChecksMeter,
  EASE_OUT,
  HEADLINE_ICONS,
  StateGlyph,
  playOnce,
  prChecksLabel,
  prHeadlineText,
  reducedMotion,
} from './PrStatusParts';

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

const EDGE_LIGHT_RESUMES_ORBIT_AFTER_POINTER_REST_MS = 420;

function usePointerFollowingEdgeLight(hoverProps: HTMLAttributes<HTMLElement>): HTMLAttributes<HTMLElement> {
  const restTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(restTimer.current), []);
  return {
    ...hoverProps,
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType !== 'mouse' || reducedMotion()) return;
      const el = event.currentTarget;
      const rect = el.getBoundingClientRect();
      const pointerX = event.clientX - rect.left;
      const pointerY = event.clientY - rect.top;
      el.style.setProperty('--nara-pr-light-x', `${Math.round(pointerX)}px`);
      el.style.setProperty('--nara-pr-light-y', `${Math.round(pointerY)}px`);
      el.dataset.light = 'follow';
      window.clearTimeout(restTimer.current);
      restTimer.current = window.setTimeout(() => {
        startEdgeOrbitAt(el, edgeOrbitLapFractionNearest(pointerX, pointerY, rect.width, rect.height));
        delete el.dataset.light;
      }, EDGE_LIGHT_RESUMES_ORBIT_AFTER_POINTER_REST_MS);
    },
    onPointerLeave: (event: ReactPointerEvent<HTMLElement>) => {
      window.clearTimeout(restTimer.current);
      delete event.currentTarget.dataset.light;
      hoverProps.onPointerLeave?.(event);
    },
  };
}

/**
 * One request as a card that leaves for its page. The border and glyph say what state it is in,
 * the bottom edge shows its checks, and one or two marks say what matters about it now; the words
 * for all of it are in the card's name and in the panel that opens from it.
 */
function PrCard({
  entry,
  idPrefix,
  animateEnter,
  expanded,
  hoverProps,
}: {
  entry: ThreadPrEntry;
  /** What goes before the number when a number alone does not say which request this is. */
  idPrefix: string;
  animateEnter: boolean;
  /** Whether this card's panel is open. */
  expanded: boolean;
  hoverProps: HTMLAttributes<HTMLElement>;
}) {
  const { t, locale } = useI18n();
  const { ref } = entry;
  const status = entry.status?.ok ? entry.status : null;
  const headline = resolvePrHeadline(entry.status);
  const headlineText = prHeadlineText(headline, locale, t);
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
  const lightProps = usePointerFollowingEdgeLight(hoverProps);

  const checksLabel = prChecksLabel(checks, t);
  const facts = [
    headlineText,
    checksLabel,
    unresolved > 0 && headline.key !== 'threadsOpen' ? `${t('thread.pr.threads')} ${unresolved}` : '',
  ].filter(Boolean);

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
                <span data-tone={headline.tone}>
                  <HeadlineIcon size={12} strokeWidth={2.3} aria-hidden="true" />
                  {headline.count !== undefined && <span>{headline.count}</span>}
                </span>
              </Swap>
            )}
            {unresolved > 0 && headline.key !== 'threadsOpen' && (
              <span className="nara-pr-card-mark">
                <span data-tone="wait">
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
    'aria-expanded': expanded,
    ...lightProps,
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
  const hover = usePrHoverCard(threadId);
  const hoverEntry = hover.target ? entries.find((entry) => prStatusKey(entry.ref) === hover.target?.key) : undefined;
  // A request unlinked while its panel is open takes the panel with it.
  const orphaned = hover.target !== null && !hoverEntry;
  const dismissHover = hover.dismiss;
  useEffect(() => {
    if (orphaned) dismissHover();
  }, [orphaned, dismissHover]);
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
        {entries.map((entry) => {
          const key = prStatusKey(entry.ref);
          return (
            <PrCard
              key={`${threadId}:${key}`}
              entry={entry}
              idPrefix={idPrefixFor(entry)}
              animateEnter={armedFor === threadId}
              expanded={hover.target?.key === key}
              hoverProps={hover.cardProps(key)}
            />
          );
        })}
      </div>
      {hover.target && hoverEntry && (
        <PrHoverCard
          key={hover.target.key}
          threadId={threadId}
          entry={hoverEntry}
          anchor={hover.target.el}
          rested={hover.target.rested}
          leaving={hover.leaving}
          panelRef={hover.panelRef}
          onDismiss={hover.dismiss}
          {...hover.panelProps}
        />
      )}
    </section>
  );
}
