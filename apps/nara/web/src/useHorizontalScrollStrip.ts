import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { resolveHorizontalScrollEdges, type HorizontalScrollEdges } from './responsive';

const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;
const FALLBACK_LINE_PX = 16;

function normalizeWheelDeltaPx(delta: number, deltaMode: number, container: HTMLElement): number {
  if (deltaMode === DOM_DELTA_LINE) {
    const fontSize =
      typeof window !== 'undefined'
        ? Number.parseFloat(window.getComputedStyle(container).fontSize)
        : Number.NaN;
    const linePx = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : FALLBACK_LINE_PX;
    return delta * linePx;
  }
  if (deltaMode === DOM_DELTA_PAGE) {
    return delta * (container.clientWidth > 0 ? container.clientWidth : FALLBACK_LINE_PX * 10);
  }
  return delta;
}

/**
 * Tracks horizontal scroll overflow edges (`can-scroll-left` / `can-scroll-right`)
 * and maps vertical mouse-wheel scrolling to horizontal scroll when overflowing.
 * A strip inside a page that scrolls vertically passes `wheel: false`, so it never holds the page.
 */
export function useHorizontalScrollStrip<T extends HTMLElement = HTMLDivElement>(
  syncKey?: string,
  opts?: { wheel?: boolean },
) {
  const mapWheel = opts?.wheel !== false;
  const ref = useRef<T | null>(null);
  const [edges, setEdges] = useState<HorizontalScrollEdges>({ left: false, right: false });

  const syncScrollEdges = useCallback(() => {
    const container = ref.current;
    if (!container) return;
    const next = resolveHorizontalScrollEdges(
      container.scrollLeft,
      container.clientWidth,
      container.scrollWidth,
    );
    setEdges((prev) => (prev.left === next.left && prev.right === next.right ? prev : next));
  }, []);

  useLayoutEffect(() => {
    const container = ref.current;
    if (!container) return;

    const activePill = container.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (activePill && typeof activePill.scrollIntoView === 'function') {
      activePill.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    if (!mapWheel) return;

    const handleWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return;
      if (container.scrollWidth <= container.clientWidth + 1) return;
      if (e.deltaX !== 0 || e.deltaY === 0) return;
      const deltaPx = normalizeWheelDeltaPx(e.deltaY, e.deltaMode, container);
      if (deltaPx === 0) return;
      const prevLeft = container.scrollLeft;
      container.scrollLeft += deltaPx;
      if (container.scrollLeft !== prevLeft) {
        e.preventDefault();
        syncScrollEdges();
      }
    };

    container.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      container.removeEventListener('wheel', handleWheel);
    };
  }, [syncScrollEdges, mapWheel]);

  useLayoutEffect(() => {
    const container = ref.current;
    if (!container) return;

    syncScrollEdges();

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        syncScrollEdges();
      });
      observer.observe(container);
      for (const child of Array.from(container.children)) {
        observer.observe(child);
      }
    }

    return () => {
      observer?.disconnect();
    };
  }, [syncScrollEdges, syncKey]);

  const edgeClassName = [
    edges.left ? 'can-scroll-left' : '',
    edges.right ? 'can-scroll-right' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return {
    ref,
    edges,
    edgeClassName,
    onScroll: syncScrollEdges,
  };
}
