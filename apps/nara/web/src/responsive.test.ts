import { describe, expect, it } from 'vitest';
import { resolveNextOverlayTabIndex } from './components/OverlayPanelModal';
import {
  MOBILE_BREAKPOINT_PX,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  clampSidebarWidth,
  classifyDrawerSwipe,
  computeNextSidebarWidthForKey,
  hasScrollableHorizontalOverflow,
  isMobileViewportWidth,
  isNearScrollBottom,
  shouldAutoOpenMobileDrawer,
} from './responsive';

describe('responsive helpers', () => {
  it('aligns mobile viewport classification with the 767px breakpoint', () => {
    expect(MOBILE_BREAKPOINT_PX).toBe(767);
    expect(isMobileViewportWidth(390)).toBe(true);
    expect(isMobileViewportWidth(677)).toBe(true);
    expect(isMobileViewportWidth(767)).toBe(true);
    expect(isMobileViewportWidth(768)).toBe(false);
    expect(isMobileViewportWidth(1440)).toBe(false);
    expect(isMobileViewportWidth(Number.NaN)).toBe(false);
  });

  it('clamps desktop sidebar widths cleanly and handles invalid numbers', () => {
    expect(clampSidebarWidth(120)).toBe(SIDEBAR_MIN_WIDTH);
    expect(clampSidebarWidth(310.6)).toBe(311);
    expect(clampSidebarWidth(600)).toBe(SIDEBAR_MAX_WIDTH);
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_DEFAULT_WIDTH);
  });

  it('computes keyboard sidebar resize steps and resets within bounds', () => {
    expect(computeNextSidebarWidthForKey(268, 'ArrowRight')).toBe(284);
    expect(computeNextSidebarWidthForKey(268, 'ArrowLeft')).toBe(252);
    expect(computeNextSidebarWidthForKey(268, 'ArrowRight', true)).toBe(300);
    expect(computeNextSidebarWidthForKey(SIDEBAR_MIN_WIDTH, 'ArrowLeft')).toBe(SIDEBAR_MIN_WIDTH);
    expect(computeNextSidebarWidthForKey(SIDEBAR_MAX_WIDTH, 'ArrowRight')).toBe(SIDEBAR_MAX_WIDTH);
    expect(computeNextSidebarWidthForKey(340, 'Home')).toBe(SIDEBAR_MIN_WIDTH);
    expect(computeNextSidebarWidthForKey(240, 'End')).toBe(SIDEBAR_MAX_WIDTH);
    expect(computeNextSidebarWidthForKey(340, 'Enter')).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(computeNextSidebarWidthForKey(340, '0')).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(computeNextSidebarWidthForKey(268, 'Tab')).toBeNull();
  });

  it('auto-opens mobile drawer only on root or empty threads home', () => {
    expect(shouldAutoOpenMobileDrawer({ kind: 'root' })).toBe(true);
    expect(shouldAutoOpenMobileDrawer({ kind: 'threads', statusMode: 'active' })).toBe(true);
    expect(
      shouldAutoOpenMobileDrawer({
        kind: 'threads',
        statusMode: 'active',
        threadId: 'exec::sess',
      }),
    ).toBe(false);
    expect(shouldAutoOpenMobileDrawer({ kind: 'buddy', buddyId: 'buddy:cindy' })).toBe(false);
    expect(shouldAutoOpenMobileDrawer({ kind: 'status', tab: 'devices' })).toBe(false);
    expect(shouldAutoOpenMobileDrawer({ kind: 'settings', section: 'general' })).toBe(false);
  });

  it('classifies horizontal drawer swipes without triggering on vertical scrolls', () => {
    // Left-edge swipe right opens closed drawer
    expect(
      classifyDrawerSwipe({ startX: 12, startY: 200, endX: 90, endY: 215, drawerOpen: false }),
    ).toBe('open');
    // Mid-screen swipe right does NOT open drawer (protects horizontal scroll containers)
    expect(
      classifyDrawerSwipe({ startX: 120, startY: 200, endX: 220, endY: 205, drawerOpen: false }),
    ).toBeNull();
    // Mostly vertical swipe near left edge does NOT open drawer
    expect(
      classifyDrawerSwipe({ startX: 10, startY: 200, endX: 65, endY: 290, drawerOpen: false }),
    ).toBeNull();
    // Swipe left closes open drawer
    expect(
      classifyDrawerSwipe({ startX: 260, startY: 300, endX: 170, endY: 310, drawerOpen: true }),
    ).toBe('close');
    // Short nudge left does NOT close open drawer
    expect(
      classifyDrawerSwipe({ startX: 260, startY: 300, endX: 230, endY: 302, drawerOpen: true }),
    ).toBeNull();
  });

  it('detects whether a transcript scroll container is near the bottom', () => {
    expect(isNearScrollBottom(0, 600, 500)).toBe(true);
    expect(isNearScrollBottom(950, 600, 1600)).toBe(true);
    expect(isNearScrollBottom(920, 600, 1600)).toBe(true);
    expect(isNearScrollBottom(800, 600, 1600)).toBe(false);
  });

  it('detects horizontally scrollable overflow to protect nested scrollers from drawer swipes', () => {
    expect(hasScrollableHorizontalOverflow(320, 180, 'auto')).toBe(true);
    expect(hasScrollableHorizontalOverflow(320, 180, 'scroll')).toBe(true);
    expect(hasScrollableHorizontalOverflow(180, 180, 'auto')).toBe(false);
    expect(hasScrollableHorizontalOverflow(320, 180, 'hidden')).toBe(false);
    expect(hasScrollableHorizontalOverflow(320, 180, 'visible')).toBe(false);
  });

  it('cycles overlay panel tabs cleanly on arrow, Home, and End keys', () => {
    expect(resolveNextOverlayTabIndex(0, 4, 'ArrowDown')).toBe(1);
    expect(resolveNextOverlayTabIndex(3, 4, 'ArrowRight')).toBe(0);
    expect(resolveNextOverlayTabIndex(0, 4, 'ArrowUp')).toBe(3);
    expect(resolveNextOverlayTabIndex(2, 4, 'ArrowLeft')).toBe(1);
    expect(resolveNextOverlayTabIndex(2, 4, 'Home')).toBe(0);
    expect(resolveNextOverlayTabIndex(0, 4, 'End')).toBe(3);
    expect(resolveNextOverlayTabIndex(1, 4, 'Enter')).toBeNull();
    expect(resolveNextOverlayTabIndex(0, 0, 'ArrowDown')).toBeNull();
  });
});
