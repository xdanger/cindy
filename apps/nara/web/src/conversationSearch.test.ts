import { describe, expect, it, vi } from 'vitest';
import {
  buildConversationSearchRequestQuery,
  buildHighlightSegments,
  findTermMatchIndices,
  parseSnippetMarkup,
  searchConversationsAcrossRunners,
  type ConversationSearchResponse,
} from './conversationSearch';
import { searchDemoConversations } from './dev/demoConversationSearch';
import { buildDemoSeed } from './dev/demoSeed';
import { NO_PROJECT_KEY } from './threadFilters';
import type { RunnerDevice, UnifiedThread } from './types';

function makeRunner(overrides: Partial<RunnerDevice> & { deviceId: string }): RunnerDevice {
  return {
    name: overrides.deviceId,
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '0.19.4',
    lastSeenAt: Date.now(),
    transport: 'agent-net',
    path: 'p2p-direct',
    rttMs: 12,
    linked: true,
    isSelf: false,
    ...overrides,
  };
}

function makeThread(overrides: Partial<UnifiedThread> & { id: string }): UnifiedThread {
  const [executorId = 'r1', sessionId = overrides.id] = overrides.id.split('::');
  return {
    sessionId,
    executorId,
    executorName: executorId,
    executorOnline: true,
    title: 'Sample thread',
    preview: 'Sample preview',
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
    updatedAt: Date.parse('2026-12-14T10:00:00.000Z'),
    ...overrides,
  };
}

describe('conversationSearch', () => {
  it('parses snippet <mark> markup and computes highlight segments safely', () => {
    expect(parseSnippetMarkup('Fix <mark>OAuth</mark> token <mark>refresh</mark> bug')).toEqual([
      { text: 'Fix ', matched: false },
      { text: 'OAuth', matched: true },
      { text: ' token ', matched: false },
      { text: 'refresh', matched: true },
      { text: ' bug', matched: false },
    ]);
    expect(parseSnippetMarkup('plain text without marks')).toBeNull();

    const indices = findTermMatchIndices('Fix OAuth redirect', ['oauth', 'red']);
    expect(buildHighlightSegments('Fix OAuth redirect', indices)).toEqual([
      { text: 'Fix ', matched: false },
      { text: 'OAuth', matched: true },
      { text: ' ', matched: false },
      { text: 'red', matched: true },
      { text: 'irect', matched: false },
    ]);

    expect(buildConversationSearchRequestQuery('oauth token', true)).toBe('+ oauth token');
    expect(buildConversationSearchRequestQuery('oauth token', false)).toBe('oauth token');
  });

  it('fans out across online runners and falls back to cached threads for offline or legacy runners', async () => {
    const runners = [
      makeRunner({ deviceId: 'dev-online', name: 'Studio', online: true }),
      makeRunner({ deviceId: 'dev-legacy', name: 'Legacy', online: true }),
      makeRunner({ deviceId: 'dev-offline', name: 'Mini', online: false }),
    ];
    const cachedThreads = [
      makeThread({
        id: 'dev-legacy::s-leg',
        executorId: 'dev-legacy',
        title: 'Legacy deploy notes',
        updatedAt: Date.parse('2026-12-13T10:00:00.000Z'),
      }),
      makeThread({
        id: 'dev-offline::s-off',
        executorId: 'dev-offline',
        title: 'Offline deploy checklist',
        updatedAt: Date.parse('2026-12-12T10:00:00.000Z'),
      }),
    ];

    const searchRunner = vi.fn(async (deviceId: string): Promise<ConversationSearchResponse> => {
      if (deviceId === 'dev-legacy') {
        throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED]'), { code: 'CHANNEL_NOT_ALLOWED' });
      }
      return {
        querySyntaxVersion: 1,
        query: 'deploy',
        vectorUsed: false,
        vectorSkipReason: null,
        poolCapped: false,
        results: [
          {
            session: {
              id: 's-on',
              title: 'Cloudflare worker headers',
              workingDir: '/workspace/cindy',
              workspaceKind: 'project',
              agentKind: 'cc',
              status: 'active',
              userSendAt: null,
              updatedAt: '2026-12-14T12:00:00.000Z',
              createdAt: '2026-12-14T10:00:00.000Z',
              _count: { messages: 4 },
            },
            matchKind: 'content',
            titleMatchIndices: [],
            titleScore: null,
            contentHit: {
              messageId: 'm-1',
              messageClientId: 'mc-1',
              role: 'assistant',
              createdAt: '2026-12-14T12:00:00.000Z',
              snippet: 'Verified <mark>deploy</mark> pipeline on staging',
              preview: 'Verified deploy pipeline on staging',
              score: 9,
              ftsRank: -1,
              vectorRank: null,
            },
            contentHits: [
              {
                messageId: 'm-1',
                messageClientId: 'mc-1',
                role: 'assistant',
                createdAt: '2026-12-14T12:00:00.000Z',
                snippet: 'Verified <mark>deploy</mark> pipeline on staging',
                preview: 'Verified deploy pipeline on staging',
                score: 9,
                ftsRank: -1,
                vectorRank: null,
              },
            ],
            rankScore: 9,
          },
        ],
      };
    });

    const result = await searchConversationsAcrossRunners({
      query: 'deploy',
      matchAll: false,
      status: 'all',
      lastActivity: 'all',
      project: 'all',
      sortBy: 'activityDesc',
      unnamedLabel: 'Untitled',
      runners,
      cachedThreads,
      searchRunner,
    });

    expect(searchRunner).toHaveBeenCalledTimes(2);
    expect(result.fallbackRunnerCount).toBe(2);
    expect(result.totalRunnerCount).toBe(3);
    expect(result.response.results.map((item) => item.session.id)).toEqual([
      's-on',
      's-leg',
      's-off',
    ]);
    expect(result.response.results[0]!.session.deviceLinkDeviceId).toBe('dev-online');
    expect(result.response.results[0]!.contentHit?.messageClientId).toBe('mc-1');
  });

  it('filters by NO_PROJECT_KEY for dialogue threads and searches demo fixtures with marked snippets', async () => {
    const cachedThreads = [
      makeThread({
        id: 'dev-off::s-proj',
        executorId: 'dev-off',
        title: 'Typography audit',
        workingDir: '/workspace/design',
        projectDir: '/workspace/design',
        projectName: 'design',
        workspaceKind: 'project',
      }),
      makeThread({
        id: 'dev-off::s-free',
        executorId: 'dev-off',
        title: 'Typography quick notes',
        workingDir: null,
        projectDir: null,
        projectName: null,
        workspaceKind: 'dialogue',
      }),
    ];

    const filtered = await searchConversationsAcrossRunners({
      query: 'typography',
      matchAll: false,
      status: 'all',
      lastActivity: 'all',
      project: NO_PROJECT_KEY,
      sortBy: 'relevance',
      unnamedLabel: 'Untitled',
      runners: [makeRunner({ deviceId: 'dev-off', online: false })],
      cachedThreads,
      searchRunner: vi.fn(),
    });
    expect(filtered.response.results.map((item) => item.session.id)).toEqual(['s-free']);

    const seed = buildDemoSeed('default', Date.parse('2026-12-14T20:00:00.000Z'));
    const demoRes = searchDemoConversations('runner-studio', seed.records, {
      query: '归档',
      filters: { status: 'archived' },
    });
    expect(demoRes.results.length).toBeGreaterThan(0);
    expect(demoRes.results[0]!.session.status).toBe('archived');
    expect(demoRes.results[0]!.contentHit?.snippet).toContain('<mark>归档</mark>');
    expect(demoRes.results[0]!.contentHit?.messageClientId).toBeTruthy();
  });

  it('keeps archived Orca workers, matches aliased project names, and filters NO_PROJECT_KEY before truncating', async () => {
    const cachedThreads: UnifiedThread[] = [
      makeThread({
        id: 'dev-1::s-active-worker',
        executorId: 'dev-1',
        title: 'Worker active deploy',
        orcaRole: 'worker',
        status: 'active',
        workingDir: '/work/repo',
        projectDir: '/work/repo',
        projectName: 'Frontend',
      }),
      makeThread({
        id: 'dev-1::s-archived-worker',
        executorId: 'dev-1',
        title: 'Worker archived deploy',
        orcaRole: 'worker',
        status: 'archived',
        workingDir: '/work/repo',
        projectDir: '/work/repo',
        projectName: 'Frontend',
      }),
      ...Array.from({ length: 5 }, (_, idx) =>
        makeThread({
          id: `dev-1::s-proj-${idx}`,
          executorId: 'dev-1',
          title: `Deploy pipeline ${idx}`,
          workingDir: '/work/repo',
          projectDir: '/work/repo',
          projectName: 'Frontend',
          updatedAt: 20_000 + idx,
        }),
      ),
      makeThread({
        id: 'dev-1::s-dialogue',
        executorId: 'dev-1',
        title: 'Deploy checklist notes',
        workingDir: null,
        projectDir: null,
        projectName: null,
        workspaceKind: 'dialogue',
        updatedAt: 1_000,
      }),
    ];

    const aliasFiltered = await searchConversationsAcrossRunners({
      query: 'deploy',
      matchAll: false,
      status: 'all',
      lastActivity: 'all',
      project: 'Frontend',
      sortBy: 'relevance',
      limit: 10,
      unnamedLabel: 'Untitled',
      runners: [makeRunner({ deviceId: 'dev-1', online: false })],
      cachedThreads,
      searchRunner: vi.fn(),
    });
    const ids = aliasFiltered.response.results.map((item) => item.session.id);
    expect(ids).toContain('s-archived-worker');
    expect(ids).toContain('s-proj-0');
    expect(ids).not.toContain('s-active-worker');
    expect(ids).not.toContain('s-dialogue');

    const noProjectFiltered = await searchConversationsAcrossRunners({
      query: 'deploy',
      matchAll: false,
      status: 'all',
      lastActivity: 'all',
      project: NO_PROJECT_KEY,
      sortBy: 'relevance',
      limit: 2,
      unnamedLabel: 'Untitled',
      runners: [makeRunner({ deviceId: 'dev-1', online: false })],
      cachedThreads,
      searchRunner: vi.fn(),
    });
    expect(noProjectFiltered.response.results.map((item) => item.session.id)).toEqual([
      's-dialogue',
    ]);
  });

  it('merges cached dialogue matches and marks poolCapped when an online NO_PROJECT_KEY search hits the remote cap', async () => {
    const remoteItems = Array.from({ length: 50 }, (_, idx) => ({
      session: {
        id: `s-proj-${idx}`,
        title: `Deploy project ${idx}`,
        workingDir: '/work/repo',
        projectDir: '/work/repo',
        workspaceKind: 'project' as const,
        agentKind: 'cc' as const,
        status: 'active',
        source: null,
        orcaRole: null,
        parentSessionId: null,
        userSendAt: null,
        updatedAt: '2026-12-14T18:00:00.000Z',
        createdAt: '2026-12-14T17:00:00.000Z',
        _count: { messages: 2 },
      },
      matchKind: 'title' as const,
      titleMatchIndices: [0, 1, 2, 3, 4, 5],
      titleScore: 10,
      contentHit: null,
      contentHits: [],
      rankScore: 10,
    }));
    const searchRunner = vi.fn().mockResolvedValue({
      querySyntaxVersion: 1,
      query: 'deploy',
      results: remoteItems,
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    });
    const cachedDialogue = makeThread({
      id: 'dev-1::s-dialogue',
      executorId: 'dev-1',
      title: 'Deploy scratchpad',
      workingDir: null,
      projectDir: null,
      projectName: null,
      workspaceKind: 'dialogue',
    });

    const res = await searchConversationsAcrossRunners({
      query: 'deploy',
      matchAll: false,
      status: 'all',
      lastActivity: 'all',
      project: NO_PROJECT_KEY,
      sortBy: 'relevance',
      unnamedLabel: 'Untitled',
      runners: [makeRunner({ deviceId: 'dev-1', online: true })],
      cachedThreads: [cachedDialogue],
      searchRunner,
    });
    expect(res.response.poolCapped).toBe(true);
    expect(res.response.results.map((item) => item.session.id)).toEqual(['s-dialogue']);
  });

  it('matches NFD titles and workingDirs in cached fallback without breaking UTF-16 highlight offsets', async () => {
    const nfdDir = '/workspace/café'.normalize('NFD');
    const nfdResume = 'résumé'.normalize('NFD');
    const nfdTitle = `Café ${nfdResume}`.normalize('NFD');
    const cached = [
      makeThread({
        id: 'dev-off::s-nfd',
        executorId: 'dev-off',
        title: nfdTitle,
        workingDir: nfdDir,
        projectDir: nfdDir,
        projectName: 'café'.normalize('NFD'),
      }),
    ];
    for (const [query, expectMarked] of [
      ['café'.normalize('NFC'), false],
      ['cafe', true],
      ['café'.normalize('NFD'), true],
      [nfdResume.slice(0, -1), true],
    ] as const) {
      const res = await searchConversationsAcrossRunners({
        query,
        matchAll: false,
        status: 'all',
        lastActivity: 'all',
        project: 'all',
        sortBy: 'relevance',
        unnamedLabel: 'Untitled',
        runners: [makeRunner({ deviceId: 'dev-off', online: false })],
        cachedThreads: cached,
        searchRunner: vi.fn(),
      });
      expect(res.response.results.map((item) => item.session.id)).toEqual(['s-nfd']);
      const segments = buildHighlightSegments(nfdTitle, res.response.results[0]!.titleMatchIndices);
      expect(segments.map((segment) => segment.text).join('')).toBe(nfdTitle);
      if (expectMarked) {
        expect(segments.some((segment) => segment.matched)).toBe(true);
      }
    }

    const matchAllHit = await searchConversationsAcrossRunners({
      query: 'café'.normalize('NFC'),
      matchAll: true,
      status: 'all',
      lastActivity: 'all',
      project: 'all',
      sortBy: 'relevance',
      unnamedLabel: 'Untitled',
      runners: [makeRunner({ deviceId: 'dev-off', online: false })],
      cachedThreads: cached,
      searchRunner: vi.fn(),
    });
    expect(matchAllHit.response.results.map((item) => item.session.id)).toEqual(['s-nfd']);

    const matchAllMiss = await searchConversationsAcrossRunners({
      query: `${'café'.normalize('NFC')} missing`,
      matchAll: true,
      status: 'all',
      lastActivity: 'all',
      project: 'all',
      sortBy: 'relevance',
      unnamedLabel: 'Untitled',
      runners: [makeRunner({ deviceId: 'dev-off', online: false })],
      cachedThreads: cached,
      searchRunner: vi.fn(),
    });
    expect(matchAllMiss.response.results).toEqual([]);
  });
});
