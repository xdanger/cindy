import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { ArrowRight, X } from 'lucide-react';
import { filterRecentAnnouncements, localizeAnnouncement, type NaraAnnouncement } from '../announcements';
import { useI18n } from '../i18n';
import { isImeComposing } from './ComposerPickers';

const SWIPE_THRESHOLD_PX = 40;
const MAX_LAYERS = 2;

type Direction = 'next' | 'prev';

export function NewsIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      className="nara-news-icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <g className="nara-news-icon-horn">
        <path d="M3.75 10.25 16.5 5.5v13L3.75 13.75z" />
        <path d="M7.5 14.9v2.35a2 2 0 0 0 4 0v-.85" />
      </g>
      <path className="nara-news-icon-wave" d="M19.5 9a4.5 4.5 0 0 1 0 6" />
      <path className="nara-news-icon-wave is-outer" d="M21.25 7.5a7.5 7.5 0 0 1 0 9" />
    </svg>
  );
}

function CoverImage({ src, className }: { src: string; className?: string }) {
  const [broken, setBroken] = useState(false);
  if (broken) return null;
  const img = <img src={src} alt="" draggable={false} onError={() => setBroken(true)} />;
  return className ? <div className={className}>{img}</div> : img;
}

export interface NewsButtonProps {
  announcements: readonly NaraAnnouncement[];
  seenSlugs: ReadonlySet<string>;
  placement: 'rail' | 'drawer';
  onSeen: (slug: string) => void;
  onOpen: (card: NaraAnnouncement) => void;
}

export function NewsButton({ announcements, seenSlugs, placement, onSeen, onOpen }: NewsButtonProps) {
  const { locale, t } = useI18n();
  const today = new Date().toDateString();
  const cards = useMemo(() => filterRecentAnnouncements(announcements, { now: Date.parse(today) }), [announcements, today]);
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [activeSlug, setActiveSlug] = useState<string | null>(null);
  const [direction, setDirection] = useState<Direction | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const readRef = useRef<HTMLButtonElement | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);
  const swipeStartRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const suppressClickRef = useRef(false);

  const unseenCount = cards.reduce((n, card) => (seenSlugs.has(card.slug) ? n : n + 1), 0);
  const foundIndex = cards.findIndex((card) => card.slug === activeSlug);
  const activeIndex = foundIndex >= 0 ? foundIndex : 0;
  const activeCard = cards[activeIndex] ?? null;
  const visible = open && activeCard !== null;

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    setDirection(null);
    if (restoreFocus) buttonRef.current?.focus({ preventScroll: true });
  }, []);

  const toggle = () => {
    if (open) {
      close(false);
      return;
    }
    const firstUnseen = cards.find((card) => !seenSlugs.has(card.slug)) ?? cards[0];
    if (!firstUnseen) return;
    setActiveSlug(firstUnseen.slug);
    setDirection(null);
    setOpen(true);
  };

  const showIndex = (index: number, dir: Direction) => {
    const next = cards[(index + cards.length) % cards.length];
    if (!next || next.slug === activeCard?.slug) return;
    setDirection(dir);
    setActiveSlug(next.slug);
  };

  useEffect(() => {
    if (cards.length === 0) setOpen(false);
  }, [cards.length]);

  useLayoutEffect(() => {
    if (cardRef.current) cardRef.current.scrollTop = 0;
  }, [activeCard?.slug]);

  useEffect(() => {
    if (visible && activeCard && !seenSlugs.has(activeCard.slug)) onSeen(activeCard.slug);
  }, [visible, activeCard, seenSlugs, onSeen]);

  useEffect(() => {
    if (!visible) return;
    readRef.current?.focus({ preventScroll: true });
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && wrapRef.current?.contains(e.target)) return;
      close(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || isImeComposing(e)) return;
      const active = document.activeElement;
      if (active && active !== document.body && !wrapRef.current?.contains(active)) return;
      e.preventDefault();
      e.stopPropagation();
      close(true);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [visible, close]);

  if (cards.length === 0) return null;

  const handlePanelKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (cards.length < 2 || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      showIndex(activeIndex + 1, 'next');
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      showIndex(activeIndex - 1, 'prev');
    }
  };

  const handleSwipeStart = (e: ReactPointerEvent<HTMLElement>) => {
    suppressClickRef.current = false;
    if (e.pointerType === 'mouse' || cards.length < 2) return;
    swipeStartRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
  };

  const handleSwipeEnd = (e: ReactPointerEvent<HTMLElement>) => {
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start || start.id !== e.pointerId) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (Math.abs(dx) < SWIPE_THRESHOLD_PX || Math.abs(dx) < Math.abs(dy) * 1.2) return;
    suppressClickRef.current = true;
    showIndex(activeIndex + (dx < 0 ? 1 : -1), dx < 0 ? 'next' : 'prev');
  };

  const label = unseenCount > 0 ? t('announcements.unseenLabel', { count: unseenCount }) : t('announcements.eyebrow');
  const layers = Array.from({ length: Math.min(cards.length - 1, MAX_LAYERS) }, (_, i) => cards[(activeIndex + i + 1) % cards.length]!);
  const localized = activeCard ? localizeAnnouncement(activeCard, locale) : null;

  return (
    <div
      ref={wrapRef}
      className={`nara-news is-${placement}`}
      onBlur={(e) => {
        if (visible && e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) close(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className={`nara-news-btn ${placement === 'rail' ? 'nara-rail-btn' : 'nara-icon-btn'} ${visible ? 'active' : ''}`}
        aria-label={label}
        title={visible ? undefined : label}
        aria-haspopup="dialog"
        aria-expanded={visible}
        aria-controls={visible ? panelId : undefined}
        data-testid="nara-news-button"
        onClick={toggle}
      >
        <NewsIcon />
        {unseenCount > 0 && <span className="nara-news-unseen-dot" aria-hidden="true" />}
      </button>

      {visible && activeCard && localized && (
        <div
          id={panelId}
          className="nara-news-panel"
          role="dialog"
          aria-label={t('announcements.eyebrow')}
          data-testid="nara-news-panel"
          style={{ '--news-layers': layers.length } as CSSProperties}
          onKeyDown={handlePanelKeyDown}
        >
          {layers.map((card, i) => (
            <span
              key={card.slug}
              className="nara-news-layer"
              style={{ '--news-layer': i + 1, zIndex: MAX_LAYERS - i } as CSSProperties}
              aria-hidden="true"
            >
              {card.imageUrl && <CoverImage src={card.imageUrl} />}
            </span>
          ))}

          <article
            ref={cardRef}
            className="nara-news-card"
            data-owns-horizontal-swipe={cards.length > 1 ? 'true' : undefined}
            onPointerDown={handleSwipeStart}
            onPointerUp={handleSwipeEnd}
            onPointerCancel={() => {
              swipeStartRef.current = null;
            }}
            onClickCapture={(e) => {
              if (!suppressClickRef.current) return;
              suppressClickRef.current = false;
              e.preventDefault();
              e.stopPropagation();
            }}
          >
            <div aria-live="polite">
              <div key={activeCard.slug} className="nara-news-card-content" data-direction={direction ?? undefined}>
                {activeCard.imageUrl && <CoverImage src={activeCard.imageUrl} className="nara-news-card-cover" />}
                <h3 className="nara-news-card-title">{localized.title}</h3>
                {localized.summary && <p className="nara-news-card-summary">{localized.summary}</p>}
              </div>
            </div>
            <button
              type="button"
              className="nara-news-close"
              aria-label={t('announcements.close')}
              title={t('announcements.close')}
              data-testid="nara-news-close"
              onClick={() => close(true)}
            >
              <X size={14} strokeWidth={2.25} />
            </button>
            <div className="nara-news-card-foot">
              <button
                ref={readRef}
                type="button"
                className="nara-news-read"
                data-testid="nara-news-read"
                onClick={() => {
                  close(true);
                  onOpen(activeCard);
                }}
              >
                <span>{t('announcements.readMore')}</span>
                <ArrowRight size={14} aria-hidden="true" />
              </button>
              {cards.length > 1 && (
                <div className="nara-news-dots">
                  {cards.map((card, i) => {
                    const dotLabel = t('announcements.showCard', { title: localizeAnnouncement(card, locale).title });
                    return (
                      <button
                        key={card.slug}
                        type="button"
                        className="nara-news-dot"
                        aria-label={dotLabel}
                        title={dotLabel}
                        aria-current={i === activeIndex ? 'true' : undefined}
                        onClick={() => showIndex(i, i > activeIndex ? 'next' : 'prev')}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          </article>
        </div>
      )}
    </div>
  );
}
