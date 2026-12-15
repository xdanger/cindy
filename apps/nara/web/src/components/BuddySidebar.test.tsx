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
import { BuddyAvatarStack, selectStackedBuddies } from './BuddyAvatar';
import { BuddySidebar } from './BuddySidebar';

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

describe('BuddyAvatarStack and BuddySidebar', () => {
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

  it('selects at most three stacked buddies with the active buddy placed first', () => {
    const a = makeBuddy({ id: 'a', name: 'A' });
    const b = makeBuddy({ id: 'b', name: 'B' });
    const c = makeBuddy({ id: 'c', name: 'C' });
    const d = makeBuddy({ id: 'd', name: 'D' });

    expect(selectStackedBuddies([a]).map((x) => x.id)).toEqual(['a']);
    expect(selectStackedBuddies([a, b], 'b').map((x) => x.id)).toEqual(['b', 'a']);
    expect(selectStackedBuddies([a, b, c, d], 'd').map((x) => x.id)).toEqual(['d', 'a', 'b']);
  });

  it('renders a single avatar for one buddy and stacked avatars for multiple buddies', () => {
    const a = makeBuddy({ id: 'a', name: 'Cindy' });
    const b = makeBuddy({ id: 'b', name: 'Clara' });
    const c = makeBuddy({ id: 'c', name: 'Dash' });

    act(() => {
      root.render(<BuddyAvatarStack buddies={[a]} activeBuddyId="a" />);
    });
    expect(container.querySelector('.nara-buddy-stack')).toBeNull();
    expect(container.querySelectorAll('.nara-buddy-avatar')).toHaveLength(1);

    act(() => {
      root.render(<BuddyAvatarStack buddies={[a, b, c]} activeBuddyId="b" />);
    });
    expect(container.querySelector('.nara-buddy-stack.count-3')).not.toBeNull();
    expect(container.querySelectorAll('.nara-buddy-stack-item')).toHaveLength(3);
  });

  it('lists all buddies, routes clicks to main chat, opens settings independently, and filters via search', () => {
    const cindy = makeBuddy({
      id: 'buddy:cindy',
      botId: 'bot-cindy',
      name: 'Cindy',
      canonicalThreadId: 'exec-1::sess-cindy',
      sessionIds: ['sess-cindy'],
    });
    const clara = makeBuddy({
      id: 'exec-1::bot-clara',
      botId: 'bot-clara',
      name: 'Clara',
      description: 'Finance & Ops',
      canonicalThreadId: 'exec-1::sess-clara',
      sessionIds: ['sess-clara'],
      executorName: 'Linux Box',
    });
    const onSelectBuddy = vi.fn();
    const onOpenBuddySettings = vi.fn();

    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[cindy, clara]}
            threads={[makeThread({ id: 'exec-1::sess-cindy', companionId: 'bot-cindy' })]}
            activeBuddyId="buddy:cindy"
            toggleSidebarShortcut="⌘B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={onSelectBuddy}
            onOpenBuddySettings={onOpenBuddySettings}
          />
        </I18nProvider>,
      );
    });

    const rows = container.querySelectorAll<HTMLButtonElement>('.nara-buddy-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('Cindy');
    expect(rows[0]?.textContent).toContain('Latest briefing ready');
    expect(rows[1]?.textContent).toContain('Clara');
    expect(rows[1]?.textContent).toContain('Finance & Ops');

    act(() => {
      rows[1]?.click();
    });
    expect(onSelectBuddy).toHaveBeenCalledWith(clara);
    expect(onOpenBuddySettings).not.toHaveBeenCalled();

    const settingsBtns = container.querySelectorAll<HTMLButtonElement>(
      '.nara-buddy-row-settings-btn',
    );
    expect(settingsBtns).toHaveLength(2);
    act(() => {
      settingsBtns[0]?.click();
    });
    expect(onOpenBuddySettings).toHaveBeenCalledWith(cindy, 'exec-1');
    expect(onSelectBuddy).toHaveBeenCalledTimes(1);

    const searchBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Search"]');
    act(() => {
      searchBtn?.click();
    });
    const input = container.querySelector<HTMLInputElement>('.nara-search-input');
    expect(input).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'linux');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelectorAll('.nara-buddy-row')).toHaveLength(1);
    expect(container.querySelector('.nara-buddy-row')?.textContent).toContain('Clara');
  });

  it('does not list multi-device buddy sessions under a merged buddy and instead toggles dispatched tasks', () => {
    const now = Date.now();
    const mergedCindy = makeBuddy({
      id: 'buddy:cindy',
      botId: 'cindy-default',
      templateId: 'cindy',
      executorId: 'siena',
      executorName: 'siena (+2)',
      name: 'Cindy',
      canonicalSessionId: 's-siena',
      canonicalThreadId: 'siena::s-siena',
      canonicalThreadIds: ['siena::s-siena', 'evora::s-evora'],
      sessionIds: ['s-siena', 's-evora'],
      memberKeys: [
        { executorId: 'siena', botId: 'cindy-default' },
        { executorId: 'evora', botId: 'cindy-default' },
      ],
      memberThreadIds: ['siena::s-siena', 'evora::s-evora'],
    });
    const mainSiena = makeThread({
      id: 'siena::s-siena',
      sessionId: 's-siena',
      executorId: 'siena',
      executorName: 'siena',
      companionId: 'cindy-default',
      title: 'Cindy',
      updatedAt: now - 30_000,
    });
    const mainEvora = makeThread({
      id: 'evora::s-evora',
      sessionId: 's-evora',
      executorId: 'evora',
      executorName: 'evora',
      companionId: 'cindy-default',
      title: 'Cindy',
      updatedAt: now - 120_000,
    });
    const dispatched = makeDispatchedTask({
      id: 'siena::s-codex',
      sessionId: 's-codex',
      executorId: 'siena',
      executorName: 'siena',
      title: 'Siena Codex settings',
      running: true,
      createdBySession: { sessionId: 's-siena', botId: 'cindy-default' },
      updatedAt: now - 5_000,
    });
    const onSelectBuddy = vi.fn();
    const onSelectThread = vi.fn();

    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[mergedCindy]}
            threads={[mainSiena, mainEvora, dispatched]}
            activeBuddyId="buddy:cindy"
            activeThreadId="siena::s-siena"
            toggleSidebarShortcut="⌘B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={onSelectBuddy}
            onSelectThread={onSelectThread}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelectorAll('.nara-buddy-task-row')).toHaveLength(0);
    const expandBtn = container.querySelector<HTMLButtonElement>('.nara-buddy-expand-btn');
    expect(expandBtn).not.toBeNull();
    expect(expandBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(expandBtn?.getAttribute('aria-label')).toBe('1 session');

    act(() => {
      expandBtn?.click();
    });
    expect(onSelectBuddy).not.toHaveBeenCalled();
    expect(expandBtn?.getAttribute('aria-expanded')).toBe('true');

    const taskRows = container.querySelectorAll<HTMLButtonElement>('.nara-buddy-task-row');
    expect(taskRows).toHaveLength(1);
    expect(taskRows[0]?.textContent).toContain('Siena Codex settings');
    expect(taskRows[0]?.textContent).toContain('now');
    expect(taskRows[0]?.querySelector('.nara-working-light')).not.toBeNull();

    act(() => {
      taskRows[0]?.click();
    });
    expect(onSelectThread).toHaveBeenCalledWith(mergedCindy, dispatched);
  });

  it('orders dispatched tasks by priority, truncates at 3 with show more/less, and exposes quick-archive actions', () => {
    const now = Date.now();
    const clara = makeBuddy({
      id: 'dev-a::clara',
      botId: 'clara',
      executorId: 'dev-a',
      executorName: 'Studio',
      name: 'Clara',
      description: 'Ops',
      avatar: null,
      avatarColor: null,
      canonicalSessionId: 's-main',
      canonicalThreadId: 'dev-a::s-main',
      sessionIds: ['s-main'],
    });
    const onArchiveToggleThread = vi.fn();
    const idleTask = makeDispatchedTask({
      id: 'dev-a::s-idle',
      sessionId: 's-idle',
      executorId: 'dev-a',
      title: 'Idle task',
      createdBySession: { sessionId: 's-main', botId: 'clara' },
      updatedAt: now - 5 * 60_000,
    });
    const offlineTask = makeDispatchedTask({
      id: 'dev-a::s-offline',
      sessionId: 's-offline',
      executorId: 'dev-a',
      title: 'Offline task',
      executorOnline: false,
      createdBySession: { sessionId: 's-main', botId: 'clara' },
      updatedAt: now - 10 * 60_000,
    });
    const unreadTask = makeDispatchedTask({
      id: 'dev-a::s-unread',
      sessionId: 's-unread',
      executorId: 'dev-a',
      title: 'Unread done',
      needsYou: true,
      unreadAttention: true,
      createdBySession: { sessionId: 's-main', botId: 'clara' },
      updatedAt: now - 15 * 60_000,
    });
    const runningTask = makeDispatchedTask({
      id: 'dev-a::s-running',
      sessionId: 's-running',
      executorId: 'dev-a',
      title: 'Running task',
      running: true,
      createdBySession: { sessionId: 's-main', botId: 'clara' },
      updatedAt: now - 20 * 60_000,
    });
    const awaitingTask = makeDispatchedTask({
      id: 'dev-a::s-awaiting',
      sessionId: 's-awaiting',
      executorId: 'dev-a',
      title: 'Awaiting task',
      needsYou: true,
      createdBySession: { sessionId: 's-main', botId: 'clara' },
      updatedAt: now - 25 * 60_000,
    });
    const mainChat = makeThread({
      id: 'dev-a::s-main',
      sessionId: 's-main',
      executorId: 'dev-a',
      companionId: 'clara',
      title: 'Main',
      updatedAt: now - 30 * 60_000,
    });
    const threads = [idleTask, offlineTask, unreadTask, runningTask, awaitingTask, mainChat];

    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[clara]}
            threads={threads}
            activeBuddyId="dev-a::clara"
            activeThreadId="dev-a::s-main"
            toggleSidebarShortcut="Cmd+B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={vi.fn()}
            onSelectThread={vi.fn()}
            onArchiveToggleThread={onArchiveToggleThread}
          />
        </I18nProvider>,
      );
    });

    const expandBtn = container.querySelector<HTMLButtonElement>('.nara-buddy-expand-btn')!;
    act(() => {
      expandBtn.click();
    });

    expect(
      [...container.querySelectorAll('.nara-buddy-task-title')].map((el) => el.textContent),
    ).toEqual(['Awaiting task', 'Running task', 'Unread done']);

    const moreBtn = container.querySelector<HTMLButtonElement>('.nara-buddy-tasks-more');
    expect(moreBtn?.textContent).toBe('Show 2 more');
    act(() => {
      moreBtn?.click();
    });

    const taskWraps = [...container.querySelectorAll<HTMLElement>('.nara-buddy-task-wrap')];
    expect(taskWraps.map((w) => w.querySelector('.nara-buddy-task-title')?.textContent)).toEqual([
      'Awaiting task',
      'Running task',
      'Unread done',
      'Idle task',
      'Offline task',
    ]);
    expect(container.querySelector('.nara-buddy-tasks-more')?.textContent).toBe('Show less');

    const actions = taskWraps.map((w) =>
      w.querySelector<HTMLButtonElement>('button.nara-thread-row-action'),
    );
    expect(actions[0]?.disabled).toBe(false);
    expect(actions[0]?.tabIndex).toBe(0);
    expect(actions[0]?.getAttribute('title')).toBe('Archive');
    expect(actions[1]?.disabled).toBe(true);
    expect(actions[3]?.disabled).toBe(false);
    expect(actions[4]).toBeNull();

    act(() => {
      actions[3]!.click();
    });
    expect(onArchiveToggleThread).toHaveBeenCalledTimes(1);
    expect(onArchiveToggleThread).toHaveBeenCalledWith(idleTask);

    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[clara]}
            threads={threads}
            activeBuddyId="dev-a::clara"
            activeThreadId="dev-a::s-main"
            toggleSidebarShortcut="Cmd+B"
            isMobile
            onToggleSidebar={vi.fn()}
            onSelectBuddy={vi.fn()}
            onSelectThread={vi.fn()}
            onArchiveToggleThread={onArchiveToggleThread}
          />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('button.nara-thread-row-action')).toBeNull();
  });

  it('auto-expands when an active dispatched task is opened or matched by search', () => {
    const now = Date.now();
    const clara = makeBuddy({
      id: 'dev-a::clara',
      botId: 'clara',
      executorId: 'dev-a',
      name: 'Clara',
      canonicalSessionId: 's-main',
      canonicalThreadId: 'dev-a::s-main',
      sessionIds: ['s-main'],
    });
    const dispatched = makeDispatchedTask({
      id: 'dev-a::s-invoice',
      sessionId: 's-invoice',
      executorId: 'dev-a',
      title: 'Monthly invoice audit',
      createdBySession: { sessionId: 's-main', botId: 'clara' },
      updatedAt: now - 3 * 60_000,
    });

    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[clara]}
            threads={[dispatched]}
            activeBuddyId="dev-a::clara"
            activeThreadId="dev-a::s-invoice"
            toggleSidebarShortcut="Cmd+B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={vi.fn()}
            onSelectThread={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const buddyRow = container.querySelector<HTMLButtonElement>('.nara-buddy-row');
    expect(buddyRow?.classList.contains('has-active-child')).toBe(true);
    expect(buddyRow?.classList.contains('active')).toBe(false);
    const taskRow = container.querySelector<HTMLButtonElement>('.nara-buddy-task-row');
    expect(taskRow?.classList.contains('active')).toBe(true);
    expect(taskRow?.textContent).toContain('Monthly invoice audit');
    expect(taskRow?.textContent).toContain('3m');

    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[clara]}
            threads={[dispatched]}
            activeBuddyId="dev-a::clara"
            activeThreadId="dev-a::s-main"
            toggleSidebarShortcut="Cmd+B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={vi.fn()}
            onSelectThread={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(container.querySelectorAll('.nara-buddy-task-row')).toHaveLength(0);

    const searchBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Search"]');
    act(() => {
      searchBtn?.click();
    });
    const input = container.querySelector<HTMLInputElement>('.nara-search-input');
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'invoice');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelectorAll('.nara-buddy-task-row')).toHaveLength(1);
    expect(container.querySelector('.nara-buddy-task-title')?.textContent).toBe(
      'Monthly invoice audit',
    );
    expect(container.querySelector('.nara-buddy-expand-btn')).toBeNull();
  });

  it('supports ArrowRight/ArrowLeft expand toggle and auto-reveals deep-linked tasks beyond the collapsed limit', () => {
    const now = Date.now();
    const clara = makeBuddy({
      id: 'dev-a::clara',
      botId: 'clara',
      executorId: 'dev-a',
      name: 'Clara',
      canonicalSessionId: 's-main',
      canonicalThreadId: 'dev-a::s-main',
      sessionIds: ['s-main'],
    });
    const tasks = [1, 2, 3, 4].map((n) =>
      makeDispatchedTask({
        id: `dev-a::s-t${n}`,
        sessionId: `s-t${n}`,
        executorId: 'dev-a',
        title: `Task ${n}`,
        createdBySession: { sessionId: 's-main', botId: 'clara' },
        updatedAt: now - n * 60_000,
      }),
    );

    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[clara]}
            threads={tasks}
            activeBuddyId="dev-a::clara"
            activeThreadId="dev-a::s-main"
            toggleSidebarShortcut="Cmd+B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={vi.fn()}
            onSelectThread={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const buddyRow = container.querySelector<HTMLButtonElement>('.nara-buddy-row')!;
    expect(container.querySelectorAll('.nara-buddy-task-row')).toHaveLength(0);

    act(() => {
      buddyRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(container.querySelectorAll('.nara-buddy-task-row')).toHaveLength(3);

    act(() => {
      buddyRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(container.querySelectorAll('.nara-buddy-task-row')).toHaveLength(0);

    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[clara]}
            threads={tasks}
            activeBuddyId="dev-a::clara"
            activeThreadId="dev-a::s-t4"
            toggleSidebarShortcut="Cmd+B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={vi.fn()}
            onSelectThread={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelectorAll('.nara-buddy-task-row')).toHaveLength(4);
    expect(container.querySelector('.nara-buddy-task-row.active')?.textContent).toContain('Task 4');

    const lessBtn = container.querySelector<HTMLButtonElement>('.nara-buddy-tasks-more');
    expect(lessBtn?.textContent).toBe('Show less');
    act(() => {
      lessBtn?.click();
    });
    expect(container.querySelectorAll('.nara-buddy-task-row')).toHaveLength(3);

    const updatedTasks = tasks.map((item, idx) =>
      idx === 0 ? { ...item, updatedAt: now - 1_000 } : item,
    );
    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[clara]}
            threads={updatedTasks}
            activeBuddyId="dev-a::clara"
            activeThreadId="dev-a::s-t4"
            toggleSidebarShortcut="Cmd+B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={vi.fn()}
            onSelectThread={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(container.querySelectorAll('.nara-buddy-task-row')).toHaveLength(3);

    const expandBtn = container.querySelector<HTMLButtonElement>('.nara-buddy-expand-btn')!;
    act(() => {
      expandBtn.click();
    });
    expect(container.querySelectorAll('.nara-buddy-task-row')).toHaveLength(0);

    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[clara]}
            threads={updatedTasks.map((item) => ({ ...item, updatedAt: item.updatedAt + 500 }))}
            activeBuddyId="dev-a::clara"
            activeThreadId="dev-a::s-t4"
            toggleSidebarShortcut="Cmd+B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={vi.fn()}
            onSelectThread={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(container.querySelectorAll('.nara-buddy-task-row')).toHaveLength(0);
  });

  it('matches visible primary chat preview text when searching buddies', () => {
    const cindy = makeBuddy({
      id: 'buddy:cindy',
      botId: 'bot-cindy',
      name: 'Cindy',
      description: 'Personal assistant',
      canonicalThreadId: 'exec-1::sess-cindy',
      sessionIds: ['sess-cindy'],
    });
    const clara = makeBuddy({
      id: 'exec-1::bot-clara',
      botId: 'bot-clara',
      name: 'Clara',
      description: 'Finance & Ops',
      canonicalThreadId: 'exec-1::sess-clara',
      sessionIds: ['sess-clara'],
    });
    const cindyMain = makeThread({
      id: 'exec-1::sess-cindy',
      sessionId: 'sess-cindy',
      companionId: 'bot-cindy',
      preview: 'Quarterly roadmap digest',
    });

    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[cindy, clara]}
            threads={[cindyMain]}
            activeBuddyId="buddy:cindy"
            toggleSidebarShortcut="⌘B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const searchBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Search"]');
    act(() => {
      searchBtn?.click();
    });
    const input = container.querySelector<HTMLInputElement>('.nara-search-input');
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'roadmap');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const visibleRows = container.querySelectorAll('.nara-buddy-row');
    expect(visibleRows).toHaveLength(1);
    expect(visibleRows[0]?.textContent).toContain('Cindy');
  });

  it('renders and searches buddy lastMessagePreview when primary thread has no preview', () => {
    const ruk = makeBuddy({
      id: 'siena::ruk',
      botId: 'ruk',
      executorId: 'siena',
      executorName: 'siena',
      name: 'Ruk',
      description: 'Infra buddy',
      lastMessagePreview: 'Migrated checklist ready',
    });

    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[ruk]}
            threads={[]}
            activeBuddyId={null}
            toggleSidebarShortcut="⌘B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('.nara-buddy-row')?.textContent).toContain('Migrated checklist ready');

    const searchBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Search"]');
    act(() => {
      searchBtn?.click();
    });
    const input = container.querySelector<HTMLInputElement>('.nara-search-input');
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'checklist');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelectorAll('.nara-buddy-row')).toHaveLength(1);
  });

  it('keeps an active task visible when priority drops below the collapsed limit, carries owner buddyId on context menu, and blocks archive during auto-continue', () => {
    const now = Date.now();
    const clara = makeBuddy({
      id: 'dev-a::clara',
      botId: 'clara',
      executorId: 'dev-a',
      name: 'Clara',
      canonicalSessionId: 's-main',
      canonicalThreadId: 'dev-a::s-main',
      sessionIds: ['s-main'],
    });
    const onThreadContextMenu = vi.fn();
    const autoContinueTask = makeDispatchedTask({
      id: 'dev-a::s-auto',
      sessionId: 's-auto',
      executorId: 'dev-a',
      title: 'Auto continue',
      running: false,
      autoContinuePending: true,
      createdBySession: { sessionId: 's-main', botId: 'clara' },
      updatedAt: now - 10_000,
    });
    const newerIdle = [1, 2].map((n) =>
      makeDispatchedTask({
        id: `dev-a::s-new-${n}`,
        sessionId: `s-new-${n}`,
        executorId: 'dev-a',
        title: `Newer ${n}`,
        createdBySession: { sessionId: 's-main', botId: 'clara' },
        updatedAt: now - (n + 1) * 60_000,
      }),
    );
    const olderUnread = makeDispatchedTask({
      id: 'dev-a::s-older',
      sessionId: 's-older',
      executorId: 'dev-a',
      title: 'Older unread',
      needsYou: true,
      unreadAttention: true,
      createdBySession: { sessionId: 's-main', botId: 'clara' },
      updatedAt: now - 30 * 60_000,
    });

    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[clara]}
            threads={[autoContinueTask, ...newerIdle, olderUnread]}
            activeBuddyId="dev-a::clara"
            activeThreadId="dev-a::s-older"
            toggleSidebarShortcut="Cmd+B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={vi.fn()}
            onSelectThread={vi.fn()}
            onThreadContextMenu={onThreadContextMenu}
            onArchiveToggleThread={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelectorAll('.nara-buddy-task-row')).toHaveLength(3);
    const firstArchiveBtn = container.querySelector<HTMLButtonElement>(
      '.nara-buddy-task-wrap button.nara-thread-row-action',
    );
    expect(firstArchiveBtn?.disabled).toBe(true);

    const firstTaskWrap = container.querySelector<HTMLElement>('.nara-buddy-task-wrap')!;
    act(() => {
      firstTaskWrap.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }),
      );
    });
    expect(onThreadContextMenu).toHaveBeenCalledWith(
      autoContinueTask,
      expect.objectContaining({ x: 20, y: 30 }),
      false,
      'dev-a::clara',
    );

    const clearedOlder = { ...olderUnread, needsYou: false, unreadAttention: false };
    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[clara]}
            threads={[autoContinueTask, ...newerIdle, clearedOlder]}
            activeBuddyId="dev-a::clara"
            activeThreadId="dev-a::s-older"
            toggleSidebarShortcut="Cmd+B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={vi.fn()}
            onSelectThread={vi.fn()}
            onThreadContextMenu={onThreadContextMenu}
            onArchiveToggleThread={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelectorAll('.nara-buddy-task-row')).toHaveLength(4);
    expect(container.querySelector('.nara-buddy-task-row.active')?.textContent).toContain(
      'Older unread',
    );
    const srLabels = [...container.querySelectorAll('.nara-buddy-task-row .nara-sr-only')].map(
      (el) => el.textContent?.trim(),
    );
    expect(srLabels).toContain('(Running)');

    const awaitingLeadWithRunningWorker = makeDispatchedTask({
      id: 'dev-a::s-orca-lead',
      sessionId: 's-orca-lead',
      executorId: 'dev-a',
      title: 'Awaiting lead',
      orcaRole: 'lead',
      running: false,
      needsYou: true,
      createdBySession: { sessionId: 's-main', botId: 'clara' },
      updatedAt: now - 5_000,
    });
    const runningWorker = makeDispatchedTask({
      id: 'dev-a::s-orca-worker',
      sessionId: 's-orca-worker',
      executorId: 'dev-a',
      title: 'Worker',
      orcaRole: 'worker',
      orcaLeadSessionId: 's-orca-lead',
      running: true,
      updatedAt: now - 4_000,
    });
    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[clara]}
            threads={[awaitingLeadWithRunningWorker, runningWorker]}
            activeBuddyId="dev-a::clara"
            activeThreadId="dev-a::s-orca-lead"
            toggleSidebarShortcut="Cmd+B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={vi.fn()}
            onSelectThread={vi.fn()}
            onArchiveToggleThread={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    const leadArchiveBtn = container.querySelector<HTMLButtonElement>(
      '.nara-buddy-task-wrap button.nara-thread-row-action',
    );
    expect(leadArchiveBtn?.disabled).toBe(true);
    expect(container.querySelector('.nara-buddy-task-row .nara-sr-only')?.textContent?.trim()).toBe(
      '(Needs your input)',
    );
  });
});
