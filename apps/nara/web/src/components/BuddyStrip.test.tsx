// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { AppSidebarSwitch } from '../app/AppSidebarSwitch';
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
import type { NaraRoute } from '../router';
import type { BuddyProfile, UnifiedThread } from '../types';
import { ThreadSidebar } from './ThreadSidebar';
import { DEFAULT_THREAD_FILTERS } from '../threadFilters';
import { BuddyStrip } from './BuddyStrip';
import {
  hasNumberTarget,
  listNumberTargets,
  pressNumberTarget,
  resetNumberTargets,
} from '../numberShortcutTargets';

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
    resetNumberTargets();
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
    act(() =>
      root.render(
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
      ),
    );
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

  it('orders by incoming replies alone and applies new replies when the drawer closes', () => {
    const early = makeBuddy({ name: 'Early', lastReplyAt: 10, lastActivityAt: 98000 });
    const later = makeBuddy({ id: 'x::later', name: 'Later', lastReplyAt: 20, lastActivityAt: 25 });
    const legacy = makeBuddy({ id: 'x::legacy', name: 'Unknown', lastActivityAt: 99000 });
    const pinned = makeBuddy({ id: 'x::pin', name: 'Pinned', pinnedAt: 1, lastReplyAt: 7 });
    const newerPin = makeBuddy({ id: 'x::pin2', name: 'Newer pin', pinnedAt: 50, lastReplyAt: 5 });
    const show = (drawerOpen: boolean, lastReplyAt: number) => {
      act(() =>
        root.render(
          <I18nProvider>
            <BuddyStrip
              buddies={[legacy, { ...early, lastReplyAt }, newerPin, pinned, later]}
              tasks={new Map()}
              threads={[makeThread({ updatedAt: 100000 })]}
              activeBuddyId={null}
              isMobile
              drawerOpen={drawerOpen}
              query=""
              onSelectBuddy={vi.fn()}
            />
          </I18nProvider>,
        ),
      );
      return Array.from(container.querySelectorAll('.nara-strip-name'), (el) => el.textContent);
    };
    expect(show(false, 10)).toEqual(['Pinned', 'Newer pin', 'Later', 'Early', 'Unknown']);
    expect(show(true, 30)).toEqual(['Pinned', 'Newer pin', 'Later', 'Early', 'Unknown']);
    expect(show(false, 30)).toEqual(['Pinned', 'Newer pin', 'Early', 'Later', 'Unknown']);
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
    expect(select).toHaveBeenCalledWith(other, 'avatar');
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
    const select = vi.fn();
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
    expect(select).toHaveBeenCalledExactlyOnceWith(second, 'showTasks');
  });

  function setupSidebar(isMobile: boolean, buddy = makeBuddy(), extraThreads: UnifiedThread[] = []) {
    const ordinary = makeDispatchedTask({ id: 'studio::outside', title: 'Ordinary thread' });
    const task = makeDispatchedTask({
      id: 'exec-1::task',
      sessionId: 'task',
      title: 'Assigned task',
      createdBySession: { sessionId: 'sess-1', botId: buddy.botId },
    });
    const openThread = vi.fn();
    const navigate = vi.fn();
    const selectBuddy = vi.fn();
    const setMobileDrawerOpen = vi.fn();
    const props = {
      shared: { setSearchOpen: vi.fn(), setSearchQuery: vi.fn() },
      routing: { navigate, navSection: 'buddy', threadTabsByThread: {} },
      prefs: {
        isMobile,
        setMobileDrawerOpen,
        filters: DEFAULT_THREAD_FILTERS,
        displayShortcuts: {},
      },
      lifecycle: { versionUpdate: {} },
      orca: { sidebarThreads: [ordinary, task] },
      pendingState: { pendingCreationsById: {} },
      session: { selectBuddy, openThread },
      sync: {},
      actions: {},
      syncDiag: {},
      creation: { actions: { buddy: true, group: true, open: vi.fn() }, stages: {} },
      workspaceNavSection: 'buddy',
      activeBuddy: buddy,
      buddies: [buddy],
      buddySidebarThreads: [task],
      threads: [ordinary, task, ...extraThreads],
      nonBuddyThreads: [ordinary, task],
      runners: [],
      onlineRunnerIds: new Set(),
      statusMode: 'active',
      filter: 'all',
      searchQuery: '',
      searchOpen: false,
      mobileAccountTriggerRef: { current: null },
      initials: 'A',
    } as unknown as ComponentProps<typeof AppSidebarSwitch>;
    const render = (
      activeThreadId: string | null,
      route: NaraRoute = { kind: 'buddy', buddyId: buddy.id, threadId: activeThreadId ?? undefined },
      activeThreadTabId = 'chat',
    ) =>
      act(() =>
        root.render(
          <I18nProvider>
            <AppSidebarSwitch
              {...props}
              workspaceNavSection={activeThreadId ? 'buddy' : 'threads'}
              routing={{ ...props.routing, route }}
              activeThreadTabId={activeThreadTabId}
              activeThreadId={activeThreadId}
            />
          </I18nProvider>,
        ),
      );
    const avatar = () => container.querySelector<HTMLButtonElement>('.nara-strip-item')!;
    const exit = () => container.querySelector<HTMLButtonElement>('[data-buddy-exit]');
    return { buddy, ordinary, task, openThread, navigate, selectBuddy, setMobileDrawerOpen, render, avatar, exit };
  }

  it('clears the filter from the fallback conversation when the canonical thread is gone', () => {
    const buddy = makeBuddy({ canonicalThreadId: null, canonicalSessionId: null });
    const fallback = makeThread({ companionRole: null });
    const { render, avatar, exit, selectBuddy, setMobileDrawerOpen } = setupSidebar(true, buddy, [fallback]);
    render(fallback.id);
    expect(exit()).not.toBeNull();
    act(() => avatar().click());
    expect(exit()).toBeNull();
    expect(selectBuddy).not.toHaveBeenCalled();
    expect(setMobileDrawerOpen).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'keeps the filter until a second avatar click in main chat, while chip exit keeps the task (mobile=%s)',
    (isMobile) => {
      const {
        buddy, ordinary, task, openThread, navigate, selectBuddy, setMobileDrawerOpen, render, avatar, exit,
      } = setupSidebar(isMobile);
      const openTask = () => {
        act(() => avatar().click());
        expect(selectBuddy).toHaveBeenCalledExactlyOnceWith(buddy, { openChat: true });
        expect(setMobileDrawerOpen).toHaveBeenCalledTimes(isMobile ? 1 : 0);
        if (isMobile) expect(setMobileDrawerOpen).toHaveBeenCalledWith(false);
        render(buddy.canonicalThreadId);
        expect(avatar().getAttribute('aria-current')).toBe('page');
        expect(exit()).not.toBeNull();
        expect(container.textContent).not.toContain(ordinary.title);
        act(() => container.querySelector<HTMLAnchorElement>('a.nara-thread-row')!.click());
        expect(openThread).toHaveBeenCalledWith(expect.objectContaining({ id: task.id }), 'buddy', {
          buddyId: buddy.id,
        });
        render(task.id);
        expect(container.querySelector('a.nara-thread-row.active')?.textContent).toContain(task.title);
        selectBuddy.mockClear();
        openThread.mockClear();
        setMobileDrawerOpen.mockClear();
      };

      render(null);
      openTask();
      act(() => avatar().click());
      expect(selectBuddy).toHaveBeenCalledExactlyOnceWith(buddy, { openChat: true });
      expect(setMobileDrawerOpen).toHaveBeenCalledTimes(isMobile ? 1 : 0);
      if (isMobile) expect(setMobileDrawerOpen).toHaveBeenCalledWith(false);
      render(buddy.canonicalThreadId);
      expect(exit()).not.toBeNull();
      expect(avatar().getAttribute('aria-current')).toBe('page');
      expect(container.textContent).not.toContain(ordinary.title);
      selectBuddy.mockClear();
      setMobileDrawerOpen.mockClear();
      act(() => avatar().click());
      expect(selectBuddy).not.toHaveBeenCalled();
      expect(openThread).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
      expect(setMobileDrawerOpen).not.toHaveBeenCalled();
      expect(exit()).toBeNull();
      expect(avatar().hasAttribute('aria-current')).toBe(false);
      expect(container.textContent).toContain(ordinary.title);
      expect(container.querySelector('a.nara-thread-row.active')).toBeNull();

      openTask();
      act(() => exit()!.click());
      expect(exit()).toBeNull();
      expect(avatar().hasAttribute('aria-current')).toBe(false);
      expect(container.textContent).toContain(ordinary.title);
      expect(navigate).not.toHaveBeenCalled();
      expect(selectBuddy).not.toHaveBeenCalled();
      expect(openThread).not.toHaveBeenCalled();
      expect(setMobileDrawerOpen).not.toHaveBeenCalled();
    },
  );

  it('runs a number shortcut exactly like an avatar click, and waits for a hidden sidebar to open', async () => {
    const { buddy, ordinary, task, selectBuddy, openThread, render, avatar, exit } = setupSidebar(false);
    const press = () => act(() => void expect(pressNumberTarget('buddy', 0)).toBe('activated'));
    render(null);
    expect(listNumberTargets('buddy')).toEqual([{ key: 'buddy:' + buddy.id }]);
    expect(hasNumberTarget('buddy', 1)).toBe(false);
    expect(pressNumberTarget('buddy', 1)).toBe('empty');
    expect(selectBuddy).not.toHaveBeenCalled();

    press();
    expect(selectBuddy).toHaveBeenCalledExactlyOnceWith(buddy, { openChat: true });
    selectBuddy.mockClear();

    render(task.id);
    expect(exit()).not.toBeNull();
    expect(listNumberTargets('task')).toEqual([{ threadId: task.id, buddyId: buddy.id }]);
    press();
    expect(selectBuddy).toHaveBeenCalledExactlyOnceWith(buddy, { openChat: true });
    expect(exit()).not.toBeNull();
    selectBuddy.mockClear();

    render(buddy.canonicalThreadId);
    press();
    expect(selectBuddy).not.toHaveBeenCalled();
    expect(openThread).not.toHaveBeenCalled();
    expect(exit()).toBeNull();
    expect(avatar().hasAttribute('aria-current')).toBe(false);
    expect(listNumberTargets('task')).toEqual([
      { threadId: task.id, buddyId: null },
      { threadId: ordinary.id, buddyId: null },
    ]);
    expect(
      Array.from(container.querySelectorAll('a.nara-thread-row'), (row) => row.textContent),
    ).toEqual([expect.stringContaining(task.title), expect.stringContaining(ordinary.title)]);

    act(() => root.render(<></>));
    expect(listNumberTargets('buddy')).toEqual([]);
    expect(hasNumberTarget('buddy', 4)).toBe(true);
    expect(pressNumberTarget('buddy', 0)).toBe('awaiting-sidebar');
    expect(selectBuddy).not.toHaveBeenCalled();
    render(null);
    await act(async () => undefined);
    expect(selectBuddy).toHaveBeenCalledExactlyOnceWith(buddy, { openChat: true });
    selectBuddy.mockClear();

    act(() => root.render(<></>));
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000);
    expect(pressNumberTarget('buddy', 0)).toBe('awaiting-sidebar');
    now.mockReturnValue(9_000);
    render(null);
    await act(async () => undefined);
    expect(selectBuddy).not.toHaveBeenCalled();
  });

  it('numbers buddies and groups left to right as shown, following pins, replies and search', () => {
    const early = makeBuddy({ name: 'Early', lastReplyAt: 10 });
    const later = makeBuddy({ id: 'x::later', name: 'Later', lastReplyAt: 20 });
    const pinned = makeBuddy({ id: 'x::pin', name: 'Pinned', pinnedAt: 1, lastReplyAt: 7 });
    const select = vi.fn();
    const show = (query: string) =>
      act(() =>
        root.render(
          <I18nProvider>
            <BuddyStrip
              buddies={[early, later, pinned]}
              tasks={new Map()}
              threads={[]}
              activeBuddyId={null}
              isMobile={false}
              query={query}
              onSelectBuddy={select}
            />
          </I18nProvider>,
        ),
      );
    show('');
    expect(listNumberTargets('buddy').map((item) => item.key)).toEqual([
      'buddy:x::pin',
      'buddy:x::later',
      'buddy:' + early.id,
    ]);
    act(() => void pressNumberTarget('buddy', 1));
    expect(select).toHaveBeenCalledExactlyOnceWith(later, 'avatar');
    show('early');
    expect(listNumberTargets('buddy').map((item) => item.key)).toEqual(['buddy:' + early.id]);
  });

  it.each([false, true])(
    'checks the visible tab, route and runner before clearing the filter (mobile=%s)',
    (isMobile) => {
      const { buddy, task, selectBuddy, setMobileDrawerOpen, render, avatar, exit } = setupSidebar(isMobile);
      const main = { kind: 'buddy', buddyId: buddy.id, threadId: buddy.canonicalThreadId! } as const;
      const returnToChat = (route: NaraRoute, threadId = main.threadId, tab = 'chat') => {
        render(threadId, route, tab);
        expect(exit()).not.toBeNull();
        act(() => avatar().click());
        expect(selectBuddy).toHaveBeenCalledExactlyOnceWith(buddy, { openChat: true });
        expect(setMobileDrawerOpen).toHaveBeenCalledTimes(isMobile ? 1 : 0);
        if (isMobile) expect(setMobileDrawerOpen).toHaveBeenCalledWith(false);
        selectBuddy.mockClear();
        setMobileDrawerOpen.mockClear();
      };

      render(main.threadId);
      returnToChat({ ...main, tabId: 'files' }, main.threadId, 'files');
      returnToChat({ ...main, tabId: 'files' });
      returnToChat({ kind: 'buddy', buddyId: buddy.id }, main.threadId, 'files');
      returnToChat({ ...main, buddyId: 'exec-1::another' });
      returnToChat({ kind: 'settings', section: 'shortcuts' });
      returnToChat({ ...main, workerId: 'worker' });
      returnToChat({ ...main, threadId: task.id });
      returnToChat({ ...main, threadId: 'other::sess-1' }, 'other::sess-1');
      render(main.threadId, { ...main, buddyId: 'old::bot-1', threadId: 'old::sess-1' });
      act(() => avatar().click());
      expect(exit()).toBeNull();
      expect(selectBuddy).not.toHaveBeenCalled();
      expect(setMobileDrawerOpen).not.toHaveBeenCalled();
    },
  );

  function renderBuddyTasks(
    threads: UnifiedThread[],
    filter: ComponentProps<typeof ThreadSidebar>['filter'] = 'all',
    selectedThreadId: string | null = null,
    clear = vi.fn(),
  ) {
    act(() =>
      root.render(
        <I18nProvider>
          <ThreadSidebar
            threads={threads}
            selectedThreadId={selectedThreadId}
            scopedBuddy={makeBuddy()}
            onClearBuddy={clear}
            filters={DEFAULT_THREAD_FILTERS}
            statusMode="active"
            filter={filter}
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
  }

  it('splits visible buddy tasks on pin changes and keeps status counts across collapsed sections', () => {
    const waiting = makeDispatchedTask({ id: 'waiting', title: 'Waiting', needsYou: true });
    const running = makeDispatchedTask({ id: 'running', title: 'Working', running: true });
    const idle = makeDispatchedTask({ id: 'idle', title: 'Idle' });
    const tasks = [waiting, running, idle];
    const pinned = [waiting, { ...running, pinned: true }, idle];
    const sections = () =>
      Array.from(container.querySelectorAll('.nara-project-group'), (group) => [
        group.querySelector('.nara-group-label')?.textContent,
        group.querySelector('.nara-group-count')?.textContent,
        ...Array.from(group.querySelectorAll('a.nara-thread-row'), (row) => row.textContent),
      ]);
    const counts = () =>
      Array.from(container.querySelectorAll('.nara-status-count, [data-buddy-exit]'), (el) => el.textContent);

    renderBuddyTasks(tasks);
    expect(sections()).toEqual([['Threads', '3', 'Waiting', 'Working', 'Idle']]);
    renderBuddyTasks(pinned);
    expect(sections()).toEqual([['Pinned', '1', 'Working'], ['Threads', '2', 'Waiting', 'Idle']]);
    const header = container.querySelector<HTMLButtonElement>('[data-scroll-key="g:section:pinned"]')!;
    act(() => header.click());
    expect(sections()).toEqual([['Pinned', '1'], ['Threads', '2', 'Waiting', 'Idle']]);
    expect(counts()).toEqual(['1', '1', '3']);
    act(() => header.click());
    renderBuddyTasks(pinned, 'running');
    expect(sections()).toEqual([['Pinned', '1', 'Working']]);
    expect(counts()).toEqual(['1', '1', '1']);
    renderBuddyTasks(pinned, 'needs_you');
    expect(sections()).toEqual([['Threads', '1', 'Waiting']]);
    expect(counts()).toEqual(['1', '1', '1']);
    renderBuddyTasks(pinned);
    renderBuddyTasks(tasks);
    expect(sections()).toEqual([['Threads', '3', 'Waiting', 'Working', 'Idle']]);
  });

  it('renders buddy tasks as standard rows, preserving owner URLs, selection and the all-threads exit', () => {
    const threads = [1, 2, 3, 4].map((index) =>
      makeDispatchedTask({ id: 'exec-1::task-' + index, title: 'Task ' + index }),
    );
    const clear = vi.fn();
    renderBuddyTasks(threads, 'all', threads[3]!.id, clear);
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
