import { describe, expect, it, vi } from 'vitest';
import { BUILTIN_CINDY_BUDDY_ID, mergeBuddiesAcrossRunners } from './net/buddies';
import type { BuddyProfile } from './types';
import { getOrcaWorkerRouteIds } from './orca';
import {
  NARA_HASH_ANCHOR_JUMP_EVENT,
  doesUrlTargetThread,
  formatNaraUrl,
  isHashOnlyHref,
  isOverlayRoute,
  isWorkspaceRoute,
  parseBackgroundWorkspaceUrl,
  parseNaraUrl,
  readOverlayHistoryMeta,
  resolveBackgroundWorkspaceRoute,
  resolveBuddyFromRoute,
  resolveBuddyRouteThreadId,
  resolveDefaultHomeRoute,
  resolveInternalNaraLink,
  routesEqual,
  scrollToDomFragment,
  writeRouteToHistory,
  type NaraRoute,
  type WorkspaceRoute,
} from './router';

describe('Nara URL router', () => {
  it('round-trips every canonical route cleanly without leaking encoded :: separators', () => {
    const cases: Array<{ route: NaraRoute; expected: string }> = [
      { route: { kind: 'root' }, expected: '/' },
      { route: { kind: 'buddy', buddyId: BUILTIN_CINDY_BUDDY_ID }, expected: '/buddies/cindy' },
      {
        route: {
          kind: 'buddy',
          buddyId: BUILTIN_CINDY_BUDDY_ID,
          threadId: 'dev-1::sess-cindy',
        },
        expected: '/buddies/cindy/threads/dev-1/sess-cindy',
      },
      {
        route: {
          kind: 'buddy',
          buddyId: BUILTIN_CINDY_BUDDY_ID,
          threadId: 'dev-1::sess-cindy',
          tabId: 'terminal',
        },
        expected: '/buddies/cindy/threads/dev-1/sess-cindy?tab=terminal',
      },
      {
        route: { kind: 'buddy', buddyId: 'dev-2::bot-clara' },
        expected: '/buddies/dev-2/bot-clara',
      },
      {
        route: {
          kind: 'buddy',
          buddyId: 'dev-2::bot-clara',
          threadId: 'dev-2::sess-clara',
        },
        expected: '/buddies/dev-2/bot-clara/threads/dev-2/sess-clara',
      },
      { route: { kind: 'threads', statusMode: 'active' }, expected: '/threads' },
      { route: { kind: 'threads', statusMode: 'archived' }, expected: '/threads/archived' },
      {
        route: { kind: 'threads', statusMode: 'active', threadId: 'dev-mac::sess-42' },
        expected: '/threads/dev-mac/sess-42',
      },
      {
        route: {
          kind: 'threads',
          statusMode: 'active',
          threadId: 'dev-mac::sess-42',
          tabId: 'files',
        },
        expected: '/threads/dev-mac/sess-42?tab=files',
      },
      {
        route: { kind: 'threads', statusMode: 'archived', threadId: 'dev-mac::sess-old' },
        expected: '/threads/dev-mac/sess-old?archived=1',
      },
      {
        route: {
          kind: 'threads',
          statusMode: 'archived',
          threadId: 'dev-mac::sess-old',
          tabId: 'artifacts',
        },
        expected: '/threads/dev-mac/sess-old?archived=1&tab=artifacts',
      },
      { route: { kind: 'status', tab: 'devices' }, expected: '/status/devices' },
      { route: { kind: 'automations' }, expected: '/automations' },
      { route: { kind: 'automations', view: 'new' }, expected: '/automations/new' },
      {
        route: { kind: 'automations', view: 'new', templateId: 'domain-radar' },
        expected: '/automations/new?template=domain-radar',
      },
      {
        route: { kind: 'automations', view: 'new', templateId: 'mine', deviceId: 'dev-mac' },
        expected: '/automations/new?template=mine&device=dev-mac',
      },
      {
        route: { kind: 'automations', view: 'new', copyId: 'dev-mac::sch-daily' },
        expected: '/automations/new?copy=dev-mac%3A%3Asch-daily',
      },
      {
        route: { kind: 'automations', view: 'edit', scheduleId: 'dev-mac::sch-daily' },
        expected: '/automations/dev-mac/sch-daily/edit',
      },
      {
        route: { kind: 'automations', scheduleId: 'dev-mac::sch-daily' },
        expected: '/automations/dev-mac/sch-daily',
      },
      { route: { kind: 'projects' }, expected: '/projects' },
      {
        // A project's URL carries a slug of its directory, never the directory itself.
        route: { kind: 'projects', projectId: 'dev-mac::1x2y3z' },
        expected: '/projects/dev-mac/1x2y3z',
      },
      { route: { kind: 'status', tab: 'sync' }, expected: '/status/sync' },
      { route: { kind: 'status', tab: 'push' }, expected: '/status/push' },
      { route: { kind: 'status', tab: 'logs' }, expected: '/status/logs' },
      { route: { kind: 'settings', section: 'general' }, expected: '/settings/general' },
      { route: { kind: 'settings', section: 'appearance' }, expected: '/settings/appearance' },
      { route: { kind: 'settings', section: 'plugins' }, expected: '/settings/plugins' },
      {
        route: {
          kind: 'settings',
          section: 'plugins',
          runnerId: 'dev-mac',
          pluginId: 'cindy-github',
        },
        expected: '/settings/plugins/dev-mac/cindy-github',
      },
      { route: { kind: 'settings', section: 'mcp' }, expected: '/settings/mcp' },
      { route: { kind: 'settings', section: 'shortcuts' }, expected: '/settings/shortcuts' },
      {
        route: {
          kind: 'plugin-page',
          runnerId: 'dev-mac',
          pluginId: 'cindy-github',
          surface: 'mainView',
        },
        expected: '/plugins/dev-mac/cindy-github/mainView',
      },
      {
        route: {
          kind: 'plugin-page',
          runnerId: 'dev-mac',
          pluginId: 'cindy-github',
          surface: 'panel',
        },
        expected: '/plugins/dev-mac/cindy-github/panel',
      },
      {
        route: {
          kind: 'plugin-page',
          runnerId: 'dev-mac',
          pluginId: 'cindy-github',
          surface: 'taskView',
        },
        expected: '/plugins/dev-mac/cindy-github/taskView',
      },
      { route: { kind: 'usage' }, expected: '/usage' },
    ];

    for (const { route, expected } of cases) {
      const formatted = formatNaraUrl(route);
      expect(formatted).toBe(expected);
      const url = new URL(formatted, 'https://runcindy.com');
      const parsed = parseNaraUrl(url.pathname, url.search);
      expect(routesEqual(parsed, route)).toBe(true);
    }
  });

  it('preserves dev ?demo= parameter across navigations and defaults bare section URLs', () => {
    expect(formatNaraUrl({ kind: 'status', tab: 'sync' }, '?demo=1')).toBe('/status/sync?demo=1');
    expect(formatNaraUrl({ kind: 'settings', section: 'shortcuts' }, '?demo=offline')).toBe(
      '/settings/shortcuts?demo=offline',
    );
    expect(parseNaraUrl('/status')).toEqual({ kind: 'status', tab: 'devices' });
    expect(parseNaraUrl('/settings')).toEqual({ kind: 'settings', section: 'general' });
    expect(parseNaraUrl('/settings/usage')).toEqual({ kind: 'usage' });
    expect(parseNaraUrl('/unknown/path')).toEqual({ kind: 'root' });
  });

  it('resolves the default home route to the threads list and omits primary chat ?tab= params', () => {
    expect(resolveDefaultHomeRoute()).toEqual({ kind: 'threads', statusMode: 'active' });
    expect(resolveDefaultHomeRoute('archived')).toEqual({
      kind: 'threads',
      statusMode: 'archived',
    });
    expect(
      formatNaraUrl({
        kind: 'threads',
        statusMode: 'active',
        threadId: 'dev-mac::sess-42',
        tabId: 'chat',
      }),
    ).toBe('/threads/dev-mac/sess-42');
    expect(parseNaraUrl('/threads/dev-mac/sess-42', '?tab=chat')).toEqual({
      kind: 'threads',
      statusMode: 'active',
      threadId: 'dev-mac::sess-42',
    });
    expect(parseNaraUrl('/threads', '?tab=terminal')).toEqual({
      kind: 'threads',
      statusMode: 'active',
    });
  });

  it('preserves the active workspace route behind Status/Settings overlays and falls back on direct deep links', () => {
    const activeThread: WorkspaceRoute = {
      kind: 'threads',
      statusMode: 'active',
      threadId: 'dev-mac::sess-42',
      tabId: 'terminal',
    };
    const activeBuddy: WorkspaceRoute = {
      kind: 'buddy',
      buddyId: BUILTIN_CINDY_BUDDY_ID,
      threadId: 'dev-mac::sess-cindy',
    };
    const activeAutomation: WorkspaceRoute = {
      kind: 'automations',
      scheduleId: 'dev-mac::sch-daily',
    };

    expect(isOverlayRoute({ kind: 'status', tab: 'devices' })).toBe(true);
    expect(isOverlayRoute({ kind: 'settings', section: 'appearance' })).toBe(true);
    expect(isOverlayRoute(activeThread)).toBe(false);
    expect(isOverlayRoute(activeAutomation)).toBe(false);
    expect(isWorkspaceRoute(activeThread)).toBe(true);
    expect(isWorkspaceRoute(activeAutomation)).toBe(true);
    expect(isWorkspaceRoute({ kind: 'settings', section: 'general' })).toBe(false);

    // Opening Status or Settings keeps the underlying thread/buddy/automation route intact
    expect(resolveBackgroundWorkspaceRoute({ kind: 'settings', section: 'general' }, activeThread)).toEqual(
      activeThread,
    );
    expect(resolveBackgroundWorkspaceRoute({ kind: 'status', tab: 'logs' }, activeBuddy)).toEqual(
      activeBuddy,
    );
    expect(
      resolveBackgroundWorkspaceRoute({ kind: 'settings', section: 'general' }, activeAutomation),
    ).toEqual(activeAutomation);
    // Landing directly on /settings/* or /status/* falls back to the default Threads route
    expect(resolveBackgroundWorkspaceRoute({ kind: 'settings', section: 'shortcuts' }, null)).toEqual({
      kind: 'threads',
      statusMode: 'active',
    });
    expect(
      resolveBackgroundWorkspaceRoute({ kind: 'status', tab: 'sync' }, null, 'archived'),
    ).toEqual({
      kind: 'threads',
      statusMode: 'archived',
    });

    // History metadata round-trips overlay backdrop URLs while rejecting non-workspace URLs
    expect(
      readOverlayHistoryMeta({
        naraOverlay: { openedInApp: true, backgroundUrl: '/threads/dev-mac/sess-42?tab=terminal' },
      }),
    ).toEqual({
      openedInApp: true,
      backgroundUrl: '/threads/dev-mac/sess-42?tab=terminal',
    });
    expect(readOverlayHistoryMeta({ naraOverlay: { openedInApp: 'yes' } })).toBeNull();
    expect(parseBackgroundWorkspaceUrl('/threads/dev-mac/sess-42?tab=terminal')).toEqual(activeThread);
    expect(parseBackgroundWorkspaceUrl('/settings/general')).toBeNull();
  });

  // Test value:
  // - Production entry & observable result: `parseNaraUrl`, `formatNaraUrl`, `routesEqual` round-trip `?worker=` on thread and buddy routes alongside `?archived=1` and `?tab=`.
  // - Rule basis: Nara URL routing invariant (selected Orca Worker survives reload and link sharing).
  // - Coverage gap: `?worker=` query parameter had no router test coverage.
  // - Minimal failing input: `/threads/dev-1/lead-1?worker=sess-w2&archived=1`.
  // - Tier: unit
  it('round-trips Orca worker query parameter on thread and buddy routes', () => {
    const parsedThread = parseNaraUrl('/threads/dev-1/lead-1', '?worker=sess-w2&archived=1&tab=files');
    expect(parsedThread).toEqual({
      kind: 'threads',
      statusMode: 'archived',
      threadId: 'dev-1::lead-1',
      tabId: 'files',
      workerId: 'sess-w2',
    });
    expect(formatNaraUrl(parsedThread)).toBe('/threads/dev-1/lead-1?archived=1&tab=files&worker=sess-w2');

    const parsedBuddy = parseNaraUrl('/buddies/cindy/threads/dev-1/lead-2', '?worker=sess-w3');
    expect(parsedBuddy).toEqual({
      kind: 'buddy',
      buddyId: BUILTIN_CINDY_BUDDY_ID,
      threadId: 'dev-1::lead-2',
      workerId: 'sess-w3',
    });
    expect(formatNaraUrl(parsedBuddy)).toBe('/buddies/cindy/threads/dev-1/lead-2?worker=sess-w3');

    expect(
      routesEqual(
        { kind: 'threads', statusMode: 'active', threadId: 'dev-1::lead-1', workerId: 'w1' },
        { kind: 'threads', statusMode: 'active', threadId: 'dev-1::lead-1', workerId: 'w2' },
      ),
    ).toBe(false);
    expect(
      routesEqual(
        { kind: 'threads', statusMode: 'active', threadId: 'dev-1::lead-1', workerId: 'w1' },
        { kind: 'threads', statusMode: 'active', threadId: 'dev-1::lead-1', workerId: 'w1' },
      ),
    ).toBe(true);
  });

  // Test value:
  // - Production entry & observable result: `resolveInternalNaraLink`, `isHashOnlyHref`, and `writeRouteToHistory` classify same-origin Nara SPA links vs external/non-SPA URLs and update history + hashchange cleanly without popping a new tab.
  // - Bug basis: Clicking a link to RunCindy itself (e.g. `https://runcindy.com/threads/...`) previously opened a new browser window/tab.
  // - Coverage gap: No router test covered internal link classification or explicit hash history updates.
  // - Minimal failing input: `resolveInternalNaraLink('https://runcindy.com/threads/dev-1/sess-1#msg=m-1', 'https://runcindy.com/threads/dev-1/other')`.
  // - Tier: unit
  it('classifies internal Nara SPA links versus external and non-SPA URLs', () => {
    const base = 'https://runcindy.com/threads/dev-1/current';

    const internalCases: Array<{
      href: string;
      route: NaraRoute;
      hash: string;
    }> = [
      {
        href: 'https://runcindy.com/threads/abbfe1/1c6a03',
        route: { kind: 'threads', statusMode: 'active', threadId: 'abbfe1::1c6a03' },
        hash: '',
      },
      {
        href: 'https://runcindy.com/threads/dev-1/sess-1?archived=1&tab=files&worker=w-2#msg=m-9',
        route: {
          kind: 'threads',
          statusMode: 'archived',
          threadId: 'dev-1::sess-1',
          tabId: 'files',
          workerId: 'w-2',
        },
        hash: '#msg=m-9',
      },
      {
        href: 'https://runcindy.com/buddies/cindy/threads/dev-1/sess-2',
        route: {
          kind: 'buddy',
          buddyId: BUILTIN_CINDY_BUDDY_ID,
          threadId: 'dev-1::sess-2',
        },
        hash: '',
      },
      {
        href: 'https://runcindy.com/automations/dev-1/sched-1',
        route: { kind: 'automations', scheduleId: 'dev-1::sched-1' },
        hash: '',
      },
      {
        href: 'https://runcindy.com/projects/dev-1/1x2y3z',
        route: { kind: 'projects', projectId: 'dev-1::1x2y3z' },
        hash: '',
      },
      {
        href: 'https://runcindy.com/status/sync',
        route: { kind: 'status', tab: 'sync' },
        hash: '',
      },
      {
        href: '/settings/appearance',
        route: { kind: 'settings', section: 'appearance' },
        hash: '',
      },
      {
        href: '/settings/plugins/dev-1/cindy-github',
        route: { kind: 'settings', section: 'plugins', runnerId: 'dev-1', pluginId: 'cindy-github' },
        hash: '',
      },
      {
        href: '/plugins/dev-1/cindy-github/mainView',
        route: { kind: 'plugin-page', runnerId: 'dev-1', pluginId: 'cindy-github', surface: 'mainView' },
        hash: '',
      },
      {
        href: '//runcindy.com/threads/dev-1/sess-3',
        route: { kind: 'threads', statusMode: 'active', threadId: 'dev-1::sess-3' },
        hash: '',
      },
      {
        href: 'https://runcindy.com/',
        route: { kind: 'root' },
        hash: '',
      },
    ];

    for (const tc of internalCases) {
      const resolved = resolveInternalNaraLink(tc.href, base);
      expect(resolved?.route).toEqual(tc.route);
      expect(resolved?.hash).toBe(tc.hash);
    }

    expect(
      resolveInternalNaraLink('/buddies/buddy%3Acindy/threads/dev-1/sess-1', base),
    ).toEqual({
      route: { kind: 'buddy', buddyId: BUILTIN_CINDY_BUDDY_ID, threadId: 'dev-1::sess-1' },
      hash: '',
      href: '/buddies/buddy%3Acindy/threads/dev-1/sess-1',
    });
    expect(resolveInternalNaraLink('/?preview-update=1', base)).toEqual({
      route: { kind: 'root' },
      hash: '',
      href: '/?preview-update=1',
      requiresReload: true,
    });
    const doubleSlashReload = resolveInternalNaraLink(
      'https://runcindy.com//settings/general?preview-update=1',
      base,
    );
    expect(doubleSlashReload).toEqual({
      route: { kind: 'settings', section: 'general' },
      hash: '',
      href: '/settings/general?preview-update=1',
      requiresReload: true,
    });
    expect(new URL(doubleSlashReload!.href, base).origin).toBe('https://runcindy.com');
    expect(
      resolveInternalNaraLink('https://runcindy.com/threads/dev-1/sess-1#:~:text=hello', base),
    ).toEqual({
      route: { kind: 'threads', statusMode: 'active', threadId: 'dev-1::sess-1' },
      hash: '#:~:text=hello',
      href: '/threads/dev-1/sess-1#:~:text=hello',
      requiresReload: true,
    });
    expect(resolveInternalNaraLink('/threads/dev-1/sess-1?demo=1', base)).toEqual({
      route: { kind: 'threads', statusMode: 'active', threadId: 'dev-1::sess-1' },
      hash: '',
      href: '/threads/dev-1/sess-1?demo=1',
      requiresReload: true,
    });

    const nonInternalHrefs = [
      '',
      '#msg=m-1',
      'https://example.com/threads/dev-1/sess-1',
      'http://runcindy.com/threads/dev-1/sess-1',
      'https://evil.runcindy.com/threads/dev-1/sess-1',
      'https://runcindy.com.evil.com/threads/dev-1/sess-1',
      '///evil.com/threads/dev-1/sess-1',
      '/\\evil.com/threads/dev-1/sess-1',
      'https://runcindy.com/proxy/health',
      'https://runcindy.com/api/state',
      'https://runcindy.com/assets/index.js',
      'https://runcindy.com/announcements.json',
      'https://runcindy.com/sw.js',
      '/settings/config.json',
      '/status/report.txt',
      '/threads/notes.md',
      '/automations/cron.json',
      '/projects/dev-1',
      '/projects/dev-1/work/app/src',
      '/buddies/readme.md',
      'threads/dev-1/sess-1',
      'mailto:hi@runcindy.com',
      'javascript:alert(1)',
    ];
    for (const href of nonInternalHrefs) {
      expect(resolveInternalNaraLink(href, base), href).toBeNull();
    }

    expect(isHashOnlyHref('#msg=m-1')).toBe(true);
    expect(isHashOnlyHref(' #section ')).toBe(true);
    expect(isHashOnlyHref('https://runcindy.com/threads/a/b#msg=m-1')).toBe(false);
    expect(isHashOnlyHref(undefined)).toBe(false);
  });

  it('writes explicit hashes to history and dispatches hashchange when the hash changes', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const loc = { pathname: '/threads/dev-1/sess-1', search: '', hash: '' };
    const pushState = vi.fn((_state: unknown, _title: string, url: string) => {
      const parsed = new URL(url, 'https://runcindy.com');
      loc.pathname = parsed.pathname;
      loc.search = parsed.search;
      loc.hash = parsed.hash;
    });
    const replaceState = vi.fn((_state: unknown, _title: string, url: string) => {
      const parsed = new URL(url, 'https://runcindy.com');
      loc.pathname = parsed.pathname;
      loc.search = parsed.search;
      loc.hash = parsed.hash;
    });
    const dispatchEvent = vi.fn();

    Object.defineProperty(globalThis, 'window', {
      value: {
        location: loc,
        history: { pushState, replaceState },
        addEventListener: vi.fn(),
        dispatchEvent,
      },
      configurable: true,
    });

    try {
      const route: NaraRoute = { kind: 'threads', statusMode: 'active', threadId: 'dev-1::sess-1' };
      writeRouteToHistory(route, false, null, { hash: '#msg=m-42' });
      expect(pushState).toHaveBeenCalledWith(null, '', '/threads/dev-1/sess-1#msg=m-42');
      expect(dispatchEvent).toHaveBeenCalledTimes(1);
      expect((dispatchEvent.mock.calls[0]![0] as Event).type).toBe('hashchange');

      // Re-clicking the same route + hash dispatches the explicit anchor-jump event without pushing a duplicate history entry
      writeRouteToHistory(route, false, null, { hash: '#msg=m-42' });
      expect(pushState).toHaveBeenCalledTimes(1);
      expect(dispatchEvent).toHaveBeenCalledTimes(2);
      expect((dispatchEvent.mock.calls[1]![0] as Event).type).toBe(NARA_HASH_ANCHOR_JUMP_EVENT);

      // Navigating to another thread with the same hash pushes history and notifies anchor listeners
      const otherRoute: NaraRoute = { kind: 'threads', statusMode: 'active', threadId: 'dev-1::sess-2' };
      writeRouteToHistory(otherRoute, false, null, { hash: '#msg=m-42' });
      expect(pushState).toHaveBeenCalledTimes(2);
      expect(pushState).toHaveBeenLastCalledWith(null, '', '/threads/dev-1/sess-2#msg=m-42');
      expect(dispatchEvent).toHaveBeenCalledTimes(3);
      expect((dispatchEvent.mock.calls[2]![0] as Event).type).toBe(NARA_HASH_ANCHOR_JUMP_EVENT);

      // Clearing the hash on the same thread also updates history and fires hashchange
      writeRouteToHistory(otherRoute, false, null, { hash: '' });
      expect(pushState).toHaveBeenLastCalledWith(null, '', '/threads/dev-1/sess-2');
      expect(dispatchEvent).toHaveBeenCalledTimes(4);
      expect((dispatchEvent.mock.calls[3]![0] as Event).type).toBe('hashchange');
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
      }
    }
  });

  // Test value:
  // - Production entry & observable result: `doesUrlTargetThread` binds `#msg=` URL fragments strictly to the matching primary or embedded Orca worker `ThreadView`.
  // - Bug basis: Navigating from thread A to `threadB#msg=...` dispatched `hashchange` before React swapped `activeThread`, causing thread A to paginate older history for thread B's anchor.
  // - Coverage gap: No test exercised thread/worker/lead URL matching for primary vs embedded `ThreadView`.
  // - Minimal failing input: `pathname="/threads/dev-1/sess-2"` evaluated against thread `dev-1::sess-1`, or `?worker=w-1` evaluated against the lead thread.
  // - Tier: unit
  it('binds URL thread targeting strictly to the destination primary or embedded worker thread', () => {
    const leadThread = { id: 'dev-1::lead-1', executorId: 'dev-1', sessionId: 'lead-1' };
    const localWorker = {
      id: 'dev-1::worker-1',
      executorId: 'dev-1',
      sessionId: 'worker-1',
      orcaLeadSessionId: 'lead-1',
    };
    const remoteWorker = {
      id: 'dev-2::worker-remote',
      executorId: 'dev-2',
      sessionId: 'worker-remote',
      orcaRemoteLead: { leadDeviceId: 'dev-1', leadSessionId: 'lead-1' },
    };

    expect(doesUrlTargetThread('/threads/dev-1/lead-1', '', leadThread, false)).toBe(true);
    expect(doesUrlTargetThread('/threads/dev-1/lead-2', '', leadThread, false)).toBe(false);
    expect(doesUrlTargetThread('/settings/general', '', leadThread, false)).toBe(false);
    expect(doesUrlTargetThread('/', '', leadThread, false)).toBe(true);
    expect(doesUrlTargetThread('/', '', localWorker, true)).toBe(false);

    // `?worker=` targets only the matching embedded worker of that lead, not the lead pane
    expect(doesUrlTargetThread('/threads/dev-1/lead-1', '?worker=worker-1', leadThread, false)).toBe(false);
    expect(doesUrlTargetThread('/threads/dev-1/lead-1', '?worker=worker-1', localWorker, true)).toBe(true);
    expect(doesUrlTargetThread('/threads/dev-1/lead-2', '?worker=worker-1', localWorker, true)).toBe(false);
    expect(doesUrlTargetThread('/threads/dev-1/lead-1', '?worker=worker-remote', remoteWorker, true)).toBe(true);
    expect(doesUrlTargetThread('/threads/dev-2/lead-1', '?worker=worker-remote', remoteWorker, true)).toBe(false);

    // Cross-device synthesized worker matches all roster aliases (sessionId, workerId, label, remoteSessionId)
    const synthesizedRemoteWorker = {
      id: 'dev-2::remote-sess-9',
      executorId: 'dev-2',
      sessionId: 'remote-sess-9',
    };
    const workerCtx = {
      leadThreadId: 'dev-1::lead-1',
      workerRouteIds: getOrcaWorkerRouteIds({
        workerId: 'w-art',
        sessionId: 'roster-sess-9',
        label: 'art',
        role: 'Designer',
        status: 'idle',
        focused: true,
        executionDevice: {
          deviceId: 'dev-2',
          reachable: true,
          remoteSessionId: 'remote-sess-9',
        },
      } as Parameters<typeof getOrcaWorkerRouteIds>[0]),
    };
    for (const alias of ['roster-sess-9', 'w-art', 'art', 'remote-sess-9']) {
      expect(
        doesUrlTargetThread('/threads/dev-1/lead-1', `?worker=${alias}`, synthesizedRemoteWorker, true, workerCtx),
        alias,
      ).toBe(true);
    }
    expect(
      doesUrlTargetThread('/threads/dev-1/lead-2', '?worker=art', synthesizedRemoteWorker, true, workerCtx),
    ).toBe(false);

    // Buddy home routes without a threadId target only the resolved primary thread for that Buddy
    const cindyCtx = { buddyRouteIds: [BUILTIN_CINDY_BUDDY_ID, 'cindy', 'dev-1::bot-cindy'] };
    expect(doesUrlTargetThread('/buddies/cindy', '', leadThread, false, cindyCtx)).toBe(true);
    expect(doesUrlTargetThread('/buddies/dev-1/bot-cindy', '', leadThread, false, cindyCtx)).toBe(true);
    expect(doesUrlTargetThread('/buddies/dev-2/bot-other', '', leadThread, false, cindyCtx)).toBe(false);
    expect(doesUrlTargetThread('/buddies/cindy', '', leadThread, false)).toBe(false);
    expect(doesUrlTargetThread('/buddies/cindy', '', localWorker, true, cindyCtx)).toBe(false);
  });

  // Test value:
  // - Production entry & observable result: `scrollToDomFragment` scrolls to ordinary `#element-id` targets (including lazily mounted headings) after SPA route navigation while ignoring `#msg=` thread anchors.
  // - Bug basis: Intercepting `/status/devices#nara-device-group-offline` via `pushState` suppressed native browser fragment scrolling.
  // - Coverage gap: Prior tests only exercised `#msg=` thread anchors, not ordinary DOM fragment IDs.
  // - Minimal failing input: Calling `scrollToDomFragment('#nara-device-group-offline')` when the target heading mounts asynchronously.
  // - Tier: unit
  it('scrolls to ordinary DOM fragments after SPA navigation and ignores #msg= anchors', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDocument = (globalThis as { document?: unknown }).document;
    const prevObserver = (globalThis as { MutationObserver?: unknown }).MutationObserver;
    const scrollIntoView = vi.fn();
    let mountedTarget: { scrollIntoView: ReturnType<typeof vi.fn> } | null = null;
    let observerCb: (() => void) | null = null;
    const disconnect = vi.fn();

    class FakeMutationObserver {
      constructor(cb: () => void) {
        observerCb = cb;
      }
      observe() {}
      disconnect() {
        disconnect();
      }
    }

    const loc = { pathname: '/status/devices', search: '', hash: '#nara-device-group-offline' };
    const listeners = new Map<string, Set<() => void>>();

    Object.defineProperty(globalThis, 'window', {
      value: {
        location: loc,
        addEventListener: (type: string, cb: () => void) => {
          const set = listeners.get(type) ?? new Set<() => void>();
          set.add(cb);
          listeners.set(type, set);
        },
        removeEventListener: (type: string, cb: () => void) => {
          listeners.get(type)?.delete(cb);
        },
        requestAnimationFrame: (cb: () => void) => {
          cb();
          return 1;
        },
        cancelAnimationFrame: vi.fn(),
        setTimeout: vi.fn(() => 1),
        clearTimeout: vi.fn(),
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: {
        body: {},
        getElementById: (id: string) =>
          id === 'nara-device-group-offline' ? mountedTarget : null,
        getElementsByName: () => [],
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'MutationObserver', {
      value: FakeMutationObserver,
      configurable: true,
    });

    try {
      // `#msg=` anchors are handled by ThreadView, not DOM fragment scrolling
      const cancelMsg = scrollToDomFragment('#msg=m-1');
      cancelMsg();
      expect(scrollIntoView).not.toHaveBeenCalled();

      // Ordinary fragment scrolls once the lazy target mounts while still on that URL
      const cancelFrag = scrollToDomFragment('#nara-device-group-offline');
      expect(scrollIntoView).not.toHaveBeenCalled();
      mountedTarget = { scrollIntoView };
      observerCb?.();
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledTimes(1);
      cancelFrag();

      // Leaving the URL via Back (`popstate`) cancels a pending deferred observer before the target mounts
      mountedTarget = null;
      const cancelAbandoned = scrollToDomFragment('#nara-device-group-offline');
      loc.pathname = '/threads/dev-1/sess-1';
      loc.hash = '';
      for (const cb of listeners.get('popstate') ?? []) cb();
      expect(disconnect).toHaveBeenCalledTimes(2);
      mountedTarget = { scrollIntoView };
      observerCb?.();
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      cancelAbandoned();
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
      if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document;
      else Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true });
      if (prevObserver === undefined) delete (globalThis as { MutationObserver?: unknown }).MutationObserver;
      else Object.defineProperty(globalThis, 'MutationObserver', { value: prevObserver, configurable: true });
    }
  });

  it('round-trips buddy settings overlay routes and resolves their background workspace', () => {
    const cindyDefault = parseNaraUrl('/buddies/cindy/settings');
    expect(cindyDefault).toEqual({
      kind: 'buddy-settings',
      buddyId: BUILTIN_CINDY_BUDDY_ID,
      section: 'profile',
    });
    expect(isOverlayRoute(cindyDefault)).toBe(true);
    expect(formatNaraUrl(cindyDefault)).toBe('/buddies/cindy/settings/profile');

    const cindyMemory = parseNaraUrl('/buddies/cindy/settings/memory', '?device=dev-mac&demo=1');
    expect(cindyMemory).toEqual({
      kind: 'buddy-settings',
      buddyId: BUILTIN_CINDY_BUDDY_ID,
      section: 'memory',
      deviceId: 'dev-mac',
    });
    expect(formatNaraUrl(cindyMemory, '?demo=1')).toBe(
      '/buddies/cindy/settings/memory?demo=1&device=dev-mac',
    );

    const customPerm = parseNaraUrl('/buddies/dev-2/bot-clara/settings/permissions');
    expect(customPerm).toEqual({
      kind: 'buddy-settings',
      buddyId: 'dev-2::bot-clara',
      section: 'permissions',
    });
    expect(formatNaraUrl(customPerm)).toBe('/buddies/dev-2/bot-clara/settings/permissions');

    expect(parseNaraUrl('/buddies/dev-2/bot-clara/settings/unknown')).toEqual({
      kind: 'buddy-settings',
      buddyId: 'dev-2::bot-clara',
      section: 'profile',
    });

    expect(resolveBackgroundWorkspaceRoute(customPerm, null)).toEqual({
      kind: 'buddy',
      buddyId: 'dev-2::bot-clara',
    });
    expect(
      resolveBackgroundWorkspaceRoute(customPerm, {
        kind: 'threads',
        statusMode: 'active',
        threadId: 'dev-1::sess-1',
      }),
    ).toEqual({
      kind: 'threads',
      statusMode: 'active',
      threadId: 'dev-1::sess-1',
    });

    const base = 'https://runcindy.com/threads';
    expect(
      resolveInternalNaraLink('/buddies/dev-2/bot-clara/settings/model', base)?.route,
    ).toEqual({
      kind: 'buddy-settings',
      buddyId: 'dev-2::bot-clara',
      section: 'model',
    });
    expect(resolveInternalNaraLink('/buddies/cindy/settings/invalid', base)).toBeNull();
    expect(routesEqual(cindyMemory, parseNaraUrl('/buddies/cindy/settings/memory', '?device=dev-mac'))).toBe(true);
    expect(routesEqual(cindyMemory, cindyDefault)).toBe(false);
    expect(parseNaraUrl('/buddies')).toEqual({
      kind: 'buddy',
      buddyId: BUILTIN_CINDY_BUDDY_ID,
      implicit: true,
    });
    expect(parseNaraUrl('/buddies/cindy')).toEqual({
      kind: 'buddy',
      buddyId: BUILTIN_CINDY_BUDDY_ID,
    });
  });

  it('resolves stale offline buddy routes to the active online host sharing botId and canonicalSessionId', () => {
    const makeBuddy = (overrides: Partial<BuddyProfile>): BuddyProfile => ({
      id: 'old-mac::tap',
      botId: 'tap',
      executorId: 'old-mac',
      executorName: 'Old Mac',
      executorOnline: false,
      name: 'Tap',
      description: null,
      avatar: null,
      avatarColor: null,
      status: 'active',
      canonicalSessionId: 'sess-shared',
      canonicalThreadId: 'old-mac::sess-shared',
      sessionIds: ['sess-shared'],
      lastActivityAt: 100,
      running: false,
      needsYou: false,
      ...overrides,
    });
    const offlineOld = makeBuddy({});
    const onlineNew = makeBuddy({
      id: 'new-mini::tap',
      executorId: 'new-mini',
      executorName: 'New Mini',
      executorOnline: true,
      canonicalThreadId: 'new-mini::sess-shared',
      lastActivityAt: 200,
    });
    expect(resolveBuddyFromRoute('old-mac::tap', [offlineOld, onlineNew])?.id).toBe('new-mini::tap');
    const merged = mergeBuddiesAcrossRunners([offlineOld, onlineNew]);
    const resolvedMerged = resolveBuddyFromRoute('old-mac::tap', merged)!;
    expect(resolvedMerged.id).toBe('new-mini::tap');
    expect(resolveBuddyRouteThreadId('old-mac::tap', 'old-mac::sess-shared', resolvedMerged)).toBe(
      'new-mini::sess-shared',
    );
    expect(resolveBuddyRouteThreadId('old-mac::tap', 'old-mac::sess-child', resolvedMerged)).toBe(
      'old-mac::sess-child',
    );
    const mergedCindy = mergeBuddiesAcrossRunners([
      makeBuddy({
        id: 'mac-a::cindy-default',
        botId: 'cindy-default',
        templateId: 'cindy',
        executorId: 'mac-a',
        executorOnline: true,
        canonicalSessionId: 'sess-shared',
        canonicalThreadId: 'mac-a::sess-shared',
        sessionIds: ['sess-shared'],
        lastActivityAt: 300,
      }),
      makeBuddy({
        id: 'mac-b::cindy-default',
        botId: 'cindy-default',
        templateId: 'cindy',
        executorId: 'mac-b',
        executorOnline: true,
        canonicalSessionId: 'sess-shared',
        canonicalThreadId: 'mac-b::sess-shared',
        sessionIds: ['sess-shared'],
        lastActivityAt: 100,
      }),
    ])[0]!;
    expect(resolveBuddyRouteThreadId('mac-b::cindy-default', 'mac-b::sess-shared', mergedCindy)).toBe(
      'mac-b::sess-shared',
    );

    const cloudMigratedOnline = makeBuddy({
      id: 'siena::ruk',
      botId: 'ruk',
      executorId: 'siena',
      executorName: 'siena',
      executorOnline: true,
      canonicalSessionId: 'sess-siena',
      canonicalThreadId: 'siena::sess-siena',
      sessionIds: ['sess-siena'],
    });
    const cloudMigratedOffline = makeBuddy({
      id: 'evora::ruk',
      botId: 'ruk',
      executorId: 'evora',
      executorName: 'evora',
      executorOnline: false,
      canonicalSessionId: 'sess-evora',
      canonicalThreadId: 'evora::sess-evora',
      sessionIds: ['sess-evora'],
    });
    expect(resolveBuddyFromRoute('evora::ruk', [cloudMigratedOffline, cloudMigratedOnline])?.id).toBe('siena::ruk');
    const mergedCloud = mergeBuddiesAcrossRunners([cloudMigratedOffline, cloudMigratedOnline]);
    const resolvedCloud = resolveBuddyFromRoute('evora::ruk', mergedCloud)!;
    expect(resolvedCloud.id).toBe('siena::ruk');
    expect(resolveBuddyRouteThreadId('evora::ruk', 'evora::sess-evora', resolvedCloud)).toBe('siena::sess-siena');
    expect(resolveBuddyRouteThreadId('evora::ruk', 'evora::task-1', resolvedCloud)).toBe('evora::task-1');
    expect(resolveBuddyFromRoute('evora::ruk', [cloudMigratedOnline])?.id).toBe('siena::ruk');

    const distinctBotOnline = makeBuddy({
      id: 'new-mini::other',
      botId: 'other',
      executorId: 'new-mini',
      executorOnline: true,
      canonicalSessionId: 'sess-other',
      canonicalThreadId: 'new-mini::sess-other',
    });
    expect(resolveBuddyFromRoute('old-mac::tap', [offlineOld, distinctBotOnline])?.id).toBe('old-mac::tap');
  });
});
