// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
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

import type { OrcaTeamWorker } from '@cindy/maker-shared/orca-team';
import type { NaraOrcaTeamWorker } from '../orca';
import { I18nProvider } from '../i18n';
import { ArchivedThreadLookupContext, KnownThreadLookupContext } from '../messageLinks';
import { makeProjectId } from '../projects';
import { readSelectionContent } from '../selectionContent';
import type { BuddyProfile, RunnerDevice, UnifiedSchedule, UnifiedThread } from '../types';
import {
  InternalLinkCatalogProvider,
  createInternalLinkCatalog,
  type InternalLinkCatalog,
} from './InternalLinkChip';
import { MarkdownProse, UserMessageMarkdown } from './MarkdownProse';
import { NaraLinkNavigationProvider, type InternalLinkNavigator } from './NaraLink';

function makeThread(patch: Partial<UnifiedThread> & Pick<UnifiedThread, 'id' | 'executorId' | 'sessionId' | 'title'>): UnifiedThread {
  return {
    executorName: 'Mac Studio',
    executorOnline: true,
    preview: null,
    workingDir: null,
    projectDir: null,
    projectName: null,
    agentKind: null,
    model: null,
    status: 'active',
    running: false,
    needsYou: false,
    unread: false,
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
    messageCount: 1,
    ...patch,
  } as UnifiedThread;
}

describe('InlineNaraLink / InternalLinkChip', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('nara_locale', 'en');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  });

  const renderNode = (
    node: ReactNode,
    opts: {
      catalog?: InternalLinkCatalog;
      knownThreads?: ReadonlyMap<string, UnifiedThread>;
      archivedIds?: ReadonlySet<string>;
      onNavigate?: InternalLinkNavigator;
    } = {},
  ) => {
    const wrapped = opts.catalog ? (
      <InternalLinkCatalogProvider catalog={opts.catalog}>{node}</InternalLinkCatalogProvider>
    ) : (
      node
    );
    act(() => {
      root.render(
        <I18nProvider>
          <NaraLinkNavigationProvider onNavigate={opts.onNavigate ?? vi.fn()}>
            <ArchivedThreadLookupContext.Provider value={(id) => opts.archivedIds?.has(id) ?? false}>
              <KnownThreadLookupContext.Provider value={(id) => opts.knownThreads?.get(id)}>
                {wrapped}
              </KnownThreadLookupContext.Provider>
            </ArchivedThreadLookupContext.Provider>
          </NaraLinkNavigationProvider>
        </I18nProvider>,
      );
    });
  };

  const buildSampleCatalog = () => {
    const workerThread = makeThread({
      id: 'dev-1::worker-1',
      executorId: 'dev-1',
      sessionId: 'worker-1',
      title: 'Reviewer',
      needsYou: true,
    });
    const runningThread = makeThread({
      id: 'dev-1::sess-run',
      executorId: 'dev-1',
      sessionId: 'sess-run',
      title: 'Fix cross-region session retry',
      running: true,
      workingDir: '/Users/dev/cindy',
      projectDir: '/Users/dev/cindy',
      projectName: 'cindy',
      orcaWorkers: [workerThread],
    });
    const archivedThread = makeThread({
      id: 'dev-1::sess-arch',
      executorId: 'dev-1',
      sessionId: 'sess-arch',
      title: 'Legacy migration cleanup',
      status: 'archived',
      running: true,
    });
    const buddyThread = makeThread({
      id: 'dev-1::sess-buddy',
      executorId: 'dev-1',
      sessionId: 'sess-buddy',
      title: 'Morning triage',
      isBuddyThread: true,
    });
    const threads = [runningThread, workerThread];
    const buddy: BuddyProfile = {
      id: 'dev-1::bot-dash',
      botId: 'bot-dash',
      executorId: 'dev-1',
      executorName: 'Mac Studio',
      executorOnline: true,
      name: 'Dash',
      description: null,
      avatar: 'cindy://avatar/preset/dash',
      avatarColor: null,
      status: 'idle',
      canonicalSessionId: null,
      canonicalThreadId: null,
      sessionIds: ['sess-buddy'],
      lastActivityAt: 1,
    } as BuddyProfile;
    const schedule: UnifiedSchedule = {
      id: 'dev-1::sched-1',
      scheduleId: 'sched-1',
      executorId: 'dev-1',
      executorName: 'Mac Studio',
      executorOnline: true,
      name: 'Nightly release audit',
      prompt: 'audit',
      status: 'active',
      source: 'user',
      projectConfigId: null,
      cronExpr: '0 2 * * *',
      timezone: 'UTC',
      recurring: true,
      manual: false,
      intervalMs: null,
      targetSessionId: null,
      targetThreadId: null,
      persistentSession: false,
      running: true,
    } as UnifiedSchedule;
    const runners: RunnerDevice[] = [
      {
        deviceId: 'dev-1',
        name: 'Mac Studio',
        online: true,
        remoteControlEnabled: true,
        platform: 'darwin',
      } as RunnerDevice,
    ];
    const projectId = makeProjectId('dev-1', '/Users/dev/cindy', 'darwin')!;
    const catalog = createInternalLinkCatalog({
      statusMode: 'active',
      lookupLiveThread: (id) => threads.find((thread) => thread.id === id),
      threadById: new Map([[runningThread.id, runningThread]]),
      getCachedThreads: (status) => (status === 'archived' ? [archivedThread, buddyThread] : []),
      threads,
      buddies: [buddy],
      schedules: [schedule],
      projects: [],
      projectCatalogs: new Map(),
      runners,
      threadTabsByThread: {
        'dev-1::sess-run': {
          activeTabId: 'file:abc',
          updatedAt: 1,
          tabs: [{ id: 'file:abc', kind: 'file', title: 'router.ts' }],
        },
      },
    });
    return { catalog, projectId };
  };

  it('renders bare user message internal thread links with resolved title, live status, archived fallback, and short UUID', () => {
    const origin = window.location.origin;
    const { catalog } = buildSampleCatalog();
    const runUrl = `${origin}/threads/dev-1/sess-run`;
    const detailUrl = `${origin}/threads/dev-1/sess-run?worker=worker-1&tab=file:abc&line=42`;
    const archivedUrl = `${origin}/threads/dev-1/sess-arch?archived=1`;
    const unknownUrl = `${origin}/threads/dev-1/c0c0830e-cc38-46c0-be4b-135b5a6c7861`;
    const explicitBareUrl = `[${runUrl}](${runUrl})`;
    const customLabelUrl = `[that task](${detailUrl})`;
    const externalUrl = 'https://example.com/docs';
    const proxyUrl = `${origin}/proxy/health`;

    renderNode(
      <UserMessageMarkdown
        text={`Check ${runUrl} and ${detailUrl} and ${archivedUrl} and ${unknownUrl} and ${explicitBareUrl} and ${customLabelUrl} plus ${externalUrl} and ${proxyUrl}`}
      />,
      { catalog },
    );

    const anchors = Array.from(host.querySelectorAll<HTMLAnchorElement>('a'));
    expect(anchors).toHaveLength(8);

    const [runLink, detailLink, archivedLink, unknownLink, explicitBareLink, customLink, externalLink, proxyLink] =
      anchors;

    expect(runLink!.classList.contains('nara-internal-link')).toBe(true);
    expect(runLink!.classList.contains('is-custom-label')).toBe(false);
    expect(runLink!.getAttribute('href')).toBe(runUrl);
    expect(runLink!.querySelector('.nara-internal-link-label')?.textContent).toBe(
      'Fix cross-region session retry',
    );
    expect(runLink!.querySelector('.nara-internal-link-icon')?.getAttribute('data-status')).toBe('running');
    expect(runLink!.getAttribute('title')).toBe('Fix cross-region session retry · Mac Studio');

    expect(detailLink!.querySelector('.nara-internal-link-label')?.textContent).toBe(
      'Fix cross-region session retry',
    );
    expect(detailLink!.querySelector('.nara-internal-link-meta')?.textContent).toBe(
      'Reviewer · router.ts:42',
    );
    expect(detailLink!.textContent).toBe('Fix cross-region session retry · Reviewer · router.ts:42');

    expect(archivedLink!.querySelector('.nara-internal-link-label')?.textContent).toBe(
      'Legacy migration cleanup',
    );
    expect(archivedLink!.querySelector('.nara-internal-link-icon')?.getAttribute('data-status')).toBeNull();

    expect(unknownLink!.querySelector('.nara-internal-link-label')?.textContent).toBe('c0c0830e');
    expect(unknownLink!.querySelector('.nara-internal-link-label')?.classList.contains('is-fallback')).toBe(
      true,
    );
    expect(unknownLink!.getAttribute('title')).toBe(
      'Mac Studio · /threads/dev-1/c0c0830e-cc38-46c0-be4b-135b5a6c7861',
    );

    expect(explicitBareLink!.querySelector('.nara-internal-link-label')?.textContent).toBe(
      'Fix cross-region session retry',
    );

    expect(customLink!.classList.contains('nara-internal-link')).toBe(true);
    expect(customLink!.classList.contains('is-custom-label')).toBe(true);
    expect(customLink!.querySelector('.nara-internal-link-label')?.textContent).toBe('that task');
    expect(customLink!.querySelector('.nara-internal-link-meta')).toBeNull();
    expect(customLink!.querySelector('.nara-internal-link-icon')?.getAttribute('data-status')).toBe('needs-you');
    expect(customLink!.getAttribute('title')).toBe(
      'Fix cross-region session retry · Reviewer · router.ts:42 · Mac Studio',
    );

    expect(externalLink!.classList.contains('nara-internal-link')).toBe(false);
    expect(proxyLink!.classList.contains('nara-internal-link')).toBe(false);
  });

  it('renders route chips for buddies, automations, lazy projects, status, settings, usage, root, and cindy session deep links', () => {
    const origin = window.location.origin;
    const { catalog, projectId } = buildSampleCatalog();
    const projectSlug = projectId.split('::')[1]!;
    const routes = [
      '/threads',
      '/threads/archived',
      '/threads/dev-1/sess-run?tab=terminal',
      '/buddies',
      '/buddies/cindy',
      '/buddies/cindy/settings',
      '/buddies/dev-1/bot-dash',
      '/buddies/dev-1/bot-dash/settings/memory',
      '/buddies/dev-1/bot-dash/threads/dev-1/sess-buddy',
      '/automations',
      '/automations/dev-1/sched-1',
      '/projects',
      `/projects/dev-1/${projectSlug}`,
      '/status',
      '/status/sync',
      '/settings',
      '/settings/shortcuts',
      '/usage',
      '/',
      'cindy://session/sess-run?device=dev-1',
    ];
    const markdown = routes.map((href) => `[${href}](${href})`).join(' ');
    renderNode(
      <MarkdownProse text={markdown} mediaContext={{ executorId: 'dev-1', executorOnline: true }} />,
      { catalog },
    );

    const chips = Array.from(host.querySelectorAll<HTMLAnchorElement>('a.nara-internal-link'));
    const visibleChipText = (el: HTMLAnchorElement) => {
      const label = el.querySelector('.nara-internal-link-label')?.textContent ?? '';
      const meta = el.querySelector('.nara-internal-link-meta')?.textContent;
      return meta ? `${label} · ${meta}` : label;
    };
    expect(chips.map(visibleChipText)).toEqual([
      'Threads',
      'Recently archived',
      'Fix cross-region session retry · Terminal',
      'Buddies',
      'Cindy',
      'Cindy · Settings',
      'Dash',
      'Dash · Memory',
      'Morning triage',
      'Automations',
      'Nightly release audit',
      'Projects',
      'cindy',
      'Status',
      'Status · Sync',
      'Settings',
      'Settings · Shortcuts',
      'Usage',
      new URL(origin).host,
      'Fix cross-region session retry',
    ]);
    expect(chips[6]!.querySelector('.nara-buddy-avatar')).not.toBeNull();
    expect(chips[7]!.querySelector('.nara-buddy-avatar')).not.toBeNull();
    const automationIcon = chips[10]!.querySelector('.nara-internal-link-icon');
    expect(automationIcon?.classList.contains('is-running')).toBe(true);
    expect(automationIcon?.classList.contains('is-automation-running')).toBe(true);
    expect(automationIcon?.getAttribute('role')).toBe('img');
    expect(automationIcon?.getAttribute('aria-label')).toBe('Running');
    expect(chips[12]!.querySelector('.nara-project-icon')).not.toBeNull();
  });

  it('scopes workers to the owning lead (including remote workers), uses statusMode and thread projectIcon in lazy lookup, and formats untitled automations', () => {
    const lead = makeThread({
      id: 'dev-lead::lead-1',
      executorId: 'dev-lead',
      sessionId: 'lead-1',
      title: 'Release train',
    });
    const remoteWorker = makeThread({
      id: 'dev-remote::worker-r1',
      executorId: 'dev-remote',
      sessionId: 'worker-r1',
      title: 'Linux builder',
      orcaRole: 'worker',
      orcaRemoteLead: { leadDeviceId: 'dev-lead', leadSessionId: 'lead-1' },
    } as Partial<UnifiedThread> & Pick<UnifiedThread, 'id' | 'executorId' | 'sessionId' | 'title'>);
    const unrelatedLocal = makeThread({
      id: 'dev-lead::other-sess-1234',
      executorId: 'dev-lead',
      sessionId: 'other-sess-1234',
      title: 'Unrelated private thread',
    });
    const activeBuddyInArchivedList = makeThread({
      id: 'dev-lead::buddy-home',
      executorId: 'dev-lead',
      sessionId: 'buddy-home',
      title: 'Cindy',
      status: 'active',
      isBuddyThread: true,
    });
    const cachedActiveProjectThread = makeThread({
      id: 'dev-lead::proj-sess',
      executorId: 'dev-lead',
      sessionId: 'proj-sess',
      title: 'Shader work',
      status: 'active',
      workingDir: '/Users/dev/engine',
      projectDir: '/Users/dev/engine',
      projectName: 'engine',
      projectIcon: '🚀',
    });
    const untitledSchedule: UnifiedSchedule = {
      id: 'dev-lead::sched-blank',
      scheduleId: 'sched-blank',
      executorId: 'dev-lead',
      executorName: 'Mac Studio',
      executorOnline: true,
      name: '',
      prompt: 'ping',
      status: 'active',
      source: 'user',
      projectConfigId: null,
      cronExpr: '0 * * * *',
      timezone: 'UTC',
      recurring: true,
      manual: false,
      intervalMs: null,
      targetSessionId: null,
      targetThreadId: null,
      persistentSession: false,
      running: false,
    } as UnifiedSchedule;
    const projectId = makeProjectId('dev-lead', '/Users/dev/engine', 'darwin')!;
    const projectSlug = projectId.split('::')[1]!;
    const catalog = createInternalLinkCatalog({
      statusMode: 'archived',
      lookupLiveThread: () => undefined,
      threadById: new Map(),
      getCachedThreads: (status) =>
        status === 'active'
          ? [lead, remoteWorker, unrelatedLocal, cachedActiveProjectThread]
          : [activeBuddyInArchivedList],
      threads: [activeBuddyInArchivedList],
      buddies: [],
      schedules: [untitledSchedule],
      projects: [],
      projectCatalogs: new Map(),
      runners: [
        {
          deviceId: 'dev-lead',
          name: 'Mac Studio',
          online: true,
          remoteControlEnabled: true,
          platform: 'darwin',
        } as RunnerDevice,
      ],
      threadTabsByThread: {},
    });

    const urls = [
      '/threads/dev-lead/lead-1?worker=worker-r1',
      '/threads/dev-lead/lead-1?worker=other-sess-1234',
      '/threads/dev-lead/lead-1?tab=file:missing&line=9',
      `/projects/dev-lead/${projectSlug}`,
      '/automations/dev-lead/sched-blank',
      '/buddies/dev-lead/bot-live/threads/dev-lead/lead-1',
    ];
    renderNode(<MarkdownProse text={urls.map((u) => `[${u}](${u})`).join(' ')} />, {
      catalog: {
        ...catalog,
        lookupThread: (id) =>
          id === lead.id ? { thread: { ...lead, running: true }, live: true } : catalog.lookupThread(id),
        lookupBuddy: (id) =>
          id === 'dev-lead::bot-live'
            ? ({
                id: 'dev-lead::bot-live',
                botId: 'bot-live',
                executorId: 'dev-lead',
                name: 'Dash',
                avatar: 'cindy://avatar/preset/dash',
                avatarColor: null,
              } as BuddyProfile)
            : undefined,
      },
    });

    const chips = Array.from(host.querySelectorAll<HTMLAnchorElement>('a.nara-internal-link'));
    expect(chips[0]!.querySelector('.nara-internal-link-meta')?.textContent).toBe('Linux builder');
    expect(chips[0]!.querySelector('.nara-internal-link-icon')?.getAttribute('data-status')).toBeNull();
    expect(chips[1]!.querySelector('.nara-internal-link-meta')?.textContent).toBe('other-se');
    expect(chips[1]!.querySelector('.nara-internal-link-icon')?.getAttribute('data-status')).toBeNull();
    expect(chips[2]!.querySelector('.nara-internal-link-meta')).toBeNull();
    expect(chips[3]!.querySelector('.nara-internal-link-label')?.textContent).toBe('engine');
    expect(chips[3]!.querySelector('.nara-project-icon')?.textContent).toBe('🚀');
    expect(chips[4]!.querySelector('.nara-internal-link-label')?.textContent).toBe('Untitled automation');
    expect(chips[4]!.querySelector('.nara-internal-link-label')?.classList.contains('is-fallback')).toBe(false);
    expect(chips[4]!.querySelector('.nara-internal-link-icon')?.getAttribute('role')).toBeNull();
    expect(chips[5]!.querySelector('.nara-internal-link-icon')?.getAttribute('data-status')).toBe('running');
    expect(chips[5]!.getAttribute('title')).toBe('Dash · Release train · Mac Studio');
  });

  it('keeps linked images as plain anchors and preserves SPA navigation plus clean selection markdown', () => {
    const origin = window.location.origin;
    const onNavigate = vi.fn();
    const live = makeThread({
      id: 'dev-1::sess-1',
      executorId: 'dev-1',
      sessionId: 'sess-1',
      title: 'Deploy checklist',
      needsYou: true,
    });
    const url = `${origin}/threads/dev-1/sess-1`;
    renderNode(
      <>
        <UserMessageMarkdown text={`See ${url} now`} />
        <MarkdownProse
          text={`[![preview](https://example.com/pic.png)](/threads/dev-1/sess-1) [jump](#sec-1)`}
          mediaContext={{ executorId: 'dev-1', executorOnline: true }}
        />
      </>,
      { knownThreads: new Map([[live.id, live]]), onNavigate },
    );

    const chip = host.querySelector<HTMLAnchorElement>('a.nara-internal-link')!;
    expect(chip.textContent).toBe('Deploy checklist');
    expect(chip.querySelector('.nara-internal-link-icon')?.getAttribute('data-status')).toBe('needs-you');

    const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    act(() => {
      chip.dispatchEvent(click);
    });
    expect(click.defaultPrevented).toBe(true);
    expect(onNavigate).toHaveBeenCalledWith({
      route: { kind: 'threads', statusMode: 'active', threadId: 'dev-1::sess-1' },
      hash: '',
      href: '/threads/dev-1/sess-1',
    });

    const paragraph = host.querySelector('.nara-prose-user p')!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const copied = readSelectionContent(range, host);
    expect(copied.markdown).toBe(`See [Deploy checklist](${url}) now`);

    const proseLinks = Array.from(host.querySelectorAll<HTMLAnchorElement>('.nara-prose:not(.nara-prose-user) a'));
    expect(proseLinks).toHaveLength(2);
    expect(proseLinks[0]!.classList.contains('nara-internal-link')).toBe(false);
    expect(proseLinks[1]!.classList.contains('nara-internal-link')).toBe(false);
  });

  it('resolves roster worker aliases, percent-encoded bare URLs, migrated buddy tooltips, and escapes brackets in copied markdown', () => {
    const origin = window.location.origin;
    const lead = makeThread({
      id: 'dev-lead::lead-1',
      executorId: 'dev-lead',
      sessionId: 'lead-1',
      title: 'Check [a] \\ b] syntax',
    });
    const remoteWorkerThread = makeThread({
      id: 'dev-remote::remote-sess-9',
      executorId: 'dev-remote',
      sessionId: 'remote-sess-9',
      title: '美术',
      running: true,
      orcaRole: 'worker',
      orcaRemoteLead: { leadDeviceId: 'dev-lead', leadSessionId: 'lead-1' },
    } as Partial<UnifiedThread> & Pick<UnifiedThread, 'id' | 'executorId' | 'sessionId' | 'title'>);
    const rosterWorker: OrcaTeamWorker = {
      workerId: 'w-art',
      label: '美术',
      role: 'Artist',
      sessionId: 'proxy-sess-art',
      executionDevice: { deviceId: 'dev-remote', remoteSessionId: 'remote-sess-9' },
    } as OrcaTeamWorker;
    const reviewer = {
      workerId: 'w-review',
      label: 'frontend',
      role: 'reviewer',
      buddyName: 'Mimi',
      sessionId: 'sess-review',
      title: null,
    } as NaraOrcaTeamWorker;
    const migratedBuddy = {
      id: 'dev-new::bot-tap',
      botId: 'bot-tap',
      executorId: 'dev-new',
      executorName: 'New Mini',
      executorOnline: true,
      name: 'Tap',
      avatar: null,
      avatarColor: null,
      migratedMemberKeys: [{ executorId: 'dev-old', botId: 'bot-tap' }],
    } as BuddyProfile;
    const liveThreads = [lead, remoteWorkerThread];
    const catalog = createInternalLinkCatalog({
      statusMode: 'active',
      lookupLiveThread: (id) => liveThreads.find((t) => t.id === id),
      threadById: new Map(liveThreads.map((t) => [t.id, t])),
      getCachedThreads: () => [],
      threads: liveThreads,
      activeOrcaRoster: { leadThreadId: lead.id, workers: [rosterWorker, reviewer] },
      buddies: [migratedBuddy],
      schedules: [],
      projects: [],
      projectCatalogs: new Map(),
      runners: [
        { deviceId: 'dev-old', name: 'Old Mac', online: false, remoteControlEnabled: true } as RunnerDevice,
        { deviceId: 'dev-new', name: 'New Mini', online: true, remoteControlEnabled: true } as RunnerDevice,
        { deviceId: 'dev-lead', name: 'Lead Mac', online: true, remoteControlEnabled: true } as RunnerDevice,
      ],
      threadTabsByThread: {},
    });

    const encodedWorkerUrl = `${origin}/threads/dev-lead/lead-1?worker=%E7%BE%8E%E6%9C%AF`;
    const rosterSessionUrl = `${origin}/threads/dev-lead/lead-1?worker=proxy-sess-art`;
    const reviewerUrl = `${origin}/threads/dev-lead/lead-1?worker=w-review`;
    const staleBuddyUrl = `${origin}/buddies/dev-old/bot-tap`;
    const bracketThreadUrl = `${origin}/threads/dev-lead/lead-1`;

    renderNode(
      <>
        <MarkdownProse
          text={`[${origin}/threads/dev-lead/lead-1?worker=美术](${encodedWorkerUrl}) ${rosterSessionUrl} ${staleBuddyUrl} ${reviewerUrl}`}
        />
        <UserMessageMarkdown text={`See ${bracketThreadUrl}`} />
      </>,
      { catalog },
    );

    const chips = Array.from(host.querySelectorAll<HTMLAnchorElement>('a.nara-internal-link'));
    expect(chips).toHaveLength(5);
    expect(chips[3]!.querySelector('.nara-internal-link-meta')?.textContent).toBe('Mimi');
    expect(chips[0]!.classList.contains('is-custom-label')).toBe(false);
    expect(chips[0]!.querySelector('.nara-internal-link-meta')?.textContent).toBe('美术');
    expect(chips[0]!.querySelector('.nara-internal-link-icon')?.getAttribute('data-status')).toBe('running');

    expect(chips[1]!.querySelector('.nara-internal-link-meta')?.textContent).toBe('美术');
    expect(chips[1]!.querySelector('.nara-internal-link-icon')?.getAttribute('data-status')).toBe('running');

    expect(chips[2]!.querySelector('.nara-internal-link-label')?.textContent).toBe('Tap');
    expect(chips[2]!.getAttribute('title')).toBe('Tap · New Mini');

    const userParagraph = host.querySelector('.nara-prose-user p')!;
    const range = document.createRange();
    range.selectNodeContents(userParagraph);
    expect(readSelectionContent(range, host).markdown).toBe(
      `See [Check \\[a\\] \\\\ b\\] syntax](${bracketThreadUrl})`,
    );
  });

  it('names linked Workers like their rows, telling teammates apart', () => {
    const origin = window.location.origin;
    const lead = makeThread({ id: 'dev-1::lead', executorId: 'dev-1', sessionId: 'lead', title: 'Ship it' });
    const worker = (id: string, title: string) =>
      makeThread({ id: `dev-1::${id}`, executorId: 'dev-1', sessionId: id, title, orcaRole: 'worker' });
    const otherLead = makeThread({
      id: 'dev-1::lead-2',
      executorId: 'dev-1',
      sessionId: 'lead-2',
      title: 'Closed lead',
      orcaWorkers: [worker('s-a', 'Worker · 审校 · worker'), worker('s-b', 'Worker · 审校 · worker-2')],
    });
    const threads = [...otherLead.orcaWorkers!, lead, otherLead];
    const catalog = createInternalLinkCatalog({
      statusMode: 'active',
      lookupLiveThread: (id) => threads.find((thread) => thread.id === id),
      threadById: new Map(threads.map((thread) => [thread.id, thread])),
      getCachedThreads: () => [],
      threads,
      activeOrcaRoster: {
        leadThreadId: lead.id,
        workers: [
          { workerId: 'w-1', sessionId: 's-1', role: 'reviewer', label: 'reviewer' },
          { workerId: 'w-2', sessionId: 's-2', role: 'Review', label: 'review' },
        ] as NaraOrcaTeamWorker[],
      },
      buddies: [],
      schedules: [],
      projects: [],
      projectCatalogs: new Map(),
      runners: [],
      threadTabsByThread: {},
    });

    renderNode(
      <MarkdownProse
        text={[
          `${origin}/threads/dev-1/lead?worker=w-1`,
          `${origin}/threads/dev-1/lead?worker=w-2`,
          `${origin}/threads/dev-1/lead-2?worker=s-a`,
          `${origin}/threads/dev-1/lead-2?worker=s-b`,
        ].join(' ')}
      />,
      { catalog },
    );

    expect(
      Array.from(host.querySelectorAll('.nara-internal-link-meta'), (meta) => meta.textContent),
    ).toEqual(['Review #reviewer', 'Review #review', '审校', '审校 2']);
  });
});
