import { describe, expect, it } from 'vitest';
import { resolveNextOverlayTabIndex } from './components/OverlayPanelModal';
import {
  MOBILE_BREAKPOINT_PX,
  OLDER_LOAD_THRESHOLD_PX,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  TRANSCRIPT_TRIM_LOAD_HYSTERESIS_PX,
  TRANSCRIPT_TRIM_MIN_MESSAGES,
  clampSidebarWidth,
  classifyDrawerSwipe,
  computeNextSidebarWidthForKey,
  computeOlderLoadThreshold,
  hasScrollableHorizontalOverflow,
  isMobileViewportWidth,
  isNearScrollBottom,
  resolveHorizontalScrollEdges,
  resolveNextNearBottom,
  shouldAutoOpenMobileDrawer,
  shouldTrimTranscriptToRecentWindow,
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

  // Regression: scrolling up from the bottom during streaming or near-bottom updates must
  // disengage auto-follow immediately instead of waiting until 80px away, accumulate consecutive
  // <=1px upward trackpad steps, stay detached across tiny deceleration ticks, ignore bottom
  // rubber-band bounce, and report `atBottom` only once smooth scroll-to-bottom lands within 2px.
  it('resolves follow-bottom state on upward scroll, downward return, and rubber-band bounce', () => {
    // Small upward nudge (15px) inside the 80px near-bottom zone disengages immediately
    expect(
      resolveNextNearBottom({
        prevNearBottom: true,
        prevScrollTop: 1200,
        scrollTop: 1185,
        clientHeight: 800,
        scrollHeight: 2000,
      }),
    ).toEqual({ nearBottom: false, scrolledUp: true, atBottom: false, upwardTravelPx: 15 });

    // Consecutive 1px upward trackpad steps from bottom (1200 -> 1199 -> ... -> 1190) detach
    // as soon as cumulative upward travel clears the 4px bottom buffer
    let near = true;
    let prevTop = 1200;
    let upwardTravelPx = 0;
    for (let nextTop = 1199; nextTop >= 1190; nextTop -= 1) {
      const step = resolveNextNearBottom({
        prevNearBottom: near,
        prevScrollTop: prevTop,
        scrollTop: nextTop,
        clientHeight: 800,
        scrollHeight: 2000,
        prevUpwardTravelPx: upwardTravelPx,
      });
      near = step.nearBottom;
      prevTop = nextTop;
      upwardTravelPx = step.upwardTravelPx;
    }
    expect(near).toBe(false);
    expect(upwardTravelPx).toBe(10);

    // Subsequent 1px upward deceleration tick inside the 80px zone stays detached
    expect(
      resolveNextNearBottom({
        prevNearBottom: false,
        prevScrollTop: 1185,
        scrollTop: 1184,
        clientHeight: 800,
        scrollHeight: 2000,
      }),
    ).toEqual({ nearBottom: false, scrolledUp: false, atBottom: false, upwardTravelPx: 1 });

    // Rubber-band bounce from past maxScrollTop (1224 -> 1200) stays pinned at bottom
    expect(
      resolveNextNearBottom({
        prevNearBottom: true,
        prevScrollTop: 1224,
        scrollTop: 1200,
        clientHeight: 800,
        scrollHeight: 2000,
      }),
    ).toEqual({ nearBottom: true, scrolledUp: false, atBottom: true, upwardTravelPx: 0 });

    // Scrolling back down into the 80px near-bottom threshold re-engages follow-bottom
    // without falsely claiming smooth scroll has finished (`atBottom: false`)
    expect(
      resolveNextNearBottom({
        prevNearBottom: false,
        prevScrollTop: 1100,
        scrollTop: 1150,
        clientHeight: 800,
        scrollHeight: 2000,
        prevUpwardTravelPx: 10,
      }),
    ).toEqual({ nearBottom: true, scrolledUp: false, atBottom: false, upwardTravelPx: 0 });

    // Non-overflowing container stays pinned
    expect(
      resolveNextNearBottom({
        prevNearBottom: false,
        prevScrollTop: 0,
        scrollTop: 0,
        clientHeight: 800,
        scrollHeight: 500,
      }),
    ).toEqual({ nearBottom: true, scrolledUp: false, atBottom: true, upwardTravelPx: 0 });
  });

  // Regression: tool-heavy threads with >200 raw messages that collapse into a short DOM height
  // must not trim into the older-load trigger zone (which caused a trim <-> reload flicker loop),
  // while tall threads with sufficient retained-tail height remain eligible to trim.
  it('guards transcript trimming against short tool-heavy threads, upward scroll, and reload oscillation', () => {
    expect(computeOlderLoadThreshold(800)).toBe(OLDER_LOAD_THRESHOLD_PX);
    expect(computeOlderLoadThreshold(200)).toBe(240);

    // Compact tool-heavy thread (263 raw messages collapsed into short 1200px DOM height)
    expect(
      shouldTrimTranscriptToRecentWindow({
        messageCount: 263,
        scrollTop: 400,
        clientHeight: 800,
        scrollHeight: 1200,
        retainedTailHeight: 950,
        nearBottom: true,
        scrolledUp: false,
        olderLoadInFlight: false,
      }),
    ).toBe(false);

    // Tall old history + short recent tail: trimming would land inside older-load threshold
    expect(
      shouldTrimTranscriptToRecentWindow({
        messageCount: 300,
        scrollTop: 9400,
        clientHeight: 800,
        scrollHeight: 10200,
        retainedTailHeight: 800 + OLDER_LOAD_THRESHOLD_PX + TRANSCRIPT_TRIM_LOAD_HYSTERESIS_PX,
        nearBottom: true,
        scrolledUp: false,
        olderLoadInFlight: false,
      }),
    ).toBe(false);

    // Upward scroll near bottom must never trim
    expect(
      shouldTrimTranscriptToRecentWindow({
        messageCount: 400,
        scrollTop: 14000,
        clientHeight: 800,
        scrollHeight: 14820,
        retainedTailHeight: 6000,
        nearBottom: true,
        scrolledUp: true,
        olderLoadInFlight: false,
      }),
    ).toBe(false);

    // Tall transcript returning downward to bottom with plenty of retained tail height trims
    expect(
      shouldTrimTranscriptToRecentWindow({
        messageCount: TRANSCRIPT_TRIM_MIN_MESSAGES + 80,
        scrollTop: 14000,
        clientHeight: 800,
        scrollHeight: 14800,
        retainedTailHeight: 6000,
        nearBottom: true,
        scrolledUp: false,
        olderLoadInFlight: false,
      }),
    ).toBe(true);
  });

  it('detects horizontally scrollable overflow to protect nested scrollers from drawer swipes', () => {
    expect(hasScrollableHorizontalOverflow(320, 180, 'auto')).toBe(true);
    expect(hasScrollableHorizontalOverflow(320, 180, 'scroll')).toBe(true);
    expect(hasScrollableHorizontalOverflow(180, 180, 'auto')).toBe(false);
    expect(hasScrollableHorizontalOverflow(320, 180, 'hidden')).toBe(false);
    expect(hasScrollableHorizontalOverflow(320, 180, 'visible')).toBe(false);
  });

  it('computes horizontal scroll edge flags for scrollable mobile dock tabs', () => {
    expect(resolveHorizontalScrollEdges(0, 200, 180)).toEqual({ left: false, right: false });
    expect(resolveHorizontalScrollEdges(0, 200, 202)).toEqual({ left: false, right: false });
    expect(resolveHorizontalScrollEdges(0, 200, 260)).toEqual({ left: false, right: true });
    expect(resolveHorizontalScrollEdges(24, 200, 260)).toEqual({ left: true, right: true });
    expect(resolveHorizontalScrollEdges(60, 200, 260)).toEqual({ left: true, right: false });
    expect(resolveHorizontalScrollEdges(Number.NaN, 200, 260)).toEqual({ left: false, right: false });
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
