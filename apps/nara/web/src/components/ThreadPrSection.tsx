import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { ArrowDown, ArrowUpRight, ChevronRight, Clock } from 'lucide-react';
import { prNumberLabel, prStatusKey, sessionPrUrl } from '@cindy/maker-shared';
import { prefersReducedMotion } from '../frameClock';
import { useI18n, type MessageKey } from '../i18n';
import { animateOnce } from '../motionTokens';
import { arrangePrEntries, keepPrCardLayout, layOutPrCards, type PrCardLayout } from '../prCardOrder';
import { subscribePrFocus, takePrFocus } from '../prFocus';
import {
  mostUrgentPrEntry,
  prSecondaryMarks,
  resolvePrSignal,
  stalePrObservedAt,
  summarizePrTones,
  type PrToneCount,
} from '../prSignal';
import { prCardTitle, type ThreadPrEntry } from '../prStatus';
import { useAttending } from '../useAttending';
import { useMinuteClock } from '../useMinuteClock';
import { formatRelativeMessageTime } from './MessageActionBar';
import { edgeOrbitLapFractionNearest, startEdgeOrbitAt } from './prEdgeLight';
import { PrDetailSections } from './PrDetailSections';
import { PrFigure, usePrSentence } from './PrMarks';
import {
  ChecksMeter,
  PrMarkIcon,
  PrSignalIcon,
  PrSignalLabel,
  StateGlyph,
  isPrWorking,
  prChecksLabel,
  prEntryTitle,
  prFullName,
  prMarkText,
  prSignalText,
} from './PrStatusParts';
import { Reveal } from './Reveal';
import { SidebarSection } from './SidebarSection';

const EDGE_LIGHT_RESUMES_ORBIT_AFTER_POINTER_REST_MS = 420;

function usePointerFollowingEdgeLight(enabled: boolean): HTMLAttributes<HTMLElement> {
  const restTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(restTimer.current), []);
  useEffect(() => {
    if (!enabled) window.clearTimeout(restTimer.current);
  }, [enabled]);

  if (!enabled) return {};
  return {
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType !== 'mouse' || prefersReducedMotion()) return;
      const el = event.currentTarget;
      const rect = el.getBoundingClientRect();
      const pointerX = event.clientX - rect.left;
      const pointerY = event.clientY - rect.top;
      el.style.setProperty('--nara-pr-light-x', `${Math.round(pointerX)}px`);
      el.style.setProperty('--nara-pr-light-y', `${Math.round(pointerY)}px`);
      el.dataset.light = 'follow';
      window.clearTimeout(restTimer.current);
      restTimer.current = window.setTimeout(() => {
        startEdgeOrbitAt(
          el,
          edgeOrbitLapFractionNearest(pointerX, pointerY, rect.width, rect.height),
        );
        delete el.dataset.light;
      }, EDGE_LIGHT_RESUMES_ORBIT_AFTER_POINTER_REST_MS);
    },
    onPointerLeave: (event: ReactPointerEvent<HTMLElement>) => {
      window.clearTimeout(restTimer.current);
      delete event.currentTarget.dataset.light;
    },
  };
}

function SidebarPrCard({
  threadId,
  entry,
  prKey,
  idPrefix,
  now,
  animateEnter,
  expanded,
  onToggle,
}: {
  threadId: string;
  entry: ThreadPrEntry;
  prKey: string;
  idPrefix: string;
  now: number;
  animateEnter: boolean;
  expanded: boolean;
  onToggle: (key: string) => void;
}) {
  const { t, tp, locale } = useI18n();
  const bodyId = useId();
  const { ref } = entry;
  const status = entry.status?.ok ? entry.status : null;
  const signal = resolvePrSignal(entry.status);
  const signalText = prSignalText(signal, ref, locale, t);
  const marks = status ? prSecondaryMarks(status, signal) : [];
  const settled = status?.status === 'merged' || status?.status === 'closed';
  const url = sessionPrUrl(ref);
  const number = prNumberLabel(ref);
  const title = prEntryTitle(entry);
  const checksLabel = prChecksLabel(status?.checks, t);
  const staleAt = stalePrObservedAt(entry, now);
  const staleText =
    staleAt === null
      ? ''
      : `${t('pr.stale')} · ${t('pr.checkedAt', { time: formatRelativeMessageTime(staleAt, t, tp, now) })}`;
  const lightProps = usePointerFollowingEdgeLight(!expanded);
  const facts = [
    signalText,
    checksLabel,
    ...marks.filter((mark) => mark.key !== 'failed').map((mark) => prMarkText(mark, t)),
    staleText,
  ]
    .filter(Boolean)
    .join(' · ');

  const seenRef = useRef(false);
  useEffect(() => {
    seenRef.current = true;
  }, []);
  const cardRef = useRef<HTMLLIElement | null>(null);
  const flashRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!animateEnter) return;
    animateOnce(
      cardRef.current,
      [
        { opacity: 0, transform: 'scale(0.96)' },
        { opacity: 1, transform: 'scale(1)' },
      ],
      'enter',
    );
  }, []);
  const changedAt = entry.changedAt;
  useLayoutEffect(() => {
    if (!seenRef.current || changedAt === undefined) return;
    animateOnce(flashRef.current, [{ opacity: 0.9 }, { opacity: 0 }], 'spring');
  }, [changedAt]);

  useEffect(() => {
    if (expanded && cardRef.current) delete cardRef.current.dataset.light;
  }, [expanded]);

  const id = (
    <span className="nara-pr-card-id">
      {idPrefix && <span className="nara-pr-card-repo">{idPrefix}</span>}
      <span className="nara-pr-card-number">{number}</span>
    </span>
  );
  const link = url ? (
    <a
      className="nara-pr-card-link"
      href={url}
      target="_blank"
      rel="noreferrer"
      title={prFullName(ref)}
      aria-label={t('thread.pr.openExternal', { id: prFullName(ref) })}
    >
      {id}
      <ArrowUpRight size={11} strokeWidth={2.2} aria-hidden="true" />
    </a>
  ) : (
    id
  );
  const signalLabel = (
    <PrSignalLabel
      key={`${signal.key}:${signal.count ?? ''}`}
      signal={signal}
      text={signalText}
      animate={seenRef.current}
    />
  );

  return (
    <li
      ref={cardRef}
      className="nara-pr-card"
      data-pr-key={prKey}
      data-state={status?.status ?? 'unknown'}
      data-tone={signal.tone}
      data-expanded={expanded ? 'true' : undefined}
      {...lightProps}
    >
      <div className="nara-pr-card-head">
        <StateGlyph
          key={status?.status ?? 'unknown'}
          status={status}
          pending={isPrWorking(status)}
          animate={seenRef.current}
        />
        <div className="nara-pr-card-main">
          <div className="nara-pr-card-title-row">
            <button
              type="button"
              className="nara-pr-card-toggle"
              aria-expanded={expanded}
              aria-controls={bodyId}
              aria-label={`${prFullName(ref)} · ${title} · ${facts}`}
              title={`${title}\n${facts}`}
              onClick={() => onToggle(prKey)}
            >
              <span className="nara-pr-card-title" dir="auto">
                {prCardTitle(title)}
              </span>
            </button>
            <ChevronRight
              size={12}
              className={`nara-pr-card-chevron${expanded ? ' is-open' : ''}`}
              aria-hidden="true"
            />
          </div>
          {settled ? (
            <div className="nara-pr-card-foot">
              {signalLabel}
              {link}
            </div>
          ) : (
            <>
              {signalLabel}
              <div className="nara-pr-card-foot">
                {link}
                {status && <ChecksMeter status={status} label={checksLabel} />}
                {(marks.length > 0 || staleText) && (
                  <span className="nara-pr-card-marks">
                    {marks.map((mark) => (
                      <PrMarkIcon key={mark.key} mark={mark} />
                    ))}
                    {staleText && (
                      <span className="nara-pr-card-mark" data-mark="stale">
                        <Clock size={12} strokeWidth={2.1} aria-hidden="true" />
                      </span>
                    )}
                  </span>
                )}
              </div>
            </>
          )}
        </div>
      </div>
      <Reveal open={expanded} id={bodyId} className="nara-pr-card-body">
        <PrDetailSections threadId={threadId} entry={entry} now={now} />
      </Reveal>
      <span ref={flashRef} className="nara-pr-card-flash" aria-hidden="true" />
    </li>
  );
}

const TALLY_TEXT: Readonly<Record<PrToneCount['tone'], MessageKey>> = {
  bad: 'thread.sidebar.attentionBad',
  act: 'thread.sidebar.attentionWait',
  busy: 'thread.sidebar.attentionRunning',
  good: 'thread.pr.headline.ready',
};

function PrSectionSummary({
  entries,
  collapsed,
}: {
  entries: readonly ThreadPrEntry[];
  collapsed: boolean;
}) {
  const { t } = useI18n();
  return (
    <span className="nara-rside-pr-summary">
      {collapsed &&
        summarizePrTones(entries).map(({ tone, key, count }) => (
          <span
            key={tone}
            className="nara-pr-tally"
            data-tone={tone}
            title={`${t(TALLY_TEXT[tone])} ${count}`}
          >
            <PrSignalIcon signal={{ key, tone }} size={11} />
            <span className="nara-sr-only">{t(TALLY_TEXT[tone])}</span>
            {count}
          </span>
        ))}
      <span className="nara-rside-section-count">{entries.length}</span>
    </span>
  );
}

function PrLead({ entry, onShow }: { entry: ThreadPrEntry; onShow: (prKey: string) => void }) {
  const { t, locale } = useI18n();
  const signal = resolvePrSignal(entry.status);
  const label = usePrSentence()(entry);
  return (
    <button
      type="button"
      className="nara-pr-lead"
      title={label}
      aria-label={label}
      onClick={() => onShow(prStatusKey(entry.ref))}
    >
      <PrFigure entry={entry} size={14} />
      <span className="nara-pr-lead-number">{prNumberLabel(entry.ref)}</span>
      <span className="nara-pr-signal" data-tone={signal.tone}>
        <PrSignalIcon signal={signal} size={12} />
        <span className="nara-pr-signal-text">{prSignalText(signal, entry.ref, locale, t)}</span>
      </span>
      <ArrowDown className="nara-pr-lead-go" size={12} strokeWidth={2.1} aria-hidden="true" />
    </button>
  );
}

function repoPrefixes(entries: readonly ThreadPrEntry[]): (entry: ThreadPrEntry) => string {
  const owners = new Map<string, Set<string>>();
  for (const { ref } of entries) {
    const name = ref.repo.toLowerCase();
    owners.set(name, (owners.get(name) ?? new Set()).add(ref.owner.toLowerCase()));
  }
  const repoCount = [...owners.values()].reduce((sum, set) => sum + set.size, 0);
  return ({ ref }) => {
    if (repoCount <= 1) return '';
    return (owners.get(ref.repo.toLowerCase())?.size ?? 0) > 1 ? `${ref.owner}/${ref.repo}` : ref.repo;
  };
}

export function ThreadPrSection({
  threadId,
  entries,
  collapsed = false,
  onToggle,
}: {
  threadId: string;
  entries: readonly ThreadPrEntry[];
  collapsed?: boolean;
  onToggle?: () => void;
}) {
  const { t } = useI18n();
  const now = useMinuteClock();
  const [armedFor, setArmedFor] = useState<string | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [settledOpenFor, setSettledOpenFor] = useState<string | null>(null);
  const [focusKey, setFocusKey] = useState<string | null>(null);

  useEffect(() => {
    setArmedFor(threadId);
    setExpandedKeys(new Set());
    setSettledOpenFor(null);
  }, [threadId]);

  const toggleExpanded = useCallback((key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  const [attending, attentionHandlers] = useAttending(!collapsed && entries.length > 0);
  const layoutRef = useRef<{ threadId: string; layout: PrCardLayout } | null>(null);
  const applied = layoutRef.current;
  const isHeld =
    applied !== null &&
    applied.threadId === threadId &&
    applied.layout.order.length > 0 &&
    (attending || (!collapsed && expandedKeys.size > 0));
  const layout = useMemo(
    () => (isHeld && applied ? keepPrCardLayout(applied.layout, entries) : layOutPrCards(entries)),
    [applied, entries, isHeld],
  );
  useLayoutEffect(() => {
    layoutRef.current = { threadId, layout };
  }, [threadId, layout]);
  const settledOpen = settledOpenFor === threadId;
  const { visible, folded } = useMemo(() => {
    const arranged = arrangePrEntries(entries, layout);
    const isFolded = (entry: ThreadPrEntry) => layout.folded.has(prStatusKey(entry.ref));
    return {
      visible: settledOpen ? arranged : arranged.filter((entry) => !isFolded(entry)),
      folded: arranged.filter(isFolded),
    };
  }, [entries, layout, settledOpen]);
  const lead = layout.showsLead ? mostUrgentPrEntry(entries) : null;
  const idPrefixFor = useMemo(() => repoPrefixes(entries), [entries]);

  const hasEntries = entries.length > 0;
  useEffect(() => {
    if (!hasEntries) return;
    const take = () => {
      const key = takePrFocus(threadId);
      if (key) setFocusKey(key);
    };
    take();
    return subscribePrFocus(take);
  }, [threadId, hasEntries]);

  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!focusKey) return;
    if (collapsed) {
      onToggle?.();
      return;
    }
    if (folded.some((entry) => prStatusKey(entry.ref) === focusKey) && !settledOpen) {
      setSettledOpenFor(threadId);
      return;
    }
    setExpandedKeys((prev) => (prev.has(focusKey) ? prev : new Set(prev).add(focusKey)));
    setFocusKey(null);
    const card = [...(listRef.current?.children ?? [])].find(
      (el) => (el as HTMLElement).dataset.prKey === focusKey,
    ) as HTMLElement | undefined;
    card?.scrollIntoView?.({
      block: 'nearest',
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
    animateOnce(
      card?.querySelector<HTMLElement>('.nara-pr-card-flash'),
      [{ opacity: 0.9 }, { opacity: 0 }],
      'spring',
    );
  }, [collapsed, focusKey, folded, onToggle, settledOpen, threadId]);

  const order = visible.map((entry) => prStatusKey(entry.ref)).join(' ');
  const expandedSignature = [...expandedKeys].sort().join(' ');
  const placesRef = useRef<{ threadId: string; order: string; top: Map<string, number> }>({
    threadId,
    order,
    top: new Map(),
  });

  useLayoutEffect(() => {
    const list = listRef.current;
    const before = placesRef.current;
    const top = new Map<string, number>();
    placesRef.current = { threadId, order, top };
    if (!list) return;
    const cards = [...list.children] as HTMLElement[];
    for (const card of cards) {
      if (card.dataset.prKey) top.set(card.dataset.prKey, card.offsetTop);
    }
    if (before.threadId !== threadId || before.order === order) return;
    for (const card of cards) {
      const was = card.dataset.prKey ? before.top.get(card.dataset.prKey) : undefined;
      const is = card.dataset.prKey ? top.get(card.dataset.prKey) : undefined;
      if (was === undefined || is === undefined || was === is) continue;
      animateOnce(
        card,
        [{ transform: `translateY(${was - is}px)` }, { transform: 'translateY(0)' }],
        'stage',
      );
    }
  }, [order, expandedSignature, threadId]);

  if (!hasEntries) return null;

  const list = (
    <div className="nara-pr-cards" {...attentionHandlers}>
      {lead && <PrLead entry={lead} onShow={setFocusKey} />}
      <ul key={threadId} ref={listRef} className="nara-pr-list">
        {visible.map((entry) => {
          const key = prStatusKey(entry.ref);
          return (
            <SidebarPrCard
              key={`${threadId}:${key}`}
              threadId={threadId}
              entry={entry}
              prKey={key}
              idPrefix={idPrefixFor(entry)}
              now={now}
              animateEnter={armedFor === threadId}
              expanded={expandedKeys.has(key)}
              onToggle={toggleExpanded}
            />
          );
        })}
      </ul>
      {folded.length > 0 && (
        <button
          type="button"
          className="nara-pr-fold"
          aria-expanded={settledOpen}
          onClick={() => setSettledOpenFor(settledOpen ? null : threadId)}
        >
          <ChevronRight
            size={12}
            className={`nara-pr-card-chevron${settledOpen ? ' is-open' : ''}`}
            aria-hidden="true"
          />
          <span>
            {settledOpen ? t('pr.showLess') : t('pr.settledMore', { count: folded.length })}
          </span>
        </button>
      )}
    </div>
  );

  if (!onToggle) {
    return (
      <section
        className="nara-rside-section nara-pr-panel"
        aria-label={t('thread.pr.panelLabel')}
      >
        <div className="nara-rside-section-head">
          <span className="nara-rside-section-title">{t('thread.sidebar.sectionPrs')}</span>
          <PrSectionSummary entries={entries} collapsed={false} />
        </div>
        {list}
      </section>
    );
  }

  return (
    <SidebarSection
      title={t('thread.sidebar.sectionPrs')}
      ariaLabel={t('thread.pr.panelLabel')}
      className="nara-pr-panel"
      collapsed={collapsed}
      onToggle={onToggle}
      headerSummary={<PrSectionSummary entries={entries} collapsed={collapsed} />}
    >
      {list}
    </SidebarSection>
  );
}
