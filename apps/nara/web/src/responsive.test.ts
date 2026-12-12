import { describe, expect, it } from 'vitest';
import { resolveNextOverlayTabIndex } from './components/OverlayPanelModal';
import {
  COARSE_TOUCH_MEDIA_QUERY,
  MOBILE_BREAKPOINT_PX,
  OLDER_LOAD_THRESHOLD_PX,
  RIGHT_SIDEBAR_DEFAULT_WIDTH,
  RIGHT_SIDEBAR_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  TRANSCRIPT_TRIM_LOAD_HYSTERESIS_PX,
  TRANSCRIPT_TRIM_MIN_MESSAGES,
  clampSidebarWidth,
  classifyDrawerSwipe,
  computeMobileViewportMetrics,
  computeNextRightSidebarWidthForKey,
  computeNextSidebarWidthForKey,
  computeOlderLoadThreshold,
  hasScrollableHorizontalOverflow,
  installMobileViewportLock,
  isEditableElement,
  isMobileViewportWidth,
  isNearScrollBottom,
  resolveHorizontalScrollEdges,
  resolveNextNearBottom,
  shouldAutoOpenMobileDrawer,
  shouldTrimTranscriptToRecentWindow,
  type MobileViewportLockDocument,
  type MobileViewportLockWindow,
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

  it('computes right sidebar keyboard steps from the clamped displayed width', () => {
    expect(computeNextRightSidebarWidthForKey(480, 'ArrowRight', false, 340)).toBe(324);
    expect(computeNextRightSidebarWidthForKey(480, 'ArrowLeft', false, 340)).toBe(340);
    expect(computeNextRightSidebarWidthForKey(300, 'Home', false, 340)).toBe(RIGHT_SIDEBAR_MIN_WIDTH);
    expect(computeNextRightSidebarWidthForKey(300, 'End', false, 340)).toBe(340);
    expect(computeNextRightSidebarWidthForKey(360, '0', false, 340)).toBe(RIGHT_SIDEBAR_DEFAULT_WIDTH);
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
    expect(hasScrollableHorizontalOverflow(320, 180, 'clip')).toBe(false);
    expect(hasScrollableHorizontalOverflow(320, 180, 'visible')).toBe(false);
  });

  // Basis: Aligns mobile viewport lock with Amp's MobileViewportLock so coarse touch devices
  // track visualViewport keyboard/toolbar bounds and never leave the root document panned horizontally.
  // Coverage gap: Previously no viewport lock or keyboard inset tracker existed in Nara.
  // Minimal failing input: Coarse touch viewport with visualViewport shrunk by keyboard (360px vs 844px)
  // or stray window.scrollX = 42 after touch pan.
  // Tier: unit (in-process fakes).
  it('computes mobile shell viewport metrics and keyboard state from visualViewport', () => {
    expect(
      computeMobileViewportMetrics({
        innerHeight: 844,
        viewportTop: 0,
        viewportHeight: 844,
        hasEditableFocus: false,
      }),
    ).toEqual({ shellTop: null, shellHeight: null, keyboardOpen: false });

    expect(
      computeMobileViewportMetrics({
        innerHeight: 844,
        viewportTop: 0,
        viewportHeight: 500,
        hasEditableFocus: true,
      }),
    ).toEqual({ shellTop: '0px', shellHeight: '500px', keyboardOpen: true });

    expect(
      computeMobileViewportMetrics({
        innerHeight: 844,
        viewportTop: 18,
        viewportHeight: 500,
        hasEditableFocus: false,
      }),
    ).toEqual({ shellTop: '18px', shellHeight: '500px', keyboardOpen: false });

    expect(
      computeMobileViewportMetrics({
        innerHeight: 844,
        viewportTop: 344,
        viewportHeight: 500,
        hasEditableFocus: true,
      }),
    ).toEqual({ shellTop: '344px', shellHeight: '500px', keyboardOpen: true });

    expect(
      computeMobileViewportMetrics({
        innerHeight: 844,
        viewportTop: 120,
        viewportHeight: 420,
        viewportScale: 1.5,
        hasEditableFocus: true,
      }),
    ).toEqual({ shellTop: null, shellHeight: null, keyboardOpen: false });

    expect(
      computeMobileViewportMetrics({
        innerHeight: 844,
        viewportTop: 0,
        viewportHeight: 830,
        hasEditableFocus: true,
      }),
    ).toEqual({ shellTop: '0px', shellHeight: '830px', keyboardOpen: false });
  });

  it('recognizes textarea, text input, and contenteditable composer nodes as editable', () => {
    const makeEl = (tagName: string, attrs: Record<string, string> = {}) =>
      ({
        tagName,
        getAttribute: (name: string) => attrs[name] ?? null,
      }) as unknown as Element;

    expect(isEditableElement(makeEl('TEXTAREA'))).toBe(true);
    expect(isEditableElement(makeEl('INPUT', { type: 'text' }))).toBe(true);
    expect(isEditableElement(makeEl('INPUT', { type: 'search' }))).toBe(true);
    expect(isEditableElement(makeEl('INPUT', { type: 'checkbox' }))).toBe(false);
    expect(isEditableElement(makeEl('DIV', { contenteditable: 'true' }))).toBe(true);
    expect(isEditableElement(makeEl('DIV'))).toBe(false);
    expect(isEditableElement(null)).toBe(false);
  });

  it('syncs visualViewport keyboard bounds across pointer types, resets stray root scroll only on coarse touch, and cleans up', () => {
    const makeFakeEnv = (coarse: boolean) => {
      const winListeners = new Map<string, Set<() => void>>();
      const docListeners = new Map<string, Set<() => void>>();
      const vvListeners = new Map<string, Set<() => void>>();
      const styleMap = new Map<string, string>();
      const attrMap = new Map<string, string>();
      const scrollCalls: Array<[number, number]> = [];
      let nextRaf = 1;
      const rafCallbacks = new Map<number, () => void>();

      const visualViewport = {
        offsetTop: 0,
        height: 844,
        scale: 1,
        addEventListener: (type: string, fn: () => void) => {
          const set = vvListeners.get(type) ?? new Set();
          set.add(fn);
          vvListeners.set(type, set);
        },
        removeEventListener: (type: string, fn: () => void) => {
          vvListeners.get(type)?.delete(fn);
        },
      };

      const win: MobileViewportLockWindow = {
        innerHeight: 844,
        scrollX: 0,
        scrollY: 0,
        scrollTo: (x: number, y: number) => {
          scrollCalls.push([x, y]);
          win.scrollX = x;
          win.scrollY = y;
        },
        matchMedia: (query: string) => ({ matches: coarse && query === COARSE_TOUCH_MEDIA_QUERY }),
        visualViewport,
        requestAnimationFrame: (cb: () => void) => {
          const id = nextRaf++;
          rafCallbacks.set(id, cb);
          return id;
        },
        cancelAnimationFrame: (id: number) => {
          rafCallbacks.delete(id);
        },
        addEventListener: (type: string, fn: () => void) => {
          const set = winListeners.get(type) ?? new Set();
          set.add(fn);
          winListeners.set(type, set);
        },
        removeEventListener: (type: string, fn: () => void) => {
          winListeners.get(type)?.delete(fn);
        },
      };

      const doc: MobileViewportLockDocument = {
        activeElement: null,
        visibilityState: 'visible',
        documentElement: {
          style: {
            getPropertyValue: (prop: string) => styleMap.get(prop) ?? '',
            setProperty: (prop: string, value: string) => {
              styleMap.set(prop, value);
            },
            removeProperty: (prop: string) => {
              styleMap.delete(prop);
            },
          },
          setAttribute: (name: string, value: string) => {
            attrMap.set(name, value);
          },
          removeAttribute: (name: string) => {
            attrMap.delete(name);
          },
          getAttribute: (name: string) => attrMap.get(name) ?? null,
        },
        addEventListener: (type: string, fn: () => void) => {
          const set = docListeners.get(type) ?? new Set();
          set.add(fn);
          docListeners.set(type, set);
        },
        removeEventListener: (type: string, fn: () => void) => {
          docListeners.get(type)?.delete(fn);
        },
      };

      const emit = (map: Map<string, Set<() => void>>, type: string) => {
        for (const fn of [...(map.get(type) ?? [])]) fn();
      };

      return { win, doc, visualViewport, styleMap, attrMap, scrollCalls, winListeners, docListeners, vvListeners, rafCallbacks, emit };
    };

    // Fine-pointer / hover-capable touch device: still syncs visualViewport keyboard bounds,
    // but does not force root window.scrollTo on stray scroll
    const finePointer = makeFakeEnv(false);
    finePointer.win.scrollX = 32;
    const fineCleanup = installMobileViewportLock(finePointer.win, finePointer.doc);
    expect(finePointer.scrollCalls).toEqual([]);
    expect(finePointer.win.scrollX).toBe(32);
    expect(finePointer.attrMap.get('data-nara-mobile-keyboard')).toBe('closed');
    finePointer.doc.activeElement = {
      tagName: 'TEXTAREA',
      getAttribute: () => null,
    } as unknown as Element;
    finePointer.visualViewport.height = 500;
    finePointer.emit(finePointer.vvListeners, 'resize');
    expect(finePointer.styleMap.get('--nara-shell-height')).toBe('500px');
    expect(finePointer.attrMap.get('data-nara-mobile-keyboard')).toBe('open');
    fineCleanup();
    expect(finePointer.styleMap.size).toBe(0);
    expect(finePointer.attrMap.size).toBe(0);

    // Coarse touch device: locks scroll, syncs visualViewport keyboard inset, cleans up on unmount
    const mobile = makeFakeEnv(true);
    mobile.win.scrollX = 48;
    const cleanup = installMobileViewportLock(mobile.win, mobile.doc);
    expect(mobile.scrollCalls).toEqual([[0, 0]]);
    expect(mobile.attrMap.get('data-nara-mobile-keyboard')).toBe('closed');
    expect(mobile.styleMap.get('--nara-shell-height')).toBeUndefined();

    // Focus TipTap contenteditable composer and open virtual keyboard
    mobile.doc.activeElement = {
      tagName: 'DIV',
      getAttribute: (name: string) => (name === 'contenteditable' ? 'true' : null),
    } as unknown as Element;
    mobile.visualViewport.offsetTop = 12;
    mobile.visualViewport.height = 480;
    mobile.emit(mobile.vvListeners, 'resize');

    expect(mobile.styleMap.get('--nara-shell-top')).toBe('12px');
    expect(mobile.styleMap.get('--nara-shell-height')).toBe('480px');
    expect(mobile.attrMap.get('data-nara-mobile-keyboard')).toBe('open');

    // Stray horizontal document scroll snaps back to (0, 0) at 1x zoom
    mobile.win.scrollX = 64;
    mobile.emit(mobile.winListeners, 'scroll');
    expect(mobile.win.scrollX).toBe(0);
    expect(mobile.scrollCalls.at(-1)).toEqual([0, 0]);

    // While pinch-zoomed, keep full layout height and let the browser pan
    mobile.visualViewport.scale = 1.6;
    mobile.visualViewport.height = 400;
    mobile.win.scrollX = 80;
    mobile.emit(mobile.vvListeners, 'resize');
    mobile.emit(mobile.winListeners, 'scroll');
    expect(mobile.styleMap.get('--nara-shell-height')).toBeUndefined();
    expect(mobile.attrMap.get('data-nara-mobile-keyboard')).toBe('closed');
    expect(mobile.win.scrollX).toBe(80);

    // Teardown clears CSS vars, attribute, pending rAF, and listeners
    cleanup();
    expect(mobile.styleMap.size).toBe(0);
    expect(mobile.attrMap.size).toBe(0);
    expect(mobile.rafCallbacks.size).toBe(0);
    for (const set of mobile.winListeners.values()) expect(set.size).toBe(0);
    for (const set of mobile.docListeners.values()) expect(set.size).toBe(0);
    for (const set of mobile.vvListeners.values()) expect(set.size).toBe(0);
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
