// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationSearchResponse } from '../conversationSearch';
import { I18nProvider } from '../i18n';
import type { RunnerDevice, UnifiedThread } from '../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiMocks = vi.hoisted(() => ({
  getCachedThreads: vi.fn(() => null as { threads: UnifiedThread[] } | null),
  searchRunnerConversations: vi.fn(),
}));

vi.mock('../api', () => ({
  api: {
    getCachedThreads: apiMocks.getCachedThreads,
    searchRunnerConversations: apiMocks.searchRunnerConversations,
  },
}));

import { SidebarConversationSearch } from './SidebarConversationSearch';

const ONLINE_RUNNER: RunnerDevice = {
  deviceId: 'runner-studio',
  name: 'MacBook Pro · Studio',
  online: true,
  remoteControlEnabled: true,
  busy: false,
  platform: 'darwin',
  appVersion: '0.19.4',
  lastSeenAt: Date.now(),
  transport: 'agent-net',
  path: 'p2p-direct',
  rttMs: 11,
  linked: true,
  isSelf: false,
};

const OFFLINE_RUNNER: RunnerDevice = {
  ...ONLINE_RUNNER,
  deviceId: 'runner-mini',
  name: 'Mac Mini · Home',
  online: false,
  linked: false,
};

const SAMPLE_THREAD: UnifiedThread = {
  id: 'runner-mini::sess-cached',
  sessionId: 'sess-cached',
  executorId: 'runner-mini',
  executorName: 'Mac Mini · Home',
  executorOnline: false,
  title: 'Cached OAuth plan',
  preview: 'Offline preview notes',
  workingDir: '/workspace/cindy',
  projectDir: '/workspace/cindy',
  projectName: 'cindy',
  agentKind: 'claude-code',
  model: 'claude-opus-5-5',
  status: 'active',
  pinned: false,
  running: false,
  needsYou: false,
  waitingOn: 'none',
  pendingInteractionCount: 0,
  createdAt: Date.parse('2026-12-10T10:00:00.000Z'),
  updatedAt: Date.parse('2026-12-13T10:00:00.000Z'),
};

const REMOTE_RESPONSE: ConversationSearchResponse = {
  querySyntaxVersion: 1,
  query: 'oauth',
  vectorUsed: false,
  vectorSkipReason: null,
  poolCapped: false,
  results: [
    {
      session: {
        id: 'sess-remote',
        title: 'OAuth token refresh',
        workingDir: '/workspace/cindy',
        workspaceKind: 'project',
        agentKind: 'cc',
        status: 'archived',
        userSendAt: null,
        updatedAt: '2026-12-14T11:00:00.000Z',
        createdAt: '2026-12-14T08:00:00.000Z',
        _count: { messages: 6 },
      },
      matchKind: 'both',
      titleMatchIndices: [0, 1, 2, 3, 4],
      titleScore: 10,
      contentHit: {
        messageId: 'm-1',
        messageClientId: 'mc-1',
        role: 'assistant',
        createdAt: '2026-12-14T11:00:00.000Z',
        snippet: 'Rotated <mark>OAuth</mark> refresh token safely',
        preview: 'Rotated OAuth refresh token safely',
        score: 8,
        ftsRank: -1,
        vectorRank: null,
      },
      contentHits: [
        {
          messageId: 'm-1',
          messageClientId: 'mc-1',
          role: 'assistant',
          createdAt: '2026-12-14T11:00:00.000Z',
          snippet: 'Rotated <mark>OAuth</mark> refresh token safely',
          preview: 'Rotated OAuth refresh token safely',
          score: 8,
          ftsRank: -1,
          vectorRank: null,
        },
        {
          messageId: 'm-2',
          messageClientId: 'mc-2',
          role: 'user',
          createdAt: '2026-12-14T10:00:00.000Z',
          snippet: 'Second <mark>OAuth</mark> callback note',
          preview: 'Second OAuth callback note',
          score: 6,
          ftsRank: -2,
          vectorRank: null,
        },
        {
          messageId: 'm-3',
          messageClientId: 'mc-3',
          role: 'assistant',
          createdAt: '2026-12-14T09:00:00.000Z',
          snippet: 'Third <mark>OAuth</mark> audit entry',
          preview: 'Third OAuth audit entry',
          score: 5,
          ftsRank: -3,
          vectorRank: null,
        },
      ],
      rankScore: 18,
    },
  ],
};

describe('SidebarConversationSearch', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    apiMocks.getCachedThreads.mockReturnValue(null);
    apiMocks.searchRunnerConversations.mockResolvedValue(REMOTE_RESPONSE);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it('renders full-text search hits, navigates with #msg= anchors, expands extra hits, and omits runner names', async () => {
    const onSelectResult = vi.fn();
    act(() => {
      root.render(
        <I18nProvider>
          <SidebarConversationSearch
            query="oauth"
            runners={[ONLINE_RUNNER, OFFLINE_RUNNER]}
            threads={[SAMPLE_THREAD]}
            statusMode="active"
            selectedThreadId={null}
            onSelectResult={onSelectResult}
          />
        </I18nProvider>,
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    const list = host.querySelector<HTMLElement>('[data-testid="sidebar-conversation-search-results"]')!;
    expect(host.textContent).toContain('2 results');
    expect(host.textContent).toContain('Titles only (offline)');
    expect(list.textContent).not.toContain('MacBook Pro');
    expect(list.textContent).not.toContain('Mac Mini');

    const hitLinks = Array.from(host.querySelectorAll<HTMLAnchorElement>('.nara-search-hit-row'));
    expect(hitLinks).toHaveLength(2);
    expect(hitLinks[0]!.getAttribute('href')).toContain(
      '/threads/runner-studio/sess-remote?archived=1#msg=mc-1',
    );
    act(() => hitLinks[0]!.click());
    expect(onSelectResult).toHaveBeenCalledWith({
      threadId: 'runner-studio::sess-remote',
      statusMode: 'archived',
      hash: '#msg=mc-1',
    });

    expect(list.textContent).not.toContain('Third OAuth audit entry');
    const moreBtn = host.querySelector<HTMLButtonElement>('.nara-search-more-hits')!;
    expect(moreBtn.textContent).toBe('+1 more match');
    act(() => moreBtn.click());
    expect(list.textContent).toContain('Third OAuth audit entry');

    const headerLink = host.querySelector<HTMLAnchorElement>('.nara-search-card-head')!;
    act(() => headerLink.click());
    expect(onSelectResult).toHaveBeenLastCalledWith({
      threadId: 'runner-studio::sess-remote',
      statusMode: 'archived',
    });
  });

  it('applies filter menu controls and supports keyboard Escape from the result list', async () => {
    const onEscapeFromList = vi.fn();
    act(() => {
      root.render(
        <I18nProvider>
          <SidebarConversationSearch
            query="oauth"
            runners={[OFFLINE_RUNNER]}
            threads={[SAMPLE_THREAD]}
            statusMode="active"
            selectedThreadId={null}
            onSelectResult={vi.fn()}
            onEscapeFromList={onEscapeFromList}
          />
        </I18nProvider>,
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(host.textContent).toContain('1 result');

    const filterBtn = host.querySelector<HTMLButtonElement>('.nara-filter-trigger')!;
    act(() => filterBtn.click());
    const statusTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
      (btn) => btn.textContent?.includes('Status'),
    )!;
    act(() => statusTrigger.click());
    const archivedOpt = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ).find((btn) => btn.textContent?.trim() === 'Archived')!;
    act(() => archivedOpt.click());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(host.textContent).toContain('No matching threads');

    const list = host.querySelector<HTMLElement>('[data-testid="sidebar-conversation-search-results"]')!;
    act(() => {
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onEscapeFromList).toHaveBeenCalledTimes(1);
  });

  it('clears the selectable first result while a new query is pending', async () => {
    const onFirstResultChange = vi.fn();
    let resolveSecond: ((value: unknown) => void) | null = null;
    apiMocks.searchRunnerConversations
      .mockResolvedValueOnce({
        querySyntaxVersion: 1,
        query: 'oauth',
        results: [
          {
            session: {
              id: 'sess-first',
              title: 'OAuth flow',
              workingDir: '/work/cindy',
              projectDir: '/work/cindy',
              workspaceKind: 'project',
              agentKind: 'cc',
              status: 'active',
              source: null,
              orcaRole: null,
              parentSessionId: null,
              userSendAt: null,
              updatedAt: '2026-12-14T18:00:00.000Z',
              createdAt: '2026-12-14T17:00:00.000Z',
              _count: { messages: 2 },
            },
            matchKind: 'title',
            titleMatchIndices: [0, 1, 2, 3, 4],
            titleScore: 10,
            contentHit: null,
            contentHits: [],
            rankScore: 10,
          },
        ],
        vectorUsed: false,
        vectorSkipReason: null,
        poolCapped: false,
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    act(() => {
      root.render(
        <I18nProvider>
          <SidebarConversationSearch
            query="oauth"
            runners={[ONLINE_RUNNER]}
            threads={[SAMPLE_THREAD]}
            statusMode="active"
            selectedThreadId={null}
            onFirstResultChange={onFirstResultChange}
            onSelectResult={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(onFirstResultChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: 'runner-studio::sess-first' }),
    );

    act(() => {
      root.render(
        <I18nProvider>
          <SidebarConversationSearch
            query="unrelated"
            runners={[ONLINE_RUNNER]}
            threads={[SAMPLE_THREAD]}
            statusMode="active"
            selectedThreadId={null}
            onFirstResultChange={onFirstResultChange}
            onSelectResult={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(onFirstResultChange).toHaveBeenLastCalledWith(null);
    expect(host.querySelectorAll('.nara-search-card')).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
      resolveSecond?.({
        querySyntaxVersion: 1,
        query: 'unrelated',
        results: [],
        vectorUsed: false,
        vectorSkipReason: null,
        poolCapped: false,
      });
      await Promise.resolve();
    });
    expect(onFirstResultChange).toHaveBeenLastCalledWith(null);
  });

  it('refreshes offline cached results when threads hydrate without re-querying online runners', async () => {
    const onFirstResultChange = vi.fn();
    apiMocks.searchRunnerConversations.mockResolvedValue({
      querySyntaxVersion: 1,
      query: 'oauth',
      results: [],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    });

    act(() => {
      root.render(
        <I18nProvider>
          <SidebarConversationSearch
            query="oauth"
            runners={[ONLINE_RUNNER, OFFLINE_RUNNER]}
            threads={[]}
            statusMode="active"
            selectedThreadId={null}
            onFirstResultChange={onFirstResultChange}
            onSelectResult={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(apiMocks.searchRunnerConversations).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('No matching threads');

    act(() => {
      root.render(
        <I18nProvider>
          <SidebarConversationSearch
            query="oauth"
            runners={[ONLINE_RUNNER, OFFLINE_RUNNER]}
            threads={[SAMPLE_THREAD]}
            statusMode="active"
            selectedThreadId={null}
            onFirstResultChange={onFirstResultChange}
            onSelectResult={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(apiMocks.searchRunnerConversations).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('1 result');
    expect(onFirstResultChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: SAMPLE_THREAD.id }),
    );
  });

  it('enters searching state on initial mount and invalidates online runner cache on thread mutation', async () => {
    const onlineThread: UnifiedThread = {
      ...SAMPLE_THREAD,
      id: 'runner-studio::sess-live',
      executorId: 'runner-studio',
      sessionId: 'sess-live',
      executorOnline: true,
    };
    apiMocks.searchRunnerConversations
      .mockResolvedValueOnce({
        querySyntaxVersion: 1,
        query: 'oauth',
        results: [
          {
            session: {
              id: 'sess-live',
              title: 'OAuth flow',
              workingDir: '/work/cindy',
              projectDir: '/work/cindy',
              workspaceKind: 'project',
              agentKind: 'cc',
              status: 'active',
              source: null,
              orcaRole: null,
              parentSessionId: null,
              userSendAt: null,
              updatedAt: '2026-12-14T18:00:00.000Z',
              createdAt: '2026-12-14T17:00:00.000Z',
              _count: { messages: 2 },
            },
            matchKind: 'title',
            titleMatchIndices: [0, 1, 2, 3, 4],
            titleScore: 10,
            contentHit: null,
            contentHits: [],
            rankScore: 10,
          },
        ],
        vectorUsed: false,
        vectorSkipReason: null,
        poolCapped: false,
      })
      .mockResolvedValueOnce({
        querySyntaxVersion: 1,
        query: 'oauth',
        results: [],
        vectorUsed: false,
        vectorSkipReason: null,
        poolCapped: false,
      });

    act(() => {
      root.render(
        <I18nProvider>
          <SidebarConversationSearch
            query="oauth"
            runners={[ONLINE_RUNNER]}
            threads={[onlineThread]}
            statusMode="active"
            selectedThreadId={null}
            onSelectResult={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(host.textContent).toContain('Searching');
    expect(host.textContent).not.toContain('No matching threads');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(apiMocks.searchRunnerConversations).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('1 result');

    act(() => {
      root.render(
        <I18nProvider>
          <SidebarConversationSearch
            query="oauth"
            runners={[ONLINE_RUNNER]}
            threads={[]}
            statusMode="active"
            selectedThreadId={null}
            onSelectResult={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(apiMocks.searchRunnerConversations).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('No matching threads');
  });
});
