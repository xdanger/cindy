import { describe, expect, it } from 'vitest';
import { BUILTIN_CINDY_BUDDY_ID } from './net/buddies';
import {
  formatNaraUrl,
  isOverlayRoute,
  isWorkspaceRoute,
  parseBackgroundWorkspaceUrl,
  parseNaraUrl,
  readOverlayHistoryMeta,
  resolveBackgroundWorkspaceRoute,
  resolveDefaultHomeRoute,
  routesEqual,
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
      {
        route: { kind: 'automations', scheduleId: 'dev-mac::sch-daily' },
        expected: '/automations/dev-mac/sch-daily',
      },
      { route: { kind: 'status', tab: 'sync' }, expected: '/status/sync' },
      { route: { kind: 'status', tab: 'push' }, expected: '/status/push' },
      { route: { kind: 'status', tab: 'logs' }, expected: '/status/logs' },
      { route: { kind: 'settings', section: 'general' }, expected: '/settings/general' },
      { route: { kind: 'settings', section: 'appearance' }, expected: '/settings/appearance' },
      { route: { kind: 'settings', section: 'shortcuts' }, expected: '/settings/shortcuts' },
      { route: { kind: 'settings', section: 'usage' }, expected: '/settings/usage' },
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
});
