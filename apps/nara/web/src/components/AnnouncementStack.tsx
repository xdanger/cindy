import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { ChevronsDownUp, ChevronsUpDown, X } from 'lucide-react';
import {
  getAnnouncementAgeDays,
  localizeAnnouncement,
  type NaraAnnouncement,
} from '../announcements';
import { useI18n } from '../i18n';

const PEEK_OFFSET_PX = 5;
const PEEK_SCALE_STEP = 0.045;
const PEEK_FAN_STEP_PX = 21;
const PEEK_PILL_GAP_PX = 10;
const DRAG_ACTIVATION_PX = 8;
const FLICK_THRESHOLD_RATIO = 0.35;
const LEAVE_FALLBACK_MS = 260;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function formatAgeLabel(
  publishedAt: string,
  t: ReturnType<typeof useI18n>['t'],
  tp: ReturnType<typeof useI18n>['tp'],
): string {
  const days = getAnnouncementAgeDays(publishedAt);
  if (days <= 0) return t('announcements.ageToday');
  return tp(days, 'announcements.ageOneDay', 'announcements.ageDaysAgo');
}

interface AnnouncementCardFaceProps {
  card: NaraAnnouncement;
  decorative?: boolean;
  leaving?: boolean;
  entrance?: boolean;
  showInlineActions?: boolean;
  onOpen?: (card: NaraAnnouncement) => void;
  onDismiss?: () => void;
  onCollapse?: () => void;
}

function AnnouncementCardFace({
  card,
  decorative = false,
  leaving = false,
  entrance = false,
  showInlineActions = false,
  onOpen,
  onDismiss,
  onCollapse,
}: AnnouncementCardFaceProps) {
  const { locale, t, tp } = useI18n();
  const [imageBroken, setImageBroken] = useState(false);
  const localized = localizeAnnouncement(card, locale);
  const ageText = formatAgeLabel(card.publishedAt, t, tp);

  useEffect(() => {
    setImageBroken(false);
  }, [card.slug]);

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (decorative) return;
    const rect = e.currentTarget.getBoundingClientRect();
    e.currentTarget.style.setProperty('--news-card-x', `${e.clientX - rect.left}px`);
    e.currentTarget.style.setProperty('--news-card-y', `${e.clientY - rect.top}px`);
  };

  return (
    <div
      role={decorative ? undefined : 'group'}
      className={`nara-news-card ${leaving ? 'is-leaving' : ''} ${entrance ? 'is-entering' : ''}`}
      data-testid={decorative ? undefined : 'nara-announcement-card'}
      onPointerMove={decorative ? undefined : handlePointerMove}
    >
      <span className="nara-news-card-sheen" aria-hidden="true" />
      <span className="nara-news-card-edge" aria-hidden="true" />

      <div className={`nara-news-card-head ${card.imageUrl && !imageBroken ? 'has-image' : ''}`}>
        <span className="nara-news-card-eyebrow">
          {t('announcements.eyebrow')} · {ageText}
        </span>

        {!decorative && (
          <span
            className={`nara-news-card-actions ${showInlineActions ? '' : 'hide-on-fine-multi'}`}
          >
            {onCollapse && (
              <button
                type="button"
                className="nara-news-card-action-btn"
                aria-label={t('announcements.collapse')}
                title={t('announcements.collapse')}
                data-testid="nara-announcement-collapse"
                onClick={(e) => {
                  e.stopPropagation();
                  onCollapse();
                }}
              >
                <ChevronsDownUp size={12} />
              </button>
            )}
            {onDismiss && (
              <button
                type="button"
                className="nara-news-card-action-btn"
                aria-label={t('announcements.dismiss')}
                title={t('announcements.dismiss')}
                data-testid="nara-announcement-dismiss"
                onClick={(e) => {
                  e.stopPropagation();
                  onDismiss();
                }}
              >
                <X size={12} />
              </button>
            )}
          </span>
        )}
      </div>

      {decorative ? (
        <div className="nara-news-card-hit">
          {card.imageUrl && !imageBroken && (
            <span className="nara-news-card-cover">
              <img src={card.imageUrl} alt="" draggable={false} onError={() => setImageBroken(true)} />
            </span>
          )}
          <span className="nara-news-card-title">{localized.title}</span>
          {localized.summary && <span className="nara-news-card-summary">{localized.summary}</span>}
        </div>
      ) : (
        <button
          type="button"
          className="nara-news-card-hit"
          onClick={() => onOpen?.(card)}
        >
          {card.imageUrl && !imageBroken && (
            <span className="nara-news-card-cover">
              <img src={card.imageUrl} alt="" draggable={false} onError={() => setImageBroken(true)} />
            </span>
          )}
          <span className="nara-news-card-title">{localized.title}</span>
          {localized.summary && <span className="nara-news-card-summary">{localized.summary}</span>}
        </button>
      )}
    </div>
  );
}

export interface AnnouncementStackProps {
  cards: readonly NaraAnnouncement[];
  collapsed: boolean;
  onCollapse: (topSlug: string) => void;
  onExpand: () => void;
  onOpen: (card: NaraAnnouncement) => void;
  onDismiss: (slug: string) => void;
}

export function AnnouncementStack({
  cards,
  collapsed,
  onCollapse,
  onExpand,
  onOpen,
  onDismiss,
}: AnnouncementStackProps) {
  const { locale, t, tp } = useI18n();

  // Keep a local rotated order so horizontal flicks cycle cards to the back without dismissing.
  const [rotatedSlugs, setRotatedSlugs] = useState<string[]>([]);
  const [leavingSlug, setLeavingSlug] = useState<string | null>(null);
  const [enteredSlug, setEnteredSlug] = useState<string | null>(() => cards[0]?.slug ?? null);
  const [dragging, setDragging] = useState(false);
  const [dragOffsetX, setDragOffsetX] = useState(0);
  const [flightCard, setFlightCard] = useState<NaraAnnouncement | null>(null);
  const [flightBehind, setFlightBehind] = useState(false);

  // Floating pill hover & debounced height rebalance
  const [pillBottomPx, setPillBottomPx] = useState<number | null>(null);
  const [pillOpen, setPillOpen] = useState(false);
  const [pillRisePx, setPillRisePx] = useState(0);
  const [shieldTopPx, setShieldTopPx] = useState<number | null>(null);

  const cardsWrapRef = useRef<HTMLDivElement | null>(null);
  const topSlotRef = useRef<HTMLDivElement | null>(null);
  const flightRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const prevHeightRef = useRef<number | null>(null);
  const heightAnimRef = useRef<Animation | null>(null);
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pillCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pillRebalanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const dismissingPeeksRef = useRef(new Set<string>());

  // Drag gesture refs
  const activePointerIdRef = useRef<number | null>(null);
  const dragStartRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragOffsetRef = useRef(0);
  const draggingRef = useRef(false);
  const suppressNextClickRef = useRef(false);
  const pendingFlightParamsRef = useRef<{ dx: number; width: number; card: NaraAnnouncement } | null>(null);

  const deck = useMemo(() => {
    if (cards.length === 0) return [];
    const bySlug = new Map(cards.map((c) => [c.slug, c]));
    const ordered: NaraAnnouncement[] = [];
    for (const slug of rotatedSlugs) {
      const match = bySlug.get(slug);
      if (match) {
        ordered.push(match);
        bySlug.delete(slug);
      }
    }
    // Prepend any newly arrived unread announcements in canonical order so new releases take the front.
    const newlyArrived = [...bySlug.values()];
    return [...newlyArrived, ...ordered];
  }, [cards, rotatedSlugs]);

  const topCard = deck[0] ?? null;
  const underCard = deck[1] ?? null;
  const peeks = useMemo(() => deck.slice(1), [deck]);
  const isFlickable = deck.length > 1;
  const hasPill = peeks.length > 0 || pillBottomPx !== null;

  useEffect(() => {
    return () => {
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
      if (pillCloseTimerRef.current) clearTimeout(pillCloseTimerRef.current);
      if (pillRebalanceTimerRef.current) clearTimeout(pillRebalanceTimerRef.current);
      heightAnimRef.current?.cancel();
    };
  }, []);

  // Animate container height smoothly whenever the top card changes height (dismiss / rotate).
  useLayoutEffect(() => {
    const el = cardsWrapRef.current;
    if (!el) return;
    const prev = prevHeightRef.current;
    const next = el.offsetHeight;
    prevHeightRef.current = next;
    if (prev && next && prev !== next && !prefersReducedMotion()) {
      heightAnimRef.current?.cancel();
      heightAnimRef.current = el.animate(
        [{ height: `${prev}px` }, { height: `${next}px` }],
        { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      );
    }
  }, [topCard?.slug, collapsed]);

  const computePillBottom = useCallback((): number | null => {
    const wrap = cardsWrapRef.current;
    if (!wrap) return null;
    const baseHeight = wrap.offsetHeight;
    const sidebar = wrap.closest('.nara-sidebar');
    const topBound = Math.max(0, sidebar?.getBoundingClientRect().top ?? 0);
    const pillHeight = pillRef.current?.offsetHeight ?? 26;
    const maxAllowed = wrap.getBoundingClientRect().bottom - topBound - pillHeight - PEEK_PILL_GAP_PX;
    return Math.min(baseHeight + peeks.length * PEEK_FAN_STEP_PX + PEEK_PILL_GAP_PX, Math.max(baseHeight, maxAllowed));
  }, [peeks.length]);

  const syncPillOffsets = useCallback((bottom: number | null) => {
    const wrap = cardsWrapRef.current;
    if (bottom === null || !wrap) {
      setPillRisePx(0);
      setShieldTopPx(null);
      return;
    }
    const baseHeight = wrap.offsetHeight;
    setPillRisePx(Math.max(bottom - baseHeight, 0));
    setShieldTopPx(-(bottom + 34 - baseHeight));
  }, []);

  const resetPill = useCallback(() => {
    if (pillCloseTimerRef.current) clearTimeout(pillCloseTimerRef.current);
    if (pillRebalanceTimerRef.current) clearTimeout(pillRebalanceTimerRef.current);
    hoveredRef.current = false;
    focusedRef.current = false;
    setPillOpen(false);
    setPillBottomPx(null);
    setPillRisePx(0);
    setShieldTopPx(null);
  }, []);

  const openPill = useCallback(() => {
    if (pillCloseTimerRef.current) clearTimeout(pillCloseTimerRef.current);
    if (pillBottomPx !== null) {
      setPillOpen(true);
      return;
    }
    if (peeks.length === 0) return;
    const target = computePillBottom();
    if (target !== null) {
      setPillBottomPx(target);
      syncPillOffsets(target);
      setPillOpen(true);
    }
  }, [computePillBottom, peeks.length, pillBottomPx, syncPillOffsets]);

  const closePill = useCallback(() => {
    if (pillRebalanceTimerRef.current) clearTimeout(pillRebalanceTimerRef.current);
    if (pillBottomPx === null) return;
    setPillOpen(false);
    if (pillCloseTimerRef.current) clearTimeout(pillCloseTimerRef.current);
    pillCloseTimerRef.current = setTimeout(() => {
      setPillBottomPx(null);
      syncPillOffsets(null);
    }, 320);
  }, [pillBottomPx, syncPillOffsets]);

  const schedulePillRebalance = useCallback(() => {
    if (pillRebalanceTimerRef.current) clearTimeout(pillRebalanceTimerRef.current);
    pillRebalanceTimerRef.current = setTimeout(() => {
      if (pillRef.current?.matches(':hover')) {
        schedulePillRebalance();
        return;
      }
      const next = computePillBottom();
      if (next !== null) {
        setPillBottomPx(next);
        syncPillOffsets(next);
      }
    }, 900);
  }, [computePillBottom, syncPillOffsets]);

  // Run the 2-phase boomerang flight animation whenever flightCard mounts.
  useEffect(() => {
    const params = pendingFlightParamsRef.current;
    const el = flightRef.current;
    if (!flightCard || !params || !el) return;
    pendingFlightParamsRef.current = null;

    let cancelled = false;
    const run = async () => {
      const sign = Math.sign(params.dx) || 1;
      const startTransform = `translateX(${params.dx}px) rotate(${params.dx * 0.06}deg)`;
      const apexTransform = `translateX(${sign * (params.width + 40)}px) rotate(${sign * 12}deg) scale(0.97)`;
      try {
        await el.animate(
          [{ transform: startTransform }, { transform: apexTransform }],
          { duration: 200, easing: 'cubic-bezier(0.4, 0, 1, 1)', fill: 'forwards' },
        ).finished;
        if (cancelled) return;
        setFlightBehind(true);
        const backIndex = Math.max(1, deck.length - 1);
        const topHeight = topSlotRef.current?.offsetHeight ?? el.offsetHeight;
        const flightHeight = Math.max(1, el.offsetHeight);
        const scale = Math.min(1 - backIndex * PEEK_SCALE_STEP, (topHeight + backIndex * PEEK_OFFSET_PX) / flightHeight);
        const translateY = -backIndex * PEEK_OFFSET_PX - (flightHeight * (1 - scale)) / 2;
        await el.animate(
          [{ transform: apexTransform }, { transform: `translateY(${translateY}px) scale(${scale})` }],
          { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' },
        ).finished;
      } catch {
        // Animation cancelled
      } finally {
        if (!cancelled) {
          setFlightCard(null);
          setFlightBehind(false);
        }
      }
    };
    void run();

    return () => {
      cancelled = true;
    };
  }, [flightCard, deck.length]);

  const dismissTopCard = useCallback(
    (thenOpen?: NaraAnnouncement) => {
      if (!topCard || leavingSlug === topCard.slug) return;
      const targetSlug = topCard.slug;
      const nextHeight = cardsWrapRef.current?.offsetHeight ?? null;
      if (nextHeight) prevHeightRef.current = nextHeight;

      if (thenOpen) {
        onOpen(thenOpen);
      }
      setEnteredSlug(null);

      if (prefersReducedMotion()) {
        onDismiss(targetSlug);
        if (pillBottomPx !== null) schedulePillRebalance();
        return;
      }

      setLeavingSlug(targetSlug);
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = setTimeout(() => {
        leaveTimerRef.current = null;
        setLeavingSlug(null);
        onDismiss(targetSlug);
        if (pillBottomPx !== null) schedulePillRebalance();
      }, LEAVE_FALLBACK_MS);
    },
    [leavingSlug, onDismiss, onOpen, pillBottomPx, schedulePillRebalance, topCard],
  );

  const rotateTopToBack = useCallback(
    (dx: number, width: number) => {
      if (!topCard || deck.length <= 1) return;
      const nextHeight = cardsWrapRef.current?.offsetHeight ?? null;
      if (nextHeight) prevHeightRef.current = nextHeight;

      setEnteredSlug(null);
      const nextOrder = [...deck.slice(1).map((c) => c.slug), topCard.slug];
      if (!prefersReducedMotion()) {
        pendingFlightParamsRef.current = { dx, width, card: topCard };
        setFlightBehind(false);
        setFlightCard(topCard);
      }
      setRotatedSlugs(nextOrder);
    },
    [deck, topCard],
  );

  const handleTopPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    suppressNextClickRef.current = false;
    if (!isFlickable || !e.isPrimary || e.button !== 0) return;
    if ((e.target as HTMLElement | null)?.closest('.nara-news-card-actions')) return;
    activePointerIdRef.current = e.pointerId;
    dragStartRef.current = { x: e.clientX, y: e.clientY };
    dragOffsetRef.current = 0;
    setDragOffsetX(0);
  };

  const handleTopPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerId !== activePointerIdRef.current || !topSlotRef.current) return;
    const dx = e.clientX - dragStartRef.current.x;
    const dy = e.clientY - dragStartRef.current.y;
    if (draggingRef.current) {
      dragOffsetRef.current = dx;
      setDragOffsetX(dx);
      return;
    }
    if (Math.abs(dx) > DRAG_ACTIVATION_PX && Math.abs(dx) > Math.abs(dy) * 1.2) {
      draggingRef.current = true;
      setDragging(true);
      setFlightCard(null);
      setFlightBehind(false);
      topSlotRef.current.setPointerCapture?.(e.pointerId);
      dragOffsetRef.current = dx;
      setDragOffsetX(dx);
    } else if (Math.abs(dy) > DRAG_ACTIVATION_PX * 1.5) {
      activePointerIdRef.current = null;
    }
  };

  const finishDrag = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    if (e.pointerId !== activePointerIdRef.current) return;
    activePointerIdRef.current = null;
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
    suppressNextClickRef.current = !cancelled;
    const dx = dragOffsetRef.current;
    dragOffsetRef.current = 0;
    setDragOffsetX(0);

    const width = topSlotRef.current?.offsetWidth || 240;
    if (!cancelled && Math.abs(dx) >= width * FLICK_THRESHOLD_RATIO) {
      rotateTopToBack(dx, width);
    } else if (dx !== 0 && topSlotRef.current && !prefersReducedMotion()) {
      topSlotRef.current.animate(
        [
          { transform: `translateX(${dx}px) rotate(${dx * 0.06}deg)` },
          { transform: 'translateX(0) rotate(0deg)' },
        ],
        { duration: 320, easing: 'cubic-bezier(0.22, 1.4, 0.36, 1)' },
      );
    }
  };

  const handlePeekClick = async (peekCard: NaraAnnouncement, el: HTMLButtonElement) => {
    if (dismissingPeeksRef.current.has(peekCard.slug)) return;
    dismissingPeeksRef.current.add(peekCard.slug);
    onOpen(peekCard);

    if (!prefersReducedMotion()) {
      try {
        await el.animate(
          [
            { translate: '0 0', opacity: 1 },
            { translate: '0 -14px', opacity: 0 },
          ],
          { duration: 200, easing: 'ease-out' },
        ).finished;
      } catch {
        // Ignore cancelled animation
      }
    }
    dismissingPeeksRef.current.delete(peekCard.slug);
    onDismiss(peekCard.slug);
    if (pillBottomPx !== null) schedulePillRebalance();
  };

  if (!topCard) return null;

  if (collapsed) {
    return (
      <button
        type="button"
        className="nara-news-collapsed-strip"
        data-testid="nara-announcement-stack-collapsed"
        aria-label={t('announcements.expandCount', { count: deck.length })}
        onClick={() => {
          resetPill();
          onExpand();
        }}
      >
        <span className="nara-news-collapsed-eyebrow">{t('announcements.eyebrow')}</span>
        {deck.length > 1 && <span className="nara-news-collapsed-count">{deck.length}</span>}
        <ChevronsUpDown size={12} className="nara-news-collapsed-icon" aria-hidden="true" />
      </button>
    );
  }

  const stackStyle = {
    paddingTop: `${peeks.length * PEEK_OFFSET_PX}px`,
    '--news-stack-peeks': peeks.length,
    '--news-stack-peek-offset': `${PEEK_OFFSET_PX}px`,
    '--news-stack-peek-scale-step': PEEK_SCALE_STEP,
    ...(shieldTopPx !== null ? { '--news-stack-shield-top': `${shieldTopPx}px` } : {}),
  } as CSSProperties;

  return (
    <div
      className={`nara-news-stack ${hasPill ? 'has-pill' : ''}`}
      style={stackStyle}
      data-testid="nara-announcement-stack"
      onPointerEnter={(e) => {
        if (e.pointerType !== 'touch') {
          hoveredRef.current = true;
          openPill();
        }
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== 'touch') {
          hoveredRef.current = false;
          if (!focusedRef.current) closePill();
        }
      }}
      onFocus={(e) => {
        if (e.target instanceof Element && e.target.matches(':focus-visible')) {
          focusedRef.current = true;
          openPill();
        }
      }}
      onBlur={(e) => {
        if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) {
          focusedRef.current = false;
          if (!hoveredRef.current) closePill();
        }
      }}
    >
      <div className="nara-news-stack-cards" ref={cardsWrapRef}>
        <div
          ref={topSlotRef}
          className={`nara-news-stack-top ${isFlickable ? 'is-flickable' : ''}`}
          data-owns-horizontal-swipe={isFlickable ? 'true' : undefined}
          style={
            dragging
              ? { transform: `translateX(${dragOffsetX}px) rotate(${dragOffsetX * 0.06}deg)` }
              : undefined
          }
          onPointerDown={handleTopPointerDown}
          onPointerMove={handleTopPointerMove}
          onPointerUp={(e) => finishDrag(e, false)}
          onPointerCancel={(e) => finishDrag(e, true)}
          onDragStart={(e) => {
            if (isFlickable) e.preventDefault();
          }}
          onClickCapture={(e) => {
            if (suppressNextClickRef.current) {
              suppressNextClickRef.current = false;
              e.preventDefault();
              e.stopPropagation();
            }
          }}
        >
          <AnnouncementCardFace
            key={topCard.slug}
            card={topCard}
            leaving={leavingSlug === topCard.slug}
            entrance={enteredSlug === topCard.slug}
            showInlineActions={!hasPill}
            onOpen={(card) => dismissTopCard(card)}
            onDismiss={() => dismissTopCard()}
            onCollapse={() => {
              resetPill();
              onCollapse(cards[0]?.slug ?? topCard.slug);
            }}
          />
        </div>

        {underCard && (
          <div className="nara-news-stack-under" aria-hidden="true" inert>
            <AnnouncementCardFace card={underCard} decorative />
          </div>
        )}

        {flightCard && (
          <div
            ref={flightRef}
            className="nara-news-stack-flight"
            style={{ zIndex: flightBehind ? 0 : 20 }}
            aria-hidden="true"
            inert
          >
            <AnnouncementCardFace card={flightCard} decorative />
          </div>
        )}

        {peeks.map((peekCard, idx) => {
          const localized = localizeAnnouncement(peekCard, locale);
          const ageText = formatAgeLabel(peekCard.publishedAt, t, tp);
          return (
            <button
              key={peekCard.slug}
              type="button"
              className="nara-news-peek"
              aria-label={t('announcements.openCard', { title: localized.title })}
              style={
                {
                  '--news-stack-peek-index': idx + 1,
                  zIndex: peeks.length - idx,
                  visibility: flightCard?.slug === peekCard.slug ? 'hidden' : undefined,
                } as CSSProperties
              }
              onClick={(e) => {
                void handlePeekClick(peekCard, e.currentTarget);
              }}
            >
              <span className="nara-news-peek-title">{localized.title}</span>
              <span className="nara-news-peek-date">{ageText}</span>
            </button>
          );
        })}

        {hasPill && (
          <div
            ref={pillRef}
            className={`nara-news-stack-pill ${pillOpen ? 'is-open' : ''}`}
            data-testid="nara-announcement-stack-pill"
            style={
              {
                bottom: pillBottomPx === null ? '100%' : `${pillBottomPx}px`,
                '--news-stack-pill-rise': `${pillRisePx}px`,
              } as CSSProperties
            }
          >
            <span className="nara-news-stack-pill-count">{deck.length}</span>
            <button
              type="button"
              className="nara-news-pill-btn"
              aria-label={t('announcements.collapse')}
              title={t('announcements.collapse')}
              data-testid="nara-announcement-pill-collapse"
              onClick={() => {
                resetPill();
                onCollapse(cards[0]?.slug ?? topCard.slug);
              }}
            >
              <ChevronsDownUp size={12} />
            </button>
            <button
              type="button"
              className="nara-news-pill-btn"
              aria-label={t('announcements.dismiss')}
              title={t('announcements.dismiss')}
              data-testid="nara-announcement-pill-dismiss"
              onClick={() => dismissTopCard()}
            >
              <X size={12} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
