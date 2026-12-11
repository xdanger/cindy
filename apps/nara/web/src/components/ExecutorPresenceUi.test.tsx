// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, type ReactNode } from 'react';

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
import {
  ExecutorPresenceContext,
  INITIAL_PRESENCE_CHECK,
  notePresence,
  resolveExecutorPresence,
  type PresenceCheck,
} from '../executorPresence';
import { EMPTY_STREAMING } from '../streamingReconcile';
import { DEFAULT_THREAD_FILTERS } from '../threadFilters';
import type { BuddyProfile, UnifiedThread } from '../types';
import { BuddySidebar } from './BuddySidebar';
import { ThreadSidebar } from './ThreadSidebar';
import { ThreadView } from './ThreadView';

const THREAD: UnifiedThread = {
  id: 'dev-1::sess-1',
  sessionId: 'sess-1',
  executorId: 'dev-1',
  executorName: 'Laptop',
  executorOnline: false,
  title: 'Cached task',
  preview: null,
  workingDir: '/work/cindy',
  projectDir: '/work/cindy',
  projectName: 'cindy',
  agentKind: 'cc',
  model: 'opus',
  status: 'active',
  pinned: false,
  running: false,
  needsYou: false,
  waitingOn: 'none',
  pendingInteractionCount: 0,
  createdAt: 1_000,
  updatedAt: 2_000,
};

const BUDDY: BuddyProfile = {
  id: 'dev-1::bot-1',
  botId: 'bot-1',
  executorId: 'dev-1',
  executorName: 'Laptop',
  executorOnline: false,
  name: 'Ada',
  description: null,
  avatar: null,
  canonicalThreadId: 'dev-1::main',
  canonicalSessionId: 'main',
  sessionIds: ['main'],
  running: false,
  needsYou: false,
  lastActivityAt: 1_000,
} as unknown as BuddyProfile;

const OFFLINE = notePresence(INITIAL_PRESENCE_CHECK, 'dev-1', false);

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(check: PresenceCheck, node: ReactNode) {
  act(() => {
    root.render(
      <I18nProvider initialLocale="en">
        <ExecutorPresenceContext.Provider
          value={(id, online) => resolveExecutorPresence(check, id, online)}
        >
          {node}
        </ExecutorPresenceContext.Provider>
      </I18nProvider>,
    );
  });
}

function threadView(thread: UnifiedThread = THREAD) {
  return (
    <ThreadView
      activeThread={thread}
      featureTabs={[]}
      activeTabId="chat"
      messages={[]}
      streaming={EMPTY_STREAMING}
      pendingInteractions={[]}
      inTurn={false}
      loadingMessages={false}
      shortcuts={{ sendMessage: 'Enter', closeTab: 'Mod+W' }}
      onSelectTab={() => undefined}
      onCloseTab={() => undefined}
      onSend={async () => undefined}
      onAbort={async () => undefined}
      onResolveInteraction={async () => undefined}
      onArchiveToggle={async () => undefined}
    />
  );
}

function threadSidebar({ isMobile = true }: { isMobile?: boolean } = {}) {
  return (
    <ThreadSidebar
      threads={[THREAD]}
      selectedThreadId={null}
      statusMode="active"
      filter="all"
      filters={DEFAULT_THREAD_FILTERS}
      searchOpen={false}
      searchQuery=""
      initialLoading={false}
      canCreateThread={false}
      hasMoreOlder={false}
      shortcuts={{ toggleSidebar: '⌘B', searchThreads: '⌘⇧K', newThread: '⌘⇧O' }}
      isMobile={isMobile}
      onToggleSidebar={() => undefined}
      onToggleSearch={() => undefined}
      onCloseSearch={() => undefined}
      onSearchChange={() => undefined}
      onFilterChange={() => undefined}
      onFiltersChange={() => undefined}
      onStatusModeChange={() => undefined}
      onShowOlder={() => undefined}
      onNewThread={() => undefined}
      onSelectThread={() => undefined}
    />
  );
}

function buddySidebar() {
  return (
    <BuddySidebar
      buddies={[BUDDY]}
      threads={[{ ...THREAD, id: 'dev-1::main', isBuddyThread: true }]}
      activeBuddyId={null}
      toggleSidebarShortcut="⌘B"
      onToggleSidebar={() => undefined}
      onSelectBuddy={() => undefined}
    />
  );
}

const composer = () => container.querySelector('[role="textbox"]');

describe('executor presence before the first device snapshot', () => {
  it('keeps the composer locked with connecting copy instead of offline copy', () => {
    render(INITIAL_PRESENCE_CHECK, threadView());
    expect(composer()?.getAttribute('aria-label')).toBe('Connecting to Laptop…');
    expect(container.textContent).not.toContain('offline');
    expect(composer()?.getAttribute('aria-disabled')).toBe('true');
    expect(container.querySelector('.nara-device-trigger .nara-dot')?.className).toContain('pulsing');

    render(OFFLINE, threadView());
    expect(composer()?.getAttribute('aria-label')).toBe('Laptop is offline (read-only)');
    expect(container.querySelector('.nara-device-trigger .nara-dot')?.className).not.toContain('pulsing');
  });

  it('keeps offline copy for an Orca worker its lead reports unreachable', () => {
    const listedOnline = notePresence(INITIAL_PRESENCE_CHECK, 'dev-1', true);
    render(listedOnline, threadView({ ...THREAD, orcaWorkerState: 'unreachable' }));
    expect(composer()?.getAttribute('aria-label')).toBe('Laptop is offline (read-only)');
  });

  it('does not grey sidebar rows or add offline tooltips while checking', () => {
    render(INITIAL_PRESENCE_CHECK, threadSidebar());
    const row = container.querySelector<HTMLElement>('.nara-thread-row');
    expect(container.querySelector('.nara-thread-icon-wrap.offline')).toBeNull();
    expect(row?.title).toBe('Cached task');

    render(OFFLINE, threadSidebar());
    expect(container.querySelector('.nara-thread-icon-wrap.offline')).not.toBeNull();
    expect(container.querySelector<HTMLElement>('.nara-thread-row')?.title).toContain('offline');
  });

  it('keeps the desktop hover card free of offline wording while checking', () => {
    vi.useFakeTimers();
    try {
      const hover = () => {
        const wrap = container.querySelector<HTMLElement>('.nara-thread-row-wrap')!;
        act(() => {
          wrap.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
        });
        act(() => {
          vi.advanceTimersByTime(1_000);
        });
        return document.body.querySelector('.nara-thread-hover-card');
      };
      render(INITIAL_PRESENCE_CHECK, threadSidebar({ isMobile: false }));
      const card = hover();
      expect(card?.textContent).toContain('Laptop');
      expect(card?.querySelector('.nara-thread-hover-offline')).toBeNull();

      render(OFFLINE, threadSidebar({ isMobile: false }));
      expect(hover()?.querySelector('.nara-thread-hover-offline')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pulses the buddy device dot while checking and leaves it plain once offline is confirmed', () => {
    render(INITIAL_PRESENCE_CHECK, buddySidebar());
    expect(container.querySelector('.nara-buddy-row-device .nara-dot')?.className).toContain('pulsing');
    expect(container.querySelector('.nara-buddy-row-avatar-wrap.offline')).toBeNull();

    render(OFFLINE, buddySidebar());
    const dot = container.querySelector('.nara-buddy-row-device .nara-dot');
    expect(dot?.className).not.toContain('pulsing');
    expect(dot?.className).not.toContain('online');
    expect(container.querySelector('.nara-buddy-row-avatar-wrap.offline')).not.toBeNull();
  });
});
