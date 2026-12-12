import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { ArrowUpRight, ChevronRight, MessageSquare } from 'lucide-react';
import { prNumberLabel, prStatusKey, sessionPrUrl } from '@cindy/maker-shared';
import { useI18n } from '../i18n';
import {
  prCardTitle,
  resolvePrAttentionTone,
  resolvePrHeadline,
  type ThreadPrEntry,
} from '../prStatus';
import { edgeOrbitLapFractionNearest, startEdgeOrbitAt } from './prEdgeLight';
import { PrDetailSections } from './PrDetailSections';
import { SidebarSection } from './SidebarSection';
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

function Swap({
  className,
  animate,
  children,
}: {
  className: string;
  animate: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLSpanElement>(null);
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

function usePointerFollowingEdgeLight(enabled: boolean): HTMLAttributes<HTMLElement> {
  const restTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(restTimer.current), []);
  useEffect(() => {
    if (!enabled) window.clearTimeout(restTimer.current);
  }, [enabled]);

  if (!enabled) return {};
  return {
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
  animateEnter,
  expanded,
  onToggle,
}: {
  threadId: string;
  entry: ThreadPrEntry;
  prKey: string;
  idPrefix: string;
  animateEnter: boolean;
  expanded: boolean;
  onToggle: (key: string) => void;
}) {
  const { t, locale } = useI18n();
  const bodyId = useId();
  const { ref } = entry;
  const status = entry.status?.ok ? entry.status : null;
  const headline = resolvePrHeadline(entry.status);
  const headlineText = prHeadlineText(headline, locale, t);
  const checks = status?.checks ?? null;
  const live = status?.status === 'open' || status?.status === 'draft';
  const pending = live && (checks?.pending ?? 0) > 0;
  const url = sessionPrUrl(ref);
  const repo = `${ref.owner}/${ref.repo}`;
  const number = prNumberLabel(ref);
  const title = status?.title?.trim() || repo;
  const unresolved = status?.unresolvedCount ?? 0;
  const HeadlineIcon = HEADLINE_ICONS[headline.key];
  const lightProps = usePointerFollowingEdgeLight(!expanded);

  const checksLabel = prChecksLabel(checks, t);
  const facts = [
    headlineText,
    checksLabel,
    unresolved > 0 && headline.key !== 'threadsOpen'
      ? `${t('thread.pr.threads')} ${unresolved}`
      : '',
  ].filter(Boolean);

  const seenRef = useRef(false);
  useEffect(() => {
    seenRef.current = true;
  }, []);
  const cardRef = useRef<HTMLLIElement | null>(null);
  const flashRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!animateEnter) return;
    playOnce(
      cardRef.current,
      [
        { opacity: 0, transform: 'scale(0.96)' },
        { opacity: 1, transform: 'scale(1)' },
      ],
      340,
    );
  }, []);
  const changedAt = entry.changedAt;
  useLayoutEffect(() => {
    if (!seenRef.current || changedAt === undefined) return;
    playOnce(flashRef.current, [{ opacity: 0.9 }, { opacity: 0 }], 900);
  }, [changedAt]);

  useEffect(() => {
    if (expanded && cardRef.current) {
      delete cardRef.current.dataset.light;
    }
  }, [expanded]);

  return (
    <li
      ref={cardRef}
      className="nara-pr-card"
      data-pr-key={prKey}
      data-state={status?.status ?? 'unknown'}
      data-expanded={expanded ? 'true' : undefined}
      {...lightProps}
    >
      <div className="nara-pr-card-head">
        <StateGlyph
          key={status?.status ?? 'unknown'}
          status={status}
          pending={pending}
          animate={seenRef.current}
        />
        <div className="nara-pr-card-main">
          <div className="nara-pr-card-title-row">
            <button
              type="button"
              className="nara-pr-card-toggle"
              aria-expanded={expanded}
              aria-controls={bodyId}
              aria-label={`${repo}${number} · ${title} · ${facts.join(' · ')}`}
              onClick={() => onToggle(prKey)}
            >
              <span className="nara-pr-card-title">{prCardTitle(title)}</span>
            </button>
            <ChevronRight
              size={12}
              className={`nara-pr-card-chevron${expanded ? ' is-open' : ''}`}
              aria-hidden="true"
            />
          </div>
          <div className="nara-pr-card-meta">
            {url ? (
              <a
                className="nara-pr-card-link"
                href={url}
                target="_blank"
                rel="noreferrer"
                title={`${repo}${number}`}
                aria-label={t('thread.pr.openExternal', { id: `${repo}${number}` })}
              >
                <span className="nara-pr-card-id">{`${idPrefix}${number}`}</span>
                <ArrowUpRight size={11} strokeWidth={2.2} aria-hidden="true" />
              </a>
            ) : (
              <span className="nara-pr-card-id">{`${idPrefix}${number}`}</span>
            )}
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
          </div>
        </div>
      </div>
      {expanded && (
        <div id={bodyId} className="nara-pr-card-body">
          <PrDetailSections threadId={threadId} entry={entry} />
        </div>
      )}
      <span ref={flashRef} className="nara-pr-card-flash" aria-hidden="true" />
    </li>
  );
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
  const [armedFor, setArmedFor] = useState<string | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    setArmedFor(threadId);
    setExpandedKeys(new Set());
  }, [threadId]);

  const toggleExpanded = useCallback((key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  const listRef = useRef<HTMLUListElement>(null);
  const order = entries.map((entry) => prStatusKey(entry.ref)).join(' ');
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
    if (before.threadId !== threadId || before.order === order || reducedMotion()) return;
    for (const card of cards) {
      const was = card.dataset.prKey ? before.top.get(card.dataset.prKey) : undefined;
      const now = card.dataset.prKey ? top.get(card.dataset.prKey) : undefined;
      if (was === undefined || now === undefined || was === now || typeof card.animate !== 'function') {
        continue;
      }
      card.animate([{ transform: `translateY(${was - now}px)` }, { transform: 'translateY(0)' }], {
        duration: 520,
        easing: EASE_OUT,
      });
    }
  }, [order, expandedSignature, threadId]);

  if (entries.length === 0) return null;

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

  const attentionTone = collapsed ? resolvePrAttentionTone(entries) : null;
  const headerSummary = (
    <span className="nara-rside-pr-summary">
      {attentionTone && (
        <span className={`nara-rside-section-dot is-${attentionTone}`} aria-hidden="true" />
      )}
      <span className="nara-rside-section-count">{entries.length}</span>
    </span>
  );

  if (!onToggle) {
    return (
      <section
        className="nara-rside-section nara-pr-panel"
        aria-label={t('thread.pr.panelLabel')}
      >
        <div className="nara-rside-section-head">
          <span className="nara-rside-section-title">{t('thread.sidebar.sectionPrs')}</span>
          <span className="nara-rside-section-count">{entries.length}</span>
        </div>
        <ul key={threadId} ref={listRef} className="nara-pr-list">
          {entries.map((entry) => {
            const key = prStatusKey(entry.ref);
            return (
              <SidebarPrCard
                key={`${threadId}:${key}`}
                threadId={threadId}
                entry={entry}
                prKey={key}
                idPrefix={idPrefixFor(entry)}
                animateEnter={armedFor === threadId}
                expanded={expandedKeys.has(key)}
                onToggle={toggleExpanded}
              />
            );
          })}
        </ul>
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
      headerSummary={headerSummary}
    >
      <ul key={threadId} ref={listRef} className="nara-pr-list">
        {entries.map((entry) => {
          const key = prStatusKey(entry.ref);
          return (
            <SidebarPrCard
              key={`${threadId}:${key}`}
              threadId={threadId}
              entry={entry}
              prKey={key}
              idPrefix={idPrefixFor(entry)}
              animateEnter={armedFor === threadId}
              expanded={expandedKeys.has(key)}
              onToggle={toggleExpanded}
            />
          );
        })}
      </ul>
    </SidebarSection>
  );
}
