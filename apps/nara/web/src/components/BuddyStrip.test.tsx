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
import { ThreadSidebar } from './ThreadSidebar';
import { DEFAULT_THREAD_FILTERS } from '../threadFilters';
import { BuddyStrip } from './BuddyStrip';

function makeBuddy(overrides: Partial<BuddyProfile> = {}): BuddyProfile {
  return {
    id: 'exec-1::bot-1',
    botId: 'bot-1',
    executorId: 'exec-1',
    executorName: 'Studio Mac',
    executorOnline: true,
    name: 'Cindy',
    description: 'Personal AI Buddy',
    avatar: 'cindy://avatar/preset/cindy',
    avatarColor: 'violet',
    status: 'active',
    canonicalSessionId: 'sess-1',
    canonicalThreadId: 'exec-1::sess-1',
    sessionIds: ['sess-1'],
    lastActivityAt: 1000,
    running: false,
    needsYou: false,
    ...overrides,
  };
}

function makeThread(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: 'exec-1::sess-1',
    sessionId: 'sess-1',
    executorId: 'exec-1',
    executorName: 'Studio Mac',
    executorOnline: true,
    title: 'Cindy',
    preview: 'Latest briefing ready',
    workingDir: null,
    projectDir: null,
    projectName: null,
    companionId: 'bot-1',
    companionRole: 'canonical',
    isBuddyThread: true,
    agentKind: 'claude-code',
    model: 'claude-opus-5-5',
    source: 'bot',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makeDispatchedTask(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return makeThread({
    companionId: null,
    companionRole: null,
    isBuddyThread: false,
    source: 'desktop',
    preview: null,
    ...overrides,
  });
}

describe('BuddyStrip', () => {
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

  it('keeps both creation options and moves focus to the available action', () => {
    const open = vi.fn();
    act(() => root.render(
      <I18nProvider>
        <BuddyStrip
          buddies={[]}
          tasks={new Map()}
          threads={[]}
          activeBuddyId={null}
          isMobile={false}
          query=""
          creation={{ buddy: true, group: false, open }}
          onSelectBuddy={vi.fn()}
        />
      </I18nProvider>,
    ));
    const trigger = container.querySelector<HTMLButtonElement>('.nara-create-trigger')!;
    expect(trigger.tabIndex).toBe(0);
    act(() => trigger.click());
    const options = document.querySelectorAll<HTMLButtonElement>('[role=menuitem]');
    expect(Array.from(options, (e) => e.textContent)).toEqual(['New buddy', 'New group chat']);
    expect(options[1]!.disabled).toBe(true);
    expect(document.activeElement).toBe(options[0]);
    act(() => options[0]!.click());
    expect(open).toHaveBeenCalledWith('buddy');
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector('[role=menu]')).toBeNull();
  });

  it('keeps pinned buddies first, selects one tab stop and searches previews without removing the strip', () => {
    const first = makeBuddy({ pinnedAt: 1, needsYou: true, running: true });
    const other = makeBuddy({
      id: 'runner::bot',
      name: 'Clara',
      lastActivityAt: 5000,
      lastMessagePreview: 'Migrated checklist ready',
    });
    const select = vi.fn(),
      settings = vi.fn();
    const show = (query: string) =>
      act(() =>
        root.render(
          <I18nProvider>
            <BuddyStrip
              buddies={[other, first]}
              tasks={new Map()}
              threads={[makeThread()]}
              activeBuddyId={other.id}
              isMobile={false}
              query={query}
              onSelectBuddy={select}
              onOpenBuddySettings={settings}
            />
          </I18nProvider>,
        ),
      );
    show('');
    const buttons = container.querySelectorAll('button');
    expect(buttons[0]?.textContent).toBe('Cindy');
    expect(buttons[0]?.classList.contains('needs')).toBe(true);
    expect(buttons[0]?.classList.contains('running')).toBe(true);
    expect(buttons[1]?.getAttribute('aria-current')).toBe('page');
    expect(container.querySelectorAll('button[tabindex="0"]')).toHaveLength(1);
    act(() => buttons[1]!.click());
    expect(select).toHaveBeenCalledWith(other);
    act(() => {
      buttons[0]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    });
    act(() => document.querySelectorAll<HTMLButtonElement>('[role=menuitem]')[2]!.click());
    expect(settings).toHaveBeenCalledWith(first, first.executorId);
    show('checklist');
    expect(container.textContent).toBe('Clara');
    show('absent');
    expect(container.querySelector('[data-owns-horizontal-swipe]')).not.toBeNull();
    expect(container.querySelectorAll('button')).toHaveLength(0);
  });
  it('keeps focus on the keyboard target and separates showing tasks from opening chat', () => {
    const first = makeBuddy({ pinnedAt: 1 });
    const second = makeBuddy({ id: 'dev::clara', name: 'Clara' });
    const show = vi.fn(),
      select = vi.fn();
    act(() =>
      root.render(
        <I18nProvider>
          <BuddyStrip
            buddies={[first, second]}
            tasks={new Map()}
            threads={[]}
            activeBuddyId={first.id}
            query=""
            isMobile
            onSelectBuddy={select}
            onShowTasks={show}
          />
        </I18nProvider>,
      ),
    );
    const [start, end] = container.querySelectorAll('button');
    start!.scrollIntoView = vi.fn();
    end!.scrollIntoView = vi.fn();
    act(() => {
      start!.focus();
      start!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(document.activeElement).toBe(end);
    expect(end!.scrollIntoView).toHaveBeenCalled();
    expect(start!.scrollIntoView).not.toHaveBeenCalled();
    act(() => {
      end!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    });
    const items = document.querySelectorAll<HTMLButtonElement>('[role=menuitem]');
    const press = (key: string) =>
      act(() => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        );
      });
    expect(document.activeElement).toBe(items[0]);
    press('ArrowUp');
    expect(document.activeElement).toBe(items[2]);
    press('ArrowDown');
    expect(document.activeElement).toBe(items[0]);
    press('End');
    expect(document.activeElement).toBe(items[2]);
    press('Home');
    expect(document.activeElement).toBe(items[0]);
    press('Escape');
    expect(document.querySelector('[role=menu]')).toBeNull();
    expect(document.activeElement).toBe(end);
    act(() => {
      end!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    });
    press('ArrowDown');
    act(() => (document.activeElement as HTMLButtonElement).click());
    expect(show).toHaveBeenCalledWith(second);
    expect(select).not.toHaveBeenCalled();
  });

  it('renders buddy tasks as standard rows, preserving owner URLs, selection and the all-threads exit', () => {
    const buddy = makeBuddy();
    const threads = [1, 2, 3, 4].map((index) =>
      makeDispatchedTask({ id: 'exec-1::task-' + index, title: 'Task ' + index }),
    );
    const clear = vi.fn();
    act(() =>
      root.render(
        <I18nProvider>
          <ThreadSidebar
            threads={threads}
            selectedThreadId={threads[3]!.id}
            scopedBuddy={buddy}
            onClearBuddy={clear}
            filters={DEFAULT_THREAD_FILTERS}
            statusMode="active"
            filter="all"
            searchQuery=""
            searchOpen={false}
            shortcuts={{ newThread: 'N', searchThreads: 'S', toggleSidebar: 'B' }}
            initialLoading={false}
            canCreateThread={true}
            hasMoreOlder={false}
            onSelectThread={vi.fn()}
            onFilterChange={vi.fn()}
            onFiltersChange={vi.fn()}
            onToggleSidebar={vi.fn()}
            onToggleSearch={vi.fn()}
            onCloseSearch={vi.fn()}
            onSearchChange={vi.fn()}
            onStatusModeChange={vi.fn()}
            onShowOlder={vi.fn()}
            onNewThread={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    expect(container.querySelectorAll('a.nara-thread-row')).toHaveLength(4);
    expect(container.querySelector('a.nara-thread-row.active')?.getAttribute('href')).toContain(
      '/buddies/exec-1/bot-1/threads/exec-1/task-4',
    );
    const chip = container.querySelector<HTMLButtonElement>('button[aria-label="All threads"]')!;
    expect(chip.textContent).toContain('4');
    act(() => chip.click());
    expect(clear).toHaveBeenCalledOnce();
  });
});
