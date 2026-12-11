// @vitest-environment jsdom
import { act } from 'react';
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
import type { BuddyProfile, UnifiedThread } from '../types';
import { BuddySidebar } from './BuddySidebar';

const buddy: BuddyProfile = {
  id: 'dev-a::clara',
  botId: 'clara',
  executorId: 'dev-a',
  executorName: 'Studio',
  executorOnline: true,
  name: 'Clara',
  description: 'Ops',
  avatar: null,
  avatarColor: null,
  status: 'active',
  canonicalSessionId: 's-main',
  canonicalThreadId: 'dev-a::s-main',
  sessionIds: ['s-main', 's-idle', 's-unread', 's-running', 's-awaiting', 's-offline'],
  lastActivityAt: 1_000,
  running: false,
  needsYou: false,
};

function makeThread(overrides: Partial<UnifiedThread> & { id: string; title: string }): UnifiedThread {
  return {
    sessionId: overrides.id.split('::')[1] ?? overrides.id,
    executorId: 'dev-a',
    executorName: 'Studio',
    executorOnline: true,
    preview: null,
    workingDir: null,
    projectDir: null,
    projectName: null,
    isBuddyThread: true,
    companionId: 'clara',
    agentKind: 'claude-code',
    model: null,
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

describe('BuddySidebar', () => {
  let container: HTMLDivElement;
  let root: Root;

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

  it('orders active tasks by priority below main chat and exposes focusable quick-archive actions', () => {
    const onArchiveToggleThread = vi.fn();
    const threads = [
      makeThread({ id: 'dev-a::s-idle', title: 'Idle task', updatedAt: 900 }),
      makeThread({ id: 'dev-a::s-offline', title: 'Offline task', executorOnline: false, updatedAt: 800 }),
      makeThread({ id: 'dev-a::s-unread', title: 'Unread done', unreadAttention: true, updatedAt: 400 }),
      makeThread({ id: 'dev-a::s-running', title: 'Running task', running: true, updatedAt: 300 }),
      makeThread({ id: 'dev-a::s-awaiting', title: 'Awaiting task', needsYou: true, updatedAt: 200 }),
      makeThread({ id: 'dev-a::s-main', title: 'Main', updatedAt: 100 }),
    ];

    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddy={buddy}
            threads={threads}
            selectedThreadId="dev-a::s-main"
            toggleSidebarShortcut="Cmd+B"
            onToggleSidebar={vi.fn()}
            onSelectThread={vi.fn()}
            onArchiveToggleThread={onArchiveToggleThread}
          />
        </I18nProvider>,
      );
    });

    const wraps = [...container.querySelectorAll<HTMLElement>('.nara-thread-row-wrap')];
    expect(wraps.map((w) => w.querySelector('.nara-thread-title')?.textContent)).toEqual([
      'Clara · Main chat',
      'Awaiting task',
      'Running task',
      'Unread done',
      'Idle task',
      'Offline task',
    ]);

    const actions = wraps.map((w) => w.querySelector<HTMLButtonElement>('button.nara-thread-row-action'));
    expect(actions[0]).toBeNull();
    expect(actions[1]?.disabled).toBe(false);
    expect(actions[1]?.tabIndex).toBe(0);
    expect(actions[1]?.getAttribute('title')).toBe('Archive');
    expect(actions[2]?.disabled).toBe(true);
    expect(actions[4]?.disabled).toBe(false);
    expect(actions[5]).toBeNull();

    act(() => {
      actions[4]!.click();
    });
    expect(onArchiveToggleThread).toHaveBeenCalledTimes(1);
    expect(onArchiveToggleThread).toHaveBeenCalledWith(threads[0]);

    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddy={buddy}
            threads={threads}
            selectedThreadId="dev-a::s-main"
            toggleSidebarShortcut="Cmd+B"
            isMobile
            onToggleSidebar={vi.fn()}
            onSelectThread={vi.fn()}
            onArchiveToggleThread={onArchiveToggleThread}
          />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('button.nara-thread-row-action')).toBeNull();
  });

  it('omits quick-archive actions for every host main chat of a merged built-in buddy', () => {
    const mergedCindy: BuddyProfile = {
      ...buddy,
      id: 'buddy:cindy',
      botId: 'cindy-default',
      templateId: 'cindy',
      name: 'Cindy',
      canonicalSessionId: 's-a',
      canonicalThreadId: 'dev-a::s-a',
      canonicalThreadIds: ['dev-a::s-a', 'dev-b::s-b'],
      sessionIds: ['s-a', 's-b', 's-task'],
      memberKeys: [
        { executorId: 'dev-a', botId: 'cindy-default' },
        { executorId: 'dev-b', botId: 'cindy-default' },
      ],
    };
    const threads = [
      makeThread({ id: 'dev-a::s-a', executorId: 'dev-a', companionId: 'cindy-default', title: 'Main A', updatedAt: 300 }),
      makeThread({ id: 'dev-b::s-b', executorId: 'dev-b', companionId: 'cindy-default', title: 'Main B', updatedAt: 200 }),
      makeThread({ id: 'dev-a::s-task', executorId: 'dev-a', companionId: 'cindy-default', title: 'Task', updatedAt: 100 }),
    ];
    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddy={mergedCindy}
            threads={threads}
            selectedThreadId="dev-a::s-a"
            toggleSidebarShortcut="Cmd+B"
            onToggleSidebar={vi.fn()}
            onSelectThread={vi.fn()}
            onArchiveToggleThread={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    const actions = [...container.querySelectorAll<HTMLElement>('.nara-thread-row-wrap')].map((w) =>
      w.querySelector('button.nara-thread-row-action'),
    );
    expect(actions[0]).toBeNull();
    expect(actions[1]).toBeNull();
    expect(actions[2]).not.toBeNull();
  });
});
