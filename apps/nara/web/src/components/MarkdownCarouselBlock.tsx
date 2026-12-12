import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { splitCarouselSlides } from '@cindy/maker-shared/markdown-carousel';
import { useI18n } from '../i18n';

const MAX_DOT_INDICATORS = 12;

export interface MarkdownCarouselBlockProps {
  raw: string;
  renderSlide: (slideMarkdown: string, slideIndex: number) => ReactNode;
  fallback: ReactNode;
}

export const MarkdownCarouselBlock = memo(function MarkdownCarouselBlock({
  raw,
  renderSlide,
  fallback,
}: MarkdownCarouselBlockProps) {
  const { t } = useI18n();
  const slides = useMemo(() => splitCarouselSlides(raw), [raw]);
  const [activeIndex, setActiveIndex] = useState(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dotRefs = useRef<Map<number, HTMLButtonElement>>(new Map());

  useEffect(() => {
    setActiveIndex((prev) => (slides.length === 0 ? 0 : Math.min(prev, slides.length - 1)));
  }, [slides.length]);

  const safeIndex = slides.length === 0 ? 0 : Math.min(activeIndex, slides.length - 1);

  const step = useCallback(
    (delta: number, focusDot = false) => {
      if (slides.length <= 1) return;
      const next = (safeIndex + delta + slides.length) % slides.length;
      setActiveIndex(next);
      if (focusDot) dotRefs.current.get(next)?.focus();
    },
    [safeIndex, slides.length],
  );

  if (slides.length === 0) {
    return <>{fallback}</>;
  }

  const showControls = slides.length > 1;

  return (
    <div
      ref={containerRef}
      data-markdown-carousel
      className="nara-carousel"
      tabIndex={showControls ? 0 : undefined}
      onKeyDown={(event) => {
        if (!showControls || event.defaultPrevented) return;
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const target = event.target as Node | null;
        if (!target || !containerRef.current?.contains(target)) return;
        const el = target instanceof HTMLElement ? target : target.parentElement;
        if (el?.closest('.nara-carousel-dots')) {
          if (event.key === 'ArrowLeft') {
            event.preventDefault();
            event.stopPropagation();
            step(-1, true);
          } else if (event.key === 'ArrowRight') {
            event.preventDefault();
            event.stopPropagation();
            step(1, true);
          } else if (event.key === 'Home') {
            event.preventDefault();
            event.stopPropagation();
            setActiveIndex(0);
            dotRefs.current.get(0)?.focus();
          } else if (event.key === 'End') {
            event.preventDefault();
            event.stopPropagation();
            const last = slides.length - 1;
            setActiveIndex(last);
            dotRefs.current.get(last)?.focus();
          }
          return;
        }
        const inCarouselControls = Boolean(el?.closest('.nara-carousel-controls'));
        if (
          !inCarouselControls &&
          el !== containerRef.current &&
          (el?.isContentEditable ||
            el?.closest(
              'a[href], button, video, audio, model-viewer, iframe, input, textarea, select, summary, [contenteditable="true"], [role="slider"], [role="button"], [role="tablist"], [tabindex]:not([data-markdown-carousel])',
            ))
        ) {
          return;
        }
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          event.stopPropagation();
          step(-1);
        } else if (event.key === 'ArrowRight') {
          event.preventDefault();
          event.stopPropagation();
          step(1);
        }
      }}
    >
      <div key={safeIndex} data-markdown-carousel-slide={safeIndex} className="nara-carousel-stage">
        {renderSlide(slides[safeIndex]!, safeIndex)}
      </div>

      {showControls && (
        <div className="nara-carousel-controls">
          <button
            type="button"
            className="nara-carousel-nav"
            aria-label={t('carousel.prevSlide')}
            title={t('carousel.prevSlide')}
            onClick={() => step(-1)}
          >
            <ChevronLeft size={15} aria-hidden="true" />
          </button>

          <div className="nara-carousel-indicator">
            {slides.length <= MAX_DOT_INDICATORS && (
              <div className="nara-carousel-dots" role="tablist">
                {slides.map((_, index) => {
                  const selected = index === safeIndex;
                  return (
                    <button
                      key={index}
                      ref={(node) => {
                        if (node) dotRefs.current.set(index, node);
                        else dotRefs.current.delete(index);
                      }}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      aria-label={`${index + 1} / ${slides.length}`}
                      onClick={() => setActiveIndex(index)}
                      className={`nara-carousel-dot ${selected ? 'is-active' : ''}`}
                    />
                  );
                })}
              </div>
            )}
            <span data-markdown-carousel-counter className="nara-carousel-counter">
              {safeIndex + 1} / {slides.length}
            </span>
          </div>

          <button
            type="button"
            className="nara-carousel-nav"
            aria-label={t('carousel.nextSlide')}
            title={t('carousel.nextSlide')}
            onClick={() => step(1)}
          >
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
});
