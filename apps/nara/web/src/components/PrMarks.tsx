import { createContext, memo, useContext, useMemo, type ReactNode } from 'react';
import {
  parseSessionPrUrl,
  prNumberLabel,
  prStatusKey,
} from '@cindy/maker-shared';
import { useI18n } from '../i18n';
import {
  mostUrgentPrEntry,
  prSignalUrgency,
  resolvePrSignal,
  type PrSignal,
} from '../prSignal';
import { prCardTitle, type ThreadPrEntry } from '../prStatus';
import { useKnownThreadPrs, usePrimedThreadPrs } from '../usePrMarks';
import {
  PrSignalIcon,
  PrStateFigure,
  isPrWorking,
  prEntryTitle,
  prFullName,
  prSignalText,
} from './PrStatusParts';

const HOVER_LINES = 3;

function speaksUp(signal: PrSignal): boolean {
  return signal.tone === 'bad' || signal.tone === 'act' || signal.tone === 'busy' || signal.tone === 'good';
}

function PrFigure({ entry, size }: { entry: ThreadPrEntry; size: number }) {
  const status = entry.status?.ok ? entry.status : null;
  return (
    <span className="nara-pr-figure" data-state={status?.status ?? 'unknown'} aria-hidden="true">
      <PrStateFigure status={status} size={size} working={isPrWorking(status)} />
    </span>
  );
}

function usePrSentence(): (entry: ThreadPrEntry) => string {
  const { t, locale } = useI18n();
  return (entry) =>
    `${prFullName(entry.ref)} · ${prSignalText(resolvePrSignal(entry.status), entry.ref, locale, t)} · ${prEntryTitle(entry)}`;
}

export const ThreadPrMark = memo(function ThreadPrMark({
  threadId,
  words = false,
}: {
  threadId: string;
  words?: boolean;
}) {
  const { t, tp, locale } = useI18n();
  const entries = useKnownThreadPrs(threadId);
  const sentence = usePrSentence();
  const entry = mostUrgentPrEntry(entries);
  if (!entry) return null;
  const signal = resolvePrSignal(entry.status);
  const others = entries.length - 1;
  const label = `${sentence(entry)}${others > 0 ? ` · ${tp(others, 'pr.othersOne', 'pr.othersMany')}` : ''}`;
  return (
    <span className="nara-pr-mark" data-tone={signal.tone} title={label}>
      <PrFigure entry={entry} size={14} />
      {speaksUp(signal) && <PrSignalIcon signal={signal} size={11} />}
      {words ? (
        <span className="nara-pr-mark-words">{prSignalText(signal, entry.ref, locale, t)}</span>
      ) : (
        <span className="nara-sr-only">{label}</span>
      )}
    </span>
  );
});

export function PrHeaderChip({
  entries,
  compact = false,
  onOpen,
}: {
  entries: readonly ThreadPrEntry[];
  compact?: boolean;
  onOpen?: (prKey: string) => void;
}) {
  const { t, tp, locale } = useI18n();
  const sentence = usePrSentence();
  const entry = mostUrgentPrEntry(entries);
  if (!entry) return null;
  const signal = resolvePrSignal(entry.status);
  const others = entries.length - 1;
  const label = `${sentence(entry)}${others > 0 ? ` · ${tp(others, 'pr.othersOne', 'pr.othersMany')}` : ''}`;
  const body = (
    <>
      <PrFigure entry={entry} size={compact ? 13 : 15} />
      <span className="nara-pr-chip-number">{prNumberLabel(entry.ref)}</span>
      <span className="nara-pr-chip-signal" data-tone={signal.tone}>
        <PrSignalIcon signal={signal} size={compact ? 11 : 12} />
        {signal.count !== undefined && <span>{signal.count}</span>}
        {!compact && (
          <span className="nara-pr-chip-words">{prSignalText(signal, entry.ref, locale, t)}</span>
        )}
      </span>
      {others > 0 && <span className="nara-pr-chip-others">{`+${others}`}</span>}
    </>
  );
  return onOpen ? (
    <button
      type="button"
      className={`nara-pr-chip${compact ? ' is-compact' : ''}`}
      title={label}
      aria-label={label}
      onClick={() => onOpen(prStatusKey(entry.ref))}
    >
      {body}
    </button>
  ) : (
    <span className={`nara-pr-chip${compact ? ' is-compact' : ''}`} title={label}>
      {body}
    </span>
  );
}

export function PrHoverLines({ threadId, online }: { threadId: string; online: boolean }) {
  const { t, tp, locale } = useI18n();
  const entries = useKnownThreadPrs(threadId);
  usePrimedThreadPrs(online ? [threadId] : []);
  const ranked = useMemo(
    () =>
      [...entries].sort(
        (a, b) =>
          prSignalUrgency(resolvePrSignal(a.status)) - prSignalUrgency(resolvePrSignal(b.status)),
      ),
    [entries],
  );
  if (ranked.length === 0) return null;
  const others = ranked.length - HOVER_LINES;
  return (
    <ul className="nara-pr-hover" aria-label={t('thread.pr.panelLabel')}>
      {ranked.slice(0, HOVER_LINES).map((entry) => {
        const signal = resolvePrSignal(entry.status);
        return (
          <li key={prStatusKey(entry.ref)}>
            <PrFigure entry={entry} size={14} />
            <span className="nara-pr-hover-title" dir="auto">
              {prCardTitle(prEntryTitle(entry))}
            </span>
            <span className="nara-pr-hover-number">{prNumberLabel(entry.ref)}</span>
            <span className="nara-pr-signal" data-tone={signal.tone}>
              <PrSignalIcon signal={signal} size={11} />
              <span className="nara-pr-signal-text">
                {prSignalText(signal, entry.ref, locale, t)}
              </span>
            </span>
          </li>
        );
      })}
      {others > 0 && (
        <li className="nara-pr-hover-others">{tp(others, 'pr.othersOne', 'pr.othersMany')}</li>
      )}
    </ul>
  );
}

const KnownPrsContext = createContext<ReadonlyMap<string, ThreadPrEntry> | null>(null);

export function KnownPrsProvider({
  entries,
  children,
}: {
  entries: readonly ThreadPrEntry[];
  children: ReactNode;
}) {
  const known = useMemo(
    () => new Map(entries.map((entry) => [prStatusKey(entry.ref), entry])),
    [entries],
  );
  return <KnownPrsContext.Provider value={known}>{children}</KnownPrsContext.Provider>;
}

export interface LinkedPr {
  entry: ThreadPrEntry;
  isWholePage: boolean;
}

export function useLinkedPr(href: string | undefined): LinkedPr | null {
  const known = useContext(KnownPrsContext);
  return useMemo(() => {
    if (!known || known.size === 0 || !href) return null;
    const ref = parseSessionPrUrl(href.replace(/[?#].*$/, ''));
    const entry = ref ? known.get(prStatusKey(ref)) : undefined;
    return ref && entry
      ? { entry, isWholePage: href.replace(/\/$/, '').toLowerCase() === ref.url }
      : null;
  }, [known, href]);
}

export function LinkedPrBody({
  linked,
  bare,
  children,
}: {
  linked: LinkedPr;
  bare: boolean;
  children: ReactNode;
}) {
  const { t, locale } = useI18n();
  const signal = resolvePrSignal(linked.entry.status);
  return (
    <>
      <PrFigure entry={linked.entry} size={14} />
      <span className="nara-pr-inline-label">
        {bare
          ? `${linked.entry.ref.repo}${prNumberLabel(linked.entry.ref)}${linked.isWholePage ? '' : ' …'}`
          : children}
      </span>
      {speaksUp(signal) && (
        <span className="nara-pr-inline-signal" data-tone={signal.tone}>
          <PrSignalIcon signal={signal} size={11} />
          <span className="nara-sr-only">{prSignalText(signal, linked.entry.ref, locale, t)}</span>
        </span>
      )}
    </>
  );
}

export function usePrLinkTitle(linked: LinkedPr | null): string | undefined {
  const sentence = usePrSentence();
  return linked ? sentence(linked.entry) : undefined;
}
