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

import { I18nProvider } from '../i18n';
import { DEFAULT_THREAD_FILTERS } from '../threadFilters';
import type { UnifiedThread } from '../types';
import { ThreadSidebar } from './ThreadSidebar';

const ROW_HEIGHT = 40;
const VIEWPORT_HEIGHT = 120;

function makeThread(id: string, project: string, updatedAt: number): UnifiedThread {
  return {
    id,
    sessionId: id,
    title: id,
    executorId: 'mac-1',
    executorName: 'siena',
    executorOnline: true,
    preview: null,
    workingDir: `/work/${project}`,
    projectDir: `/work/${project}`,
    projectName: project,
    agentKind: 'codex',
    model: 'gpt-5',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1_000,
    updatedAt,
  };
}

const initialThreads = [
  makeThread('a1', 'alpha', 9_000),
  makeThread('b1', 'beta', 8_000),
  makeThread('b2', 'beta', 7_000),
  makeThread('g1', 'gamma', 6_000),
  makeThread('g2', 'gamma', 5_000),
  makeThread('d1', 'delta', 4_000),
  makeThread('d2', 'delta', 3_000),
];

describe('ThreadSidebar scroll position across reorders', () => {
  let container: HTMLDivElement;
  let root: Root;
  let scrollTop = 0;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    scrollTop = 0;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: HTMLElement) {
      const list = this.closest<HTMLElement>('.nara-thread-list');
      const rows = list ? [...list.querySelectorAll('[data-scroll-key]')] : [];
      const index = rows.indexOf(this);
      const top = index < 0 ? 0 : index * ROW_HEIGHT - scrollTop;
      const height = index < 0 ? VIEWPORT_HEIGHT : ROW_HEIGHT;
      return { top, bottom: top + height, left: 0, right: 300, width: 300, height, x: 0, y: top, toJSON: () => ({}) };
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  function render(threads: UnifiedThread[]) {
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadSidebar
            threads={threads}
            selectedThreadId={null}
            statusMode="active"
            filter="all"
            filters={{ ...DEFAULT_THREAD_FILTERS, groupByProject: true }}
            searchOpen={false}
            searchQuery=""
            initialLoading={false}
            canCreateThread={true}
            hasMoreOlder={false}
            shortcuts={{ toggleSidebar: '⌘B', searchThreads: '⌘⇧K', newThread: '⌘⇧O' }}
            onSelectThread={() => undefined}
            onToggleSidebar={() => undefined}
            onToggleSearch={() => undefined}
            onCloseSearch={() => undefined}
            onSearchChange={() => undefined}
            onFilterChange={() => undefined}
            onFiltersChange={() => undefined}
            onStatusModeChange={() => undefined}
            onShowOlder={() => undefined}
            onNewThread={() => undefined}
          />
        </I18nProvider>,
      );
    });
  }

  function listElement(): HTMLElement {
    const list = container.querySelector<HTMLElement>('.nara-thread-list')!;
    if (!Object.getOwnPropertyDescriptor(list, 'scrollTop')) {
      Object.defineProperties(list, {
        scrollTop: { get: () => scrollTop, set: (value: number) => void (scrollTop = value), configurable: true },
        clientHeight: { get: () => VIEWPORT_HEIGHT, configurable: true },
        scrollHeight: {
          get: () => list.querySelectorAll('[data-scroll-key]').length * ROW_HEIGHT,
          configurable: true,
        },
      });
    }
    return list;
  }

  function visibleKeys(): string[] {
    const rows = [...listElement().querySelectorAll<HTMLElement>('[data-scroll-key]')];
    return rows
      .filter((row) => {
        const { top } = row.getBoundingClientRect();
        return top >= 0 && top < VIEWPORT_HEIGHT;
      })
      .map((row) => row.dataset.scrollKey!);
  }

  it('keeps the visible rows in place when a project below the viewport is promoted above it', () => {
    render(initialThreads);
    listElement().scrollTop = 3 * ROW_HEIGHT;
    const before = visibleKeys();
    expect(before).toEqual(['t:b1', 't:b2', expect.stringMatching(/^g:project:/)]);

    render(initialThreads.map((th) => (th.id === 'g2' ? { ...th, updatedAt: 10_000 } : th)));

    expect(listElement().scrollTop).toBe(6 * ROW_HEIGHT);
    expect(visibleKeys().slice(0, 2)).toEqual(['t:b1', 't:b2']);
  });

  it('lets new activity arrive at the top when the list is not scrolled', () => {
    render(initialThreads);
    listElement().scrollTop = 0;

    render(initialThreads.map((th) => (th.id === 'g2' ? { ...th, updatedAt: 10_000 } : th)));

    expect(listElement().scrollTop).toBe(0);
    expect(visibleKeys()[1]).toBe('t:g2');
  });

  it('leaves the position alone while the user is scrolling', () => {
    vi.spyOn(performance, 'now').mockReturnValue(50_000);
    render(initialThreads);
    const list = listElement();
    list.scrollTop = 3 * ROW_HEIGHT;
    act(() => {
      list.dispatchEvent(new Event('wheel'));
    });

    render(initialThreads.map((th) => (th.id === 'g2' ? { ...th, updatedAt: 10_000 } : th)));

    expect(list.scrollTop).toBe(3 * ROW_HEIGHT);
  });
});
