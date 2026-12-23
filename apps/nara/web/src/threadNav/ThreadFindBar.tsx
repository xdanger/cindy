import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ChevronDown, ChevronUp, History, Search, X } from 'lucide-react';
import { prefersReducedMotion } from '../frameClock';
import { useI18n } from '../i18n';
import { isImeComposing } from '../ime';
import { MAX_FIND_MATCHES, findRanges, nearestMatch } from './findText';

const RESCAN_MS = 140;
const ALL = 'nara-find';
const CURRENT = 'nara-find-current';

type HighlightRegistryLike = {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
};

function highlightRegistry(): HighlightRegistryLike | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistryLike } }).CSS;
  return css?.highlights && 'Highlight' in globalThis ? css.highlights : null;
}

function paint(ranges: readonly Range[], current: number): void {
  const registry = highlightRegistry();
  if (!registry) return;
  const HighlightCtor = (globalThis as unknown as { Highlight: new (...items: Range[]) => unknown })
    .Highlight;
  if (ranges.length === 0) {
    registry.delete(ALL);
    registry.delete(CURRENT);
    return;
  }
  registry.set(ALL, new HighlightCtor(...ranges.filter((_, index) => index !== current)));
  registry.set(CURRENT, new HighlightCtor(...(ranges[current] ? [ranges[current]!] : [])));
}

function select(range: Range): void {
  if (highlightRegistry()) return;
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

export function ThreadFindBar({
  scrollRef,
  nearBottomRef,
  hasMoreOlder,
  loadingOlder,
  focusSeq,
  onLoadOlder,
  onClose,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  nearBottomRef: RefObject<boolean>;
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  focusSeq: number;
  onLoadOlder: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [result, setResult] = useState({ total: 0, current: -1 });
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rangesRef = useRef<Range[]>([]);
  const currentRef = useRef(-1);
  const queryRef = useRef('');

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [focusSeq]);

  const reveal = useCallback(
    (range: Range) => {
      const container = scrollRef.current;
      if (!container) return;
      nearBottomRef.current = false;
      range.startContainer.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const rect = range.getBoundingClientRect();
      const frame = container.getBoundingClientRect();
      const offset = rect.top + rect.height / 2 - (frame.top + frame.height / 2);
      if (rect.top > frame.top + 72 && rect.bottom < frame.bottom - 48) return;
      container.scrollBy({ top: offset, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    },
    [nearBottomRef, scrollRef],
  );

  const scan = useCallback(
    (jump: boolean) => {
      const container = scrollRef.current;
      if (!container) return;
      const previous = rangesRef.current[currentRef.current];
      const ranges = findRanges(container, queryRef.current);
      let current = -1;
      if (ranges.length > 0) {
        const kept =
          !jump && previous
            ? ranges.findIndex(
                (range) =>
                  range.startContainer === previous.startContainer &&
                  range.startOffset === previous.startOffset,
              )
            : -1;
        const frame = container.getBoundingClientRect();
        current = kept >= 0 ? kept : nearestMatch(ranges, frame.top + frame.height / 2);
      }
      rangesRef.current = ranges;
      currentRef.current = current;
      paint(ranges, current);
      setResult((known) =>
        known.total === ranges.length && known.current === current
          ? known
          : { total: ranges.length, current },
      );
      if (jump && ranges[current]) reveal(ranges[current]!);
    },
    [reveal, scrollRef],
  );

  useEffect(() => {
    queryRef.current = query;
    const timer = window.setTimeout(() => scan(true), query ? RESCAN_MS : 0);
    return () => window.clearTimeout(timer);
  }, [query, scan]);

  useEffect(() => {
    const container = scrollRef.current;
    if (!container || typeof MutationObserver === 'undefined') return;
    let timer: number | null = null;
    const observer = new MutationObserver(() => {
      if (!queryRef.current.trim() || timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        scan(false);
      }, RESCAN_MS);
    });
    observer.observe(container, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [scan, scrollRef]);

  useEffect(() => () => paint([], -1), []);

  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    const makeRoom = (on: boolean) => {
      const { scrollHeight, scrollTop } = container;
      container.classList.toggle('is-finding', on);
      container.scrollTop = scrollTop + container.scrollHeight - scrollHeight;
    };
    makeRoom(true);
    return () => makeRoom(false);
  }, [scrollRef]);

  const step = (delta: 1 | -1) => {
    const ranges = rangesRef.current;
    if (ranges.length === 0) return;
    const next = (currentRef.current + delta + ranges.length) % ranges.length;
    currentRef.current = next;
    paint(ranges, next);
    setResult({ total: ranges.length, current: next });
    reveal(ranges[next]!);
    select(ranges[next]!);
  };

  const searching = query.trim().length > 0;
  const total = result.total >= MAX_FIND_MATCHES ? `${MAX_FIND_MATCHES}+` : String(result.total);

  return (
    <div
      className="nara-find-bar nara-m-rise"
      role="search"
      aria-label={t('threadFind.open')}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || isImeComposing(event.nativeEvent)) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="nara-find-row">
        <Search size={14} className="nara-find-icon" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          className="nara-find-input"
          value={query}
          placeholder={t('threadFind.placeholder')}
          aria-label={t('threadFind.placeholder')}
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="search"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || isImeComposing(event.nativeEvent)) return;
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          }}
        />
        <span className="nara-find-count" role="status">
          {searching
            ? result.total > 0
              ? `${result.current + 1}/${total}`
              : t('threadFind.none')
            : ''}
        </span>
        <button
          type="button"
          className="nara-find-btn"
          disabled={result.total === 0}
          onClick={() => step(-1)}
          title={t('threadFind.previous')}
          aria-label={t('threadFind.previous')}
        >
          <ChevronUp size={15} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="nara-find-btn"
          disabled={result.total === 0}
          onClick={() => step(1)}
          title={t('threadFind.next')}
          aria-label={t('threadFind.next')}
        >
          <ChevronDown size={15} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="nara-find-btn"
          onClick={onClose}
          title={t('threadFind.close')}
          aria-label={t('threadFind.close')}
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      {hasMoreOlder && searching && (
        <button
          type="button"
          className="nara-find-older"
          disabled={loadingOlder}
          onClick={onLoadOlder}
        >
          <History size={12} aria-hidden="true" />
          <span>{t(loadingOlder ? 'threadFind.loadingOlder' : 'threadFind.loadOlder')}</span>
        </button>
      )}
    </div>
  );
}
