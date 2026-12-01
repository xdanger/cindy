import { useEffect, useState } from 'react';
import type { NaraRoute } from './router';

/**
 * Matches Amp's responsive layout breakpoint:
 * - `<= 767px`: mobile / narrow split-window layout (floating slide-over drawer, no left rail, full-bleed canvas)
 * - `>= 768px`: desktop / tablet layout (left rail + collapsible resizable sidebar + inset rounded card)
 */
export const MOBILE_BREAKPOINT_PX = 767;
export const MOBILE_MEDIA_QUERY = `(max-width: ${MOBILE_BREAKPOINT_PX}px)`;

export const SIDEBAR_DEFAULT_WIDTH = 268;
export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 420;
const SIDEBAR_WIDTH_STORAGE_KEY = 'nara_sidebar_width';

export function isMobileViewportWidth(width: number): boolean {
  return Number.isFinite(width) && width <= MOBILE_BREAKPOINT_PX;
}

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width)));
}

export function computeNextSidebarWidthForKey(
  currentWidth: number,
  key: string,
  shiftKey = false,
): number | null {
  const step = shiftKey ? 32 : 16;
  switch (key) {
    case 'ArrowLeft':
      return clampSidebarWidth(currentWidth - step);
    case 'ArrowRight':
      return clampSidebarWidth(currentWidth + step);
    case 'Home':
      return SIDEBAR_MIN_WIDTH;
    case 'End':
      return SIDEBAR_MAX_WIDTH;
    case 'Enter':
    case '0':
      return SIDEBAR_DEFAULT_WIDTH;
    default:
      return null;
  }
}

export function loadSidebarWidth(): number {
  if (typeof window === 'undefined') return SIDEBAR_DEFAULT_WIDTH;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return SIDEBAR_DEFAULT_WIDTH;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampSidebarWidth(parsed) : SIDEBAR_DEFAULT_WIDTH;
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}

export function saveSidebarWidth(width: number): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clampSidebarWidth(width)));
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * On mobile viewports, open the floating thread drawer automatically when landing
 * on an empty threads home route so switching threads takes a single tap.
 * When opening a concrete thread, buddy, status, or settings route, show content immediately.
 */
export function shouldAutoOpenMobileDrawer(route: NaraRoute): boolean {
  if (route.kind === 'root') return true;
  if (route.kind === 'threads' && !route.threadId) return true;
  if (route.kind === 'automations' && !route.scheduleId) return true;
  return false;
}

export interface HorizontalSwipeInput {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  drawerOpen: boolean;
}

/**
 * Classifies touch swipes for the mobile drawer without hijacking vertical scrolls:
 * - Left-edge swipe right (`startX <= 28`, `dx >= 48`) opens the closed drawer.
 * - Swipe left (`dx <= -56`) closes an open drawer.
 */
export function classifyDrawerSwipe(input: HorizontalSwipeInput): 'open' | 'close' | null {
  const dx = input.endX - input.startX;
  const dy = input.endY - input.startY;
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX <= absY * 1.5) return null;

  if (!input.drawerOpen) {
    if (input.startX <= 28 && dx >= 48) return 'open';
    return null;
  }
  if (dx <= -56) return 'close';
  return null;
}

export function hasScrollableHorizontalOverflow(
  scrollWidth: number,
  clientWidth: number,
  overflowX: string,
): boolean {
  if (scrollWidth <= clientWidth + 1) return false;
  return overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'overlay';
}

/**
 * Checks whether a touch started inside a horizontally scrollable ancestor (e.g. Buddy strip,
 * tables, code blocks, scrollable tab bars) so drawer swipe gestures do not hijack horizontal scrolling.
 */
export function isInsideHorizontalScroller(
  target: EventTarget | null,
  stopAt?: EventTarget | null,
): boolean {
  if (typeof window === 'undefined' || typeof HTMLElement === 'undefined') return false;
  let node: HTMLElement | null =
    target instanceof HTMLElement
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;
  while (node && node !== stopAt) {
    if (node.hasAttribute('data-owns-horizontal-swipe')) {
      return true;
    }
    const overflowX = window.getComputedStyle(node).overflowX;
    if (hasScrollableHorizontalOverflow(node.scrollWidth, node.clientWidth, overflowX)) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

export function isNearScrollBottom(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  threshold = 80,
): boolean {
  if (scrollHeight <= clientHeight) return true;
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

export function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    if (typeof window.matchMedia === 'function') {
      return window.matchMedia(MOBILE_MEDIA_QUERY).matches;
    }
    return isMobileViewportWidth(window.innerWidth);
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(MOBILE_MEDIA_QUERY);
    const update = () => setIsMobile(mql.matches);
    update();
    mql.addEventListener('change', update);
    return () => mql.removeEventListener('change', update);
  }, []);

  return isMobile;
}
