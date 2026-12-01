import { describe, expect, it } from 'vitest';
import { BUILTIN_CINDY_BUDDY_ID } from './net/buddies';
import {
  formatNaraUrl,
  parseNaraUrl,
  resolveDefaultHomeRoute,
  routesEqual,
  type NaraRoute,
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
});
