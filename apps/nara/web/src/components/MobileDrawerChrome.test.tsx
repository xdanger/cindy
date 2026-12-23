// @vitest-environment jsdom
// Basis: Mobile drawer bottom dock previously included Status (duplicating the avatar menu) and squeezed tabs into a fixed equal-width grid, truncating "Automations" while omitting Buddies.
// Coverage gap: Existing responsive.test.ts only tests pure helpers in node and never mounts MobileDrawerDock to verify rendered navigation tabs, Buddies routing/badges, or horizontal scroll behavior.
// Minimal failing input: Rendering MobileDrawerDock with buddies and overflowing nav width (< scrollWidth) must omit Status, expose interactive Buddies, scroll the active tab into view, and update overflow edge classes on scroll/wheel.
// Tier: unit
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../i18n';
import type { BuddyProfile } from '../types';
import { OutboxCountsContext } from './OutboxMark';
import { MobileDrawerDock, MobileDrawerHeader, type MobileDrawerChromeProps } from './MobileDrawerChrome';

function makeBuddy(overrides: Partial<BuddyProfile> = {}): BuddyProfile {
  return {
    id: 'buddy:cindy',
    botId: 'cindy',
    isBuiltinCindy: true,
    name: 'Cindy',
    description: null,
    avatar: null,
    avatarColor: '#c084fc',
    executorId: 'exec-1',
    executorName: 'MacBook',
    executorOnline: true,
    canonicalThreadId: 'exec-1::sess-cindy',
    sessionIds: ['sess-cindy'],
    threadCount: 1,
    lastActivityAt: 1000,
    running: false,
    needsYou: false,
    ...overrides,
  };
}

function makeDockProps(overrides: Partial<MobileDrawerChromeProps> = {}): MobileDrawerChromeProps {
  return {
    title: 'Tasks',
    navSection: 'threads',
    buddies: [makeBuddy()],
    initials: 'YU',
    accountTitle: 'Yunjie',
    accountOpen: false,
    accountTriggerRef: { current: null },
    connectionAlert: null,
    serverConnectionState: 'connected',
    onlineRunnerCount: 1,
    threadsNeedsYouCount: 0,
    threadsRunning: false,
    automationsAlertCount: 0,
    automationsRunningCount: 0,
    canCreateThread: true,
    searchOpen: false,
    searchQuery: '',
    onSelectThreads: vi.fn(),
    onSelectAutomations: vi.fn(),
    onToggleAccount: vi.fn(),
    onCloseDrawer: vi.fn(),
    onToggleSearch: vi.fn(),
    onSearchChange: vi.fn(),
    onCloseSearch: vi.fn(),
    onNewThread: vi.fn(),
    ...overrides,
  };
}

describe('MobileDrawerDock', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('nara_locale', 'en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('renders only Tasks and Automations, routes their taps, and highlights neither on Projects', () => {
    const props = makeDockProps({ navSection: 'buddy' });
    act(() => {
      root.render(
        <I18nProvider>
          <MobileDrawerDock {...props} />
        </I18nProvider>,
      );
    });

    const nav = container.querySelector('[role="navigation"]');
    expect(nav).not.toBeNull();
    const tabs = [...container.querySelectorAll<HTMLButtonElement>('.nara-mobile-dock-tab')];
    expect(
      tabs.map((tab) => tab.querySelector('.nara-mobile-dock-tab-label')?.textContent?.trim()),
    ).toEqual([
      'Tasks',
      'Automations',
    ]);
    expect(tabs[0]?.getAttribute('aria-current')).toBe('page');
    expect(tabs[0]?.classList.contains('active')).toBe(true);
    expect(tabs[1]?.getAttribute('aria-current')).toBeNull();
    expect(tabs.some((tab) => tab.textContent?.includes('Status'))).toBe(false);

    act(() => {
      tabs[0]?.click();
    });
    expect(props.onSelectThreads).toHaveBeenCalledTimes(1);
    act(() => {
      tabs[1]?.click();
    });
    expect(props.onSelectAutomations).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        <I18nProvider>
          <MobileDrawerDock {...makeDockProps({ navSection: 'projects' })} />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('.nara-mobile-dock-tab[aria-current]')).toBeNull();

    act(() => {
      root.render(
        <I18nProvider>
          <MobileDrawerDock {...makeDockProps({ navSection: 'threads' })} />
        </I18nProvider>,
      );
    });
    const threadsActiveTabs = [
      ...container.querySelectorAll<HTMLButtonElement>('.nara-mobile-dock-tab'),
    ];
    expect(threadsActiveTabs[0]?.getAttribute('aria-current')).toBe('page');
    expect(threadsActiveTabs[0]?.classList.contains('active')).toBe(true);
  });

  it('omits the Buddies tab when no buddies are available', () => {
    const props = makeDockProps({ buddies: [] });
    act(() => {
      root.render(
        <I18nProvider>
          <MobileDrawerDock {...props} />
        </I18nProvider>,
      );
    });

    const labels = [...container.querySelectorAll<HTMLButtonElement>('.nara-mobile-dock-tab')].map(
      (tab) => tab.textContent?.trim(),
    );
    expect(labels).toEqual(['Tasks', 'Automations']);
  });

  it('prioritizes needs-you over running on Threads and failed over running on Automations with accessible descriptions', () => {
    const props = makeDockProps({
      threadsNeedsYouCount: 1,
      buddies: [makeBuddy({ running: true, needsYou: true })],
      automationsAlertCount: 0,
      automationsRunningCount: 2,
    });
    act(() => {
      root.render(
        <I18nProvider>
          <MobileDrawerDock {...props} />
        </I18nProvider>,
      );
    });

    const tabs = [...container.querySelectorAll<HTMLButtonElement>('.nara-mobile-dock-tab')];
    expect(tabs[0]?.querySelector('.nara-mobile-dock-badge.needs')).not.toBeNull();
    expect(tabs[0]?.querySelector('.nara-mobile-dock-badge.running')).toBeNull();
    expect(tabs[0]?.getAttribute('aria-description')).toBe('Need you');
    expect(tabs[1]?.querySelector('.nara-mobile-dock-badge.running')).not.toBeNull();
    expect(tabs[1]?.getAttribute('aria-description')).toBe('Running');

    act(() => {
      root.render(
        <I18nProvider>
          <MobileDrawerDock
            {...makeDockProps({
              buddies: [makeBuddy({ running: true, needsYou: false })],
              automationsAlertCount: 1,
              automationsRunningCount: 2,
            })}
          />
        </I18nProvider>,
      );
    });

    const updatedTabs = [...container.querySelectorAll<HTMLButtonElement>('.nara-mobile-dock-tab')];
    expect(updatedTabs[0]?.querySelector('.nara-mobile-dock-badge.running')).not.toBeNull();
    expect(updatedTabs[0]?.getAttribute('aria-description')).toBe('Running');
    expect(updatedTabs[1]?.querySelector('.nara-mobile-dock-badge.failed')).not.toBeNull();
    expect(updatedTabs[1]?.getAttribute('aria-description')).toBe('Failed');
  });

  it('matches icon-rail priority across unsent failures, needs-you, unsent waiting, and non-buddy running tasks', () => {
    const renderDock = (
      overrides: Partial<MobileDrawerChromeProps>,
      outbox: Map<string, { waiting: number; failed: number }> = new Map(),
    ) => {
      act(() => {
        root.render(
          <I18nProvider>
            <OutboxCountsContext.Provider value={outbox}>
              <MobileDrawerDock {...makeDockProps({ buddies: [], ...overrides })} />
            </OutboxCountsContext.Provider>
          </I18nProvider>,
        );
      });
      return container.querySelectorAll<HTMLButtonElement>('.nara-mobile-dock-tab')[0]!;
    };

    const runningTab = renderDock({ threadsRunning: true });
    expect(runningTab.querySelector('.nara-mobile-dock-badge.running')).not.toBeNull();
    expect(runningTab.getAttribute('aria-description')).toBe('Running');

    const waitingTab = renderDock(
      { threadsRunning: true },
      new Map([['t1', { waiting: 2, failed: 0 }]]),
    );
    expect(waitingTab.querySelector('.nara-mobile-dock-badge.waiting')).not.toBeNull();
    expect(waitingTab.getAttribute('aria-description')).toBe('2 waiting to send');

    const needsTab = renderDock(
      { threadsNeedsYouCount: 1, threadsRunning: true },
      new Map([['t1', { waiting: 2, failed: 0 }]]),
    );
    expect(needsTab.querySelector('.nara-mobile-dock-badge.needs')).not.toBeNull();
    expect(needsTab.getAttribute('aria-description')).toBe('Need you');

    const failedTab = renderDock(
      { threadsNeedsYouCount: 1, threadsRunning: true },
      new Map([['t1', { waiting: 1, failed: 1 }]]),
    );
    expect(failedTab.querySelector('.nara-mobile-dock-badge.failed')).not.toBeNull();
    expect(failedTab.getAttribute('aria-description')).toBe('1 not sent · 1 waiting to send');
  });

  it('tracks horizontal scroll overflow, reveals active tab on narrow resize, translates wheel deltas, and leaves zoom gestures untouched', () => {
    const scrollIntoViewSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy;

    let resizeCallback: ResizeObserverCallback | null = null;
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const props = makeDockProps({ navSection: 'automations' });
    act(() => {
      root.render(
        <I18nProvider>
          <MobileDrawerDock {...props} />
        </I18nProvider>,
      );
    });

    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });

    const nav = container.querySelector<HTMLDivElement>('.nara-mobile-dock-tabs')!;
    let currentClientWidth = 260;
    let currentScrollLeft = 0;
    Object.defineProperty(nav, 'clientWidth', {
      get: () => currentClientWidth,
      configurable: true,
    });
    Object.defineProperty(nav, 'scrollWidth', { value: 260, configurable: true });
    Object.defineProperty(nav, 'scrollLeft', {
      get: () => currentScrollLeft,
      set: (value: number) => {
        currentScrollLeft = Math.max(0, Math.min(Math.max(0, 260 - currentClientWidth), value));
      },
      configurable: true,
    });

    // Initial wide layout (all tabs fit: 260 >= 260)
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(nav.classList.contains('can-scroll-right')).toBe(false);
    const callsAfterWide = scrollIntoViewSpy.mock.calls.length;

    // Narrow viewport -> ResizeObserver should reveal active tab and enable right-edge fade
    currentClientWidth = 180;
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(callsAfterWide + 1);
    expect(nav.classList.contains('can-scroll-left')).toBe(false);
    expect(nav.classList.contains('can-scroll-right')).toBe(true);

    // Ctrl+wheel (browser zoom / pinch) must not scroll dock or cancel zoom
    const zoomWheel = new WheelEvent('wheel', {
      deltaY: 32,
      deltaX: 0,
      ctrlKey: true,
      cancelable: true,
    });
    act(() => {
      nav.dispatchEvent(zoomWheel);
    });
    expect(zoomWheel.defaultPrevented).toBe(false);
    expect(currentScrollLeft).toBe(0);

    // Unmodified vertical wheel translates to horizontal scroll
    const wheelEvent = new WheelEvent('wheel', { deltaY: 32, deltaX: 0, cancelable: true });
    act(() => {
      nav.dispatchEvent(wheelEvent);
    });
    expect(wheelEvent.defaultPrevented).toBe(true);
    expect(currentScrollLeft).toBe(32);
    expect(nav.classList.contains('can-scroll-left')).toBe(true);
    expect(nav.classList.contains('can-scroll-right')).toBe(true);

    vi.unstubAllGlobals();
  });
});

describe('MobileDrawerHeader', () => {
  it('reaches Home from the list and always offers Close', () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    const root = createRoot(container);
    const onHome = vi.fn();
    const props = makeDockProps({ onHome });
    act(() =>
      root.render(
        <I18nProvider>
          <MobileDrawerHeader {...props} />
        </I18nProvider>,
      ),
    );
    act(() => container.querySelector<HTMLElement>('[aria-label="Home"]')!.click());
    expect(onHome).toHaveBeenCalledOnce();
    act(() => container.querySelector<HTMLElement>('.nara-mobile-drawer-close')!.click());
    expect(props.onCloseDrawer).toHaveBeenCalledOnce();
    act(() => root.unmount());
  });
});
