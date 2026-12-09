// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage: Storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
});

import { api } from '../api';
import { I18nProvider } from '../i18n';
import { EMPTY_STREAMING } from '../streamingReconcile';
import { clearThreadScrollStore, getThreadScrollSnapshot } from '../threadScrollStore';
import type { RawMessage, UnifiedThread } from '../types';
import { ThreadView } from './ThreadView';

function installJsdomPolyfills(): void {
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () =>
      ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
  }
  if (!Element.prototype.getClientRects) {
    Element.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
  }
  HTMLElement.prototype.scrollIntoView = () => {};
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
}

function makeThread(id: string, sessionId: string): UnifiedThread {
  return {
    id,
    sessionId,
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: `Thread ${sessionId}`,
    preview: null,
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'codex',
    model: 'gpt-5',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
  };
}

function makeMessages(prefix: string, count: number, startIndex = 1): RawMessage[] {
  return Array.from({ length: count }, (_, idx) => {
    const n = startIndex + idx;
    return {
      id: `${prefix}-${n}`,
      clientId: `${prefix}-${n}`,
      role: n % 2 === 1 ? 'user' : 'assistant',
      content: `Message ${prefix} #${n}`,
      createdAt: n * 1_000,
    };
  });
}

function mockRect(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    left: 0,
    right: 600,
    width: 600,
    height,
    x: 0,
    y: top,
    toJSON() {},
  } as DOMRect;
}

const SHORTCUTS = { sendMessage: '⌘↩', closeTab: '⌘W' };
const noop = () => undefined;
const noopAsync = async () => undefined;

describe('ThreadView per-thread scroll position preservation', () => {
  let container: HTMLDivElement;
  let root: Root;

  const threadInit = makeThread('dev-1::s-init', 's-init');
  const threadA = makeThread('dev-1::s-a', 's-a');
  const threadB = makeThread('dev-1::s-b', 's-b');
  const messagesA = makeMessages('a', 12);
  const messagesB = makeMessages('b', 10);

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    installJsdomPolyfills();
    localStorage.clear();
    sessionStorage.clear();
    clearThreadScrollStore();
    window.history.replaceState(null, '', '/');
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        agents: [{ id: 'codex', name: 'Codex' }],
        providers: [],
        workdirs: ['/work/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'listSlashCommands').mockResolvedValue({ commands: [] });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    sessionStorage.clear();
    clearThreadScrollStore();
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
  });

  function installScrollerGeometry(el: HTMLDivElement, rowHeight = 200, clientHeight = 500): {
    getScrollTop: () => number;
    setScrollTop: (value: number) => void;
    setVisible: (visible: boolean) => void;
  } {
    let scrollTop = 0;
    let visible = true;
    const getRowNodes = () => [...el.querySelectorAll<HTMLElement>('[data-transcript-key]')];
    const getScrollHeight = () => (visible ? getRowNodes().length * rowHeight : 0);
    const getClientHeight = () => (visible ? clientHeight : 0);

    Object.defineProperty(el, 'clientHeight', {
      configurable: true,
      get: getClientHeight,
    });
    Object.defineProperty(el, 'scrollHeight', {
      configurable: true,
      get: getScrollHeight,
    });
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        const maxTop = Math.max(0, getScrollHeight() - getClientHeight());
        scrollTop = Math.max(0, Math.min(value, maxTop));
      },
    });
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this === el) return mockRect(0, getClientHeight());
      if (this.dataset?.transcriptKey && el.contains(this)) {
        const idx = getRowNodes().indexOf(this);
        if (idx >= 0) {
          return visible ? mockRect(idx * rowHeight - scrollTop, rowHeight) : mockRect(0, 0);
        }
      }
      return origGetRect.call(this);
    });

    return {
      getScrollTop: () => scrollTop,
      setScrollTop: (value: number) => {
        el.scrollTop = value;
      },
      setVisible: (nextVisible: boolean) => {
        visible = nextVisible;
        if (!nextVisible) scrollTop = 0;
      },
    };
  }

  function mountWithGeometry(): {
    el: HTMLDivElement;
    geo: ReturnType<typeof installScrollerGeometry>;
  } {
    renderView({ thread: threadInit, messages: [], loadingMessages: true, historyFresh: false });
    const el = container.querySelector<HTMLDivElement>('.nara-thread-scroll')!;
    const geo = installScrollerGeometry(el);
    return { el, geo };
  }

  function renderView(opts: {
    thread: UnifiedThread;
    messages: RawMessage[];
    loadingMessages?: boolean;
    historyFresh?: boolean;
    activeTabId?: string;
    covered?: boolean;
    hasMoreOlder?: boolean;
    canLoadOlderRemote?: boolean;
    onLoadOlder?: (opts?: { beforeApply?: () => void }) => Promise<{
      loadedCount: number;
      hasMoreOlder: boolean;
      cacheExhaustedOffline?: boolean;
    }>;
  }) {
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope="user-1"
            featureTabs={[{ id: 'files', kind: 'files' }]}
            activeTabId={opts.activeTabId ?? 'chat'}
            activeThread={opts.thread}
            messages={opts.messages}
            streaming={EMPTY_STREAMING}
            pendingInteractions={[]}
            inputProjection={null}
            inTurn={false}
            loadingMessages={opts.loadingMessages ?? false}
            historyFresh={opts.historyFresh ?? true}
            covered={opts.covered ?? false}
            hasMoreOlder={opts.hasMoreOlder ?? false}
            canLoadOlderRemote={opts.canLoadOlderRemote ?? true}
            onLoadOlder={opts.onLoadOlder}
            shortcuts={SHORTCUTS}
            onSelectTab={noop}
            onCloseTab={noop}
            onSend={noopAsync}
            onAbort={noopAsync}
            onArchiveToggle={noopAsync}
            onResolveInteraction={noopAsync}
            modelSwitchIntent={null}
          />
        </I18nProvider>,
      );
    });
  }

  it('jumps unseen threads to bottom and restores scrolled-up position when switching back', () => {
    const { el, geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: messagesB });
    expect(geo.getScrollTop()).toBe(1500);

    geo.setScrollTop(360);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });

    renderView({ thread: threadA, messages: messagesA });
    expect(geo.getScrollTop()).toBe(1900);

    geo.setScrollTop(240);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });

    renderView({ thread: threadB, messages: messagesB });
    expect(geo.getScrollTop()).toBe(360);
    expect(container.querySelector('.nara-scroll-bottom-btn')).not.toBeNull();

    renderView({ thread: threadA, messages: messagesA });
    expect(geo.getScrollTop()).toBe(240);
    expect(container.querySelector('.nara-scroll-bottom-btn')).not.toBeNull();
  });

  it('preserves scrollTop = 0 at the top of a thread instead of jumping to bottom', () => {
    const { el, geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: messagesB });
    expect(geo.getScrollTop()).toBe(1500);

    geo.setScrollTop(0);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });

    renderView({ thread: threadA, messages: messagesA });
    renderView({ thread: threadB, messages: messagesB });
    expect(geo.getScrollTop()).toBe(0);
    expect(container.querySelector('.nara-scroll-bottom-btn')).not.toBeNull();
  });

  it('keeps the previously viewed position when new messages arrive while away and on fresh reload', () => {
    const { geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: messagesB });
    expect(geo.getScrollTop()).toBe(1500);

    renderView({ thread: threadA, messages: messagesA });
    expect(geo.getScrollTop()).toBe(1900);

    const messagesBWithNew = [...messagesB, ...makeMessages('b', 4, 11)];
    renderView({ thread: threadB, messages: messagesB, historyFresh: false });
    expect(geo.getScrollTop()).toBe(1500);

    renderView({ thread: threadB, messages: messagesBWithNew, historyFresh: true });
    expect(geo.getScrollTop()).toBe(1500);
    expect(container.querySelector('.nara-scroll-bottom-btn')).not.toBeNull();
  });

  it('waits for async message hydration to restore and does not corrupt state if left mid-load', () => {
    const { el, geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: messagesB });
    geo.setScrollTop(420);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });

    renderView({ thread: threadA, messages: messagesA });

    renderView({ thread: threadB, messages: [], loadingMessages: true, historyFresh: false });
    renderView({ thread: threadA, messages: messagesA });
    expect(getThreadScrollSnapshot('user-1', threadB.id)?.scrollTop).toBe(420);

    renderView({ thread: threadB, messages: [], loadingMessages: true, historyFresh: false });
    renderView({ thread: threadB, messages: messagesB, loadingMessages: false, historyFresh: true });
    expect(geo.getScrollTop()).toBe(420);
  });

  it('keeps an unseen thread unseen if the user switches away before messages finish loading', () => {
    const { geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: [], loadingMessages: true, historyFresh: false });
    renderView({ thread: threadA, messages: messagesA });
    expect(getThreadScrollSnapshot('user-1', threadB.id)).toBeNull();

    renderView({ thread: threadB, messages: messagesB, loadingMessages: false, historyFresh: true });
    expect(geo.getScrollTop()).toBe(1500);
  });

  it('restores scroll position across chat-to-feature-tab hide and across full unmount/remount', () => {
    const { el, geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: messagesB });
    geo.setScrollTop(510);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });

    renderView({ thread: threadB, messages: messagesB, activeTabId: 'files' });
    geo.setVisible(false);

    geo.setVisible(true);
    renderView({ thread: threadB, messages: messagesB, activeTabId: 'chat' });
    expect(geo.getScrollTop()).toBe(510);

    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    renderView({ thread: threadB, messages: [], loadingMessages: true, historyFresh: false });
    const remountedEl = container.querySelector<HTMLDivElement>('.nara-thread-scroll')!;
    const remountedGeo = installScrollerGeometry(remountedEl);
    renderView({ thread: threadB, messages: messagesB, loadingMessages: false, historyFresh: true });
    expect(remountedGeo.getScrollTop()).toBe(510);
  });

  it('loads older cached pages when returning to a saved anchor above the initial tail window', async () => {
    const olderPage = makeMessages('b', 6, 1);
    const tailPage = makeMessages('b', 8, 7);
    let currentMessages = [...olderPage, ...tailPage];

    const { el, geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: currentMessages });
    geo.setScrollTop(450);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });

    renderView({ thread: threadA, messages: messagesA });

    currentMessages = tailPage;
    let loadCalls = 0;
    const onLoadOlder = vi.fn(async () => {
      loadCalls += 1;
      currentMessages = [...olderPage, ...tailPage];
      renderView({
        thread: threadB,
        messages: currentMessages,
        hasMoreOlder: false,
        onLoadOlder,
      });
      return { loadedCount: olderPage.length, hasMoreOlder: false };
    });

    renderView({
      thread: threadB,
      messages: tailPage,
      hasMoreOlder: true,
      onLoadOlder,
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(loadCalls).toBe(1);
    expect(geo.getScrollTop()).toBe(450);
  });

  it('lets manual user scroll cancel a pending historyFresh restore without snapping back', () => {
    const { el, geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: messagesB });
    geo.setScrollTop(600);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });

    renderView({ thread: threadA, messages: messagesA });

    renderView({ thread: threadB, messages: messagesB, historyFresh: false });
    expect(geo.getScrollTop()).toBe(600);

    geo.setScrollTop(120);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });

    renderView({ thread: threadB, messages: messagesB, historyFresh: true });
    expect(geo.getScrollTop()).toBe(120);
  });

  it('gives #msg= hash navigation precedence over saved scroll position', () => {
    const scrollIntoViewSpy = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    const { el, geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: messagesB });
    geo.setScrollTop(400);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });

    renderView({ thread: threadA, messages: messagesA });

    window.history.replaceState(null, '', '/threads/dev-1/s-b#msg=b-2');
    renderView({ thread: threadB, messages: messagesB });
    expect(scrollIntoViewSpy).toHaveBeenCalled();
  });

  it('does not overwrite original anchors with a provisional stale-cache fallback', () => {
    const { el, geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: messagesB });
    geo.setScrollTop(400);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });

    renderView({ thread: threadA, messages: messagesA });
    const original = getThreadScrollSnapshot('user-1', threadB.id);
    expect(original?.visibleAnchors.map((a) => a.key)).toContain('b-3');

    const staleDifferentMessages = makeMessages('stale', 2);
    renderView({
      thread: threadB,
      messages: staleDifferentMessages,
      historyFresh: false,
      hasMoreOlder: false,
    });
    renderView({ thread: threadA, messages: messagesA });
    expect(getThreadScrollSnapshot('user-1', threadB.id)).toEqual(original);
  });

  it('cancels an in-flight older-page restore when the user scrolls manually and anchors the prepended page', async () => {
    const olderPage = makeMessages('b', 6, 1);
    const tailPage = makeMessages('b', 8, 7);
    const { el, geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: [...olderPage, ...tailPage] });
    geo.setScrollTop(450);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });

    renderView({ thread: threadA, messages: messagesA });

    let beforeApplyCb: (() => void) | undefined;
    let resolveOlder!: (v: { loadedCount: number; hasMoreOlder: boolean }) => void;
    const onLoadOlder = vi.fn(
      (opts?: { beforeApply?: () => void }) =>
        new Promise<{ loadedCount: number; hasMoreOlder: boolean }>((resolve) => {
          beforeApplyCb = opts?.beforeApply;
          resolveOlder = resolve;
        }),
    );

    renderView({
      thread: threadB,
      messages: tailPage,
      hasMoreOlder: true,
      onLoadOlder,
    });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    geo.setScrollTop(900);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });

    const nodeBeforePrepend = el.querySelector<HTMLElement>('[data-transcript-key="b-12"]')!;
    const offsetBeforePrepend = nodeBeforePrepend.getBoundingClientRect().top;

    beforeApplyCb?.();
    renderView({
      thread: threadB,
      messages: [...olderPage, ...tailPage],
      hasMoreOlder: false,
      onLoadOlder,
    });
    await act(async () => {
      resolveOlder({ loadedCount: olderPage.length, hasMoreOlder: false });
      await Promise.resolve();
    });

    const nodeAfterPrepend = el.querySelector<HTMLElement>('[data-transcript-key="b-12"]')!;
    expect(nodeAfterPrepend.getBoundingClientRect().top).toBe(offsetBeforePrepend);
    expect(geo.getScrollTop()).toBe(2100);
  });

  it('scopes older-page completions to the restore attempt that started them', async () => {
    const olderPage = makeMessages('b', 6, 1);
    const tailPage = makeMessages('b', 8, 7);
    const { el, geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: [...olderPage, ...tailPage] });
    geo.setScrollTop(450);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });
    renderView({ thread: threadA, messages: messagesA });

    const resolvers: Array<(v: { loadedCount: number; hasMoreOlder: boolean }) => void> = [];
    const onLoadOlder = vi.fn(
      () =>
        new Promise<{ loadedCount: number; hasMoreOlder: boolean }>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    renderView({
      thread: threadB,
      messages: tailPage,
      hasMoreOlder: true,
      onLoadOlder,
    });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    renderView({ thread: threadA, messages: messagesA });
    renderView({
      thread: threadB,
      messages: tailPage,
      hasMoreOlder: true,
      onLoadOlder,
    });
    expect(onLoadOlder).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolvers[0]!({ loadedCount: 0, hasMoreOlder: true });
      await Promise.resolve();
    });

    await act(async () => {
      renderView({
        thread: threadB,
        messages: [...olderPage, ...tailPage],
        hasMoreOlder: false,
        onLoadOlder,
      });
      resolvers[1]!({ loadedCount: olderPage.length, hasMoreOlder: false });
      await Promise.resolve();
    });
    expect(geo.getScrollTop()).toBe(450);
  });

  it('does not let a #msg= hash from thread A cancel thread B restoration', () => {
    const { el, geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: messagesB });
    geo.setScrollTop(380);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });

    window.history.replaceState(null, '', '/threads/dev-1/s-a#msg=a-2');
    renderView({ thread: threadA, messages: messagesA });

    window.history.replaceState(null, '', '/threads/dev-1/s-b');
    renderView({ thread: threadB, messages: [], loadingMessages: true, historyFresh: false });
    renderView({ thread: threadB, messages: messagesB, loadingMessages: false, historyFresh: true });
    expect(geo.getScrollTop()).toBe(380);
  });

  it('preserves detached reading positions within 80px of the bottom without snapping to tail', () => {
    const { el, geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: messagesB });
    expect(geo.getScrollTop()).toBe(1500);

    geo.setScrollTop(1460);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });

    renderView({ thread: threadA, messages: messagesA });
    renderView({ thread: threadB, messages: messagesB });
    expect(geo.getScrollTop()).toBe(1460);
    expect(container.querySelector('.nara-scroll-bottom-btn')).not.toBeNull();

    renderView({ thread: threadB, messages: [...messagesB, ...makeMessages('b', 2, 11)] });
    expect(geo.getScrollTop()).toBe(1460);
    expect(container.querySelector('.nara-scroll-bottom-btn')).not.toBeNull();
  });

  it('retries an offline-exhausted older-page anchor lookup once remote connectivity returns', async () => {
    const olderPage = makeMessages('b', 6, 1);
    const tailPage = makeMessages('b', 8, 7);
    const { el, geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: [...olderPage, ...tailPage] });
    geo.setScrollTop(450);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });
    renderView({ thread: threadA, messages: messagesA });

    let attempt = 0;
    const onLoadOlder = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        return { loadedCount: 0, hasMoreOlder: true, cacheExhaustedOffline: true };
      }
      renderView({
        thread: threadB,
        messages: [...olderPage, ...tailPage],
        hasMoreOlder: false,
        canLoadOlderRemote: true,
        onLoadOlder,
      });
      return { loadedCount: olderPage.length, hasMoreOlder: false };
    });

    renderView({
      thread: threadB,
      messages: tailPage,
      hasMoreOlder: true,
      canLoadOlderRemote: false,
      historyFresh: false,
      onLoadOlder,
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(attempt).toBe(1);

    renderView({
      thread: threadB,
      messages: tailPage,
      hasMoreOlder: true,
      canLoadOlderRemote: true,
      historyFresh: true,
      onLoadOlder,
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(attempt).toBe(2);
    expect(geo.getScrollTop()).toBe(450);
  });

  it('restores the pre-overlay reading anchor when covered closes after new messages arrive', () => {
    const { geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: messagesB });
    expect(geo.getScrollTop()).toBe(1500);

    renderView({ thread: threadB, messages: messagesB, covered: true });
    const withNewMessages = [...messagesB, ...makeMessages('b', 4, 11)];
    renderView({ thread: threadB, messages: withNewMessages, covered: true });
    renderView({ thread: threadB, messages: withNewMessages, covered: false });
    expect(geo.getScrollTop()).toBe(1500);
  });

  it('jumps an unseen thread to bottom when first switching from a feature tab to chat', () => {
    const { geo } = mountWithGeometry();

    geo.setVisible(false);
    renderView({ thread: threadB, messages: messagesB, activeTabId: 'files' });

    geo.setVisible(true);
    renderView({ thread: threadB, messages: messagesB, activeTabId: 'chat' });
    expect(geo.getScrollTop()).toBe(1500);
  });

  it('flushes reading position with anchors to sessionStorage when the document becomes hidden', () => {
    const { el, geo } = mountWithGeometry();

    renderView({ thread: threadB, messages: messagesB });
    geo.setScrollTop(340);
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });

    const prevDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    try {
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
    } finally {
      if (prevDesc) Object.defineProperty(document, 'visibilityState', prevDesc);
      else delete (document as { visibilityState?: string }).visibilityState;
    }

    const raw = sessionStorage.getItem('nara_thread_scroll_v1');
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!) as Record<string, { scrollTop: number; visibleAnchors: Array<{ key: string }> }>;
    const entry = parsed[`user-1\u0000${threadB.id}`];
    expect(entry?.scrollTop).toBe(340);
    expect(entry?.visibleAnchors.length).toBeGreaterThan(0);
  });
});
