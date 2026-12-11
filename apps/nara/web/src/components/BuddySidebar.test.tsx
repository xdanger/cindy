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
    isBuddyThread: true,
    agentKind: 'claude-code',
    model: 'claude-opus-5-5',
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

  it('keeps secondary buddy conversations reachable beneath the active buddy and in search', () => {
    const cindy = makeBuddy({
      id: 'buddy:cindy',
      botId: 'bot-cindy',
      name: 'Cindy',
      canonicalThreadId: 'exec-1::sess-cindy',
      sessionIds: ['sess-cindy', 'sess-cindy-routine'],
    });
    const mainThread = makeThread({
      id: 'exec-1::sess-cindy',
      sessionId: 'sess-cindy',
      companionId: 'bot-cindy',
      title: 'Cindy',
      updatedAt: 5000,
    });
    const routineThread = makeThread({
      id: 'exec-1::sess-cindy-routine',
      sessionId: 'sess-cindy-routine',
      companionId: 'bot-cindy',
      title: '[Schedule] Cindy · Review memory',
      updatedAt: 4000,
    });
    const onSelectBuddy = vi.fn();
    const onSelectThread = vi.fn();

    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[cindy]}
            threads={[mainThread, routineThread]}
            activeBuddyId="buddy:cindy"
            activeThreadId="exec-1::sess-cindy"
            toggleSidebarShortcut="⌘B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={onSelectBuddy}
            onSelectThread={onSelectThread}
          />
        </I18nProvider>,
      );
    });

    const subRows = container.querySelectorAll<HTMLButtonElement>('.nara-buddy-subthread-row');
    expect(subRows).toHaveLength(1);
    expect(subRows[0]?.textContent).toContain('[Schedule] Cindy · Review memory');

    act(() => {
      subRows[0]?.click();
    });
    expect(onSelectThread).toHaveBeenCalledWith(cindy, routineThread);
    expect(onSelectBuddy).not.toHaveBeenCalled();
  });

  it('orders secondary active tasks by priority and exposes focusable quick-archive actions', () => {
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
      sessionIds: ['s-main', 's-idle', 's-unread', 's-running', 's-awaiting', 's-offline'],
    });
    const onArchiveToggleThread = vi.fn();
    const threads = [
      makeThread({ id: 'dev-a::s-idle', sessionId: 's-idle', executorId: 'dev-a', companionId: 'clara', title: 'Idle task', updatedAt: 900 }),
      makeThread({ id: 'dev-a::s-offline', sessionId: 's-offline', executorId: 'dev-a', companionId: 'clara', title: 'Offline task', executorOnline: false, updatedAt: 800 }),
      makeThread({ id: 'dev-a::s-unread', sessionId: 's-unread', executorId: 'dev-a', companionId: 'clara', title: 'Unread done', unreadAttention: true, updatedAt: 400 }),
      makeThread({ id: 'dev-a::s-running', sessionId: 's-running', executorId: 'dev-a', companionId: 'clara', title: 'Running task', running: true, updatedAt: 300 }),
      makeThread({ id: 'dev-a::s-awaiting', sessionId: 's-awaiting', executorId: 'dev-a', companionId: 'clara', title: 'Awaiting task', needsYou: true, updatedAt: 200 }),
      makeThread({ id: 'dev-a::s-main', sessionId: 's-main', executorId: 'dev-a', companionId: 'clara', title: 'Main', updatedAt: 100 }),
    ];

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

    const subWraps = [...container.querySelectorAll<HTMLElement>('.nara-buddy-subthread-wrap')];
    expect(subWraps.map((w) => w.querySelector('.nara-buddy-subthread-title')?.textContent)).toEqual([
      'Awaiting task',
      'Running task',
      'Unread done',
      'Idle task',
      'Offline task',
    ]);

    const actions = subWraps.map((w) =>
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
    expect(onArchiveToggleThread).toHaveBeenCalledWith(threads[0]);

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

  it('omits quick-archive actions for every host main chat of a merged built-in buddy', () => {
    const mergedCindy = makeBuddy({
      id: 'buddy:cindy',
      botId: 'cindy-default',
      templateId: 'cindy',
      executorId: 'dev-a',
      executorName: 'Studio (+1)',
      name: 'Cindy',
      canonicalSessionId: 's-a',
      canonicalThreadId: 'dev-a::s-a',
      canonicalThreadIds: ['dev-a::s-a', 'dev-b::s-b'],
      sessionIds: ['s-a', 's-b', 's-task'],
      memberKeys: [
        { executorId: 'dev-a', botId: 'cindy-default' },
        { executorId: 'dev-b', botId: 'cindy-default' },
      ],
    });
    const threads = [
      makeThread({ id: 'dev-a::s-a', sessionId: 's-a', executorId: 'dev-a', companionId: 'cindy-default', title: 'Main A', updatedAt: 300 }),
      makeThread({ id: 'dev-b::s-b', sessionId: 's-b', executorId: 'dev-b', companionId: 'cindy-default', title: 'Main B', updatedAt: 200 }),
      makeThread({ id: 'dev-a::s-task', sessionId: 's-task', executorId: 'dev-a', companionId: 'cindy-default', title: 'Task', updatedAt: 100 }),
    ];
    act(() => {
      root.render(
        <I18nProvider>
          <BuddySidebar
            buddies={[mergedCindy]}
            threads={threads}
            activeBuddyId="buddy:cindy"
            activeThreadId="dev-a::s-a"
            toggleSidebarShortcut="Cmd+B"
            onToggleSidebar={vi.fn()}
            onSelectBuddy={vi.fn()}
            onSelectThread={vi.fn()}
            onArchiveToggleThread={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    const subWraps = [...container.querySelectorAll<HTMLElement>('.nara-buddy-subthread-wrap')];
    expect(subWraps).toHaveLength(2);
    const actions = subWraps.map((w) => w.querySelector('button.nara-thread-row-action'));
    expect(actions[0]).toBeNull();
    expect(actions[1]).not.toBeNull();
  });
});
