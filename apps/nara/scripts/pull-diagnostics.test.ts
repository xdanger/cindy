import { describe, expect, it } from 'vitest';
import {
  buildDateList,
  buildPrefixes,
  clusterDiagnosticEvents,
  escapeTerminalText,
  matchesKeyFilters,
  parseArgs,
  parseNdjsonLines,
  safeIsoTimestamp,
} from './pull-diagnostics.mjs';

describe('pull-diagnostics helpers', () => {
  it('builds UTC date ranges, rejects unsupported --since lookbacks, and creates scoped prefixes', () => {
    const now = new Date('2026-12-01T10:00:00Z');
    expect(buildDateList({ since: '', days: 3 }, now)).toEqual([
      '2026-11-29',
      '2026-11-30',
      '2026-12-01',
    ]);
    expect(buildDateList({ since: '2026-11-30', days: 1 }, now)).toEqual([
      '2026-11-30',
      '2026-12-01',
    ]);
    expect(() => buildDateList({ since: '2026-10-01', days: 1 }, now)).toThrow(/maximum supported 31-day/);
    expect(() => buildDateList({ since: '2026-12-05', days: 1 }, now)).toThrow(/future/);
    expect(buildPrefixes(['2026-12-01'], { region: 'cn', user: 'pp_1' })).toEqual([
      'v1/2026-12-01/cn/pp_1/',
    ]);
    expect(buildPrefixes(['2026-12-01'], { region: '', user: 'pp_1' })).toEqual([
      'v1/2026-12-01/',
    ]);
  });

  it('filters R2 object keys strictly by layout, region, and user', () => {
    const valid = 'v1/2026-12-01/cn/pp_xdanger/1700000000-abc123.ndjson';
    expect(matchesKeyFilters(valid, { region: '', user: '' })).toBe(true);
    expect(matchesKeyFilters(valid, { region: 'cn', user: 'pp_xdanger' })).toBe(true);
    expect(matchesKeyFilters(valid, { region: 'global', user: 'pp_xdanger' })).toBe(false);
    expect(matchesKeyFilters(valid, { region: 'cn', user: 'other' })).toBe(false);
    expect(matchesKeyFilters('v1/2026-12-01/cn/pp_xdanger/not-ndjson.txt', { region: '', user: '' })).toBe(false);
  });

  it('clusters similar errors, tolerates invalid timestamps, and escapes terminal control sequences', () => {
    const rawNdjson = [
      JSON.stringify({
        ts: 9e18, // out of Date range — must not throw in clusterDiagnosticEvents
        level: 'warn',
        category: 'transport-issue',
        message: 'Controller issue: \x1b[31mOFFLINE\x1b[0m\nspoof',
        accountId: 'pp_1',
        buildVersion: 'v1',
      }),
      JSON.stringify({
        ts: 1700000002000,
        level: 'error',
        category: 'sync-error',
        code: 'SYNC_TIMEOUT',
        message: 'Runner timeout after 15000ms on 12345678-1234-1234-1234-1234567890ab',
        accountId: 'pp_1',
        runnerId: 'mac_01',
        buildVersion: 'v1',
        meta: { repeatCount: 3 },
      }),
      JSON.stringify({
        ts: 1700000005000,
        level: 'error',
        category: 'sync-error',
        code: 'SYNC_TIMEOUT',
        message: 'Runner timeout after 18000ms on aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        accountId: 'pp_1',
        runnerId: 'mac_01',
        buildVersion: 'v2',
      }),
      'not-valid-json',
    ].join('\n');

    const rows = parseNdjsonLines(rawNdjson);
    expect(rows).toHaveLength(3);
    expect(safeIsoTimestamp(9e18)).toBeNull();
    expect(escapeTerminalText('hi\x1b[31mred\x1b[0m\r\nnext')).toBe('hired\\x0d\\x0anext');

    const summary = clusterDiagnosticEvents(rows);
    expect(summary.totalEvents).toBe(3);
    expect(summary.errorEvents).toBe(4);
    expect(summary.clusters).toHaveLength(2);
    expect(summary.clusters[0]).toMatchObject({
      level: 'error',
      category: 'sync-error',
      code: 'SYNC_TIMEOUT',
      count: 4,
      runnerIds: ['mac_01'],
      buildVersions: ['v1', 'v2'],
    });
    expect(summary.clusters[1]!.firstSeen).toBeNull();

    const errOnly = clusterDiagnosticEvents(rows, { errorsOnly: true });
    expect(errOnly.clusters).toHaveLength(1);
  });

  it('parses CLI flags including --start-after and validates region/date', () => {
    const parsed = parseArgs([
      '--days',
      '5',
      '--region',
      'cn',
      '--user',
      'pp_1',
      '--start-after',
      'v1/2026-12-01/cn/pp_1/100-abc.ndjson',
      '--errors-only',
      '--json',
    ]);
    expect(parsed.days).toBe(5);
    expect(parsed.region).toBe('cn');
    expect(parsed.user).toBe('pp_1');
    expect(parsed.startAfter).toBe('v1/2026-12-01/cn/pp_1/100-abc.ndjson');
    expect(parsed.errorsOnly).toBe(true);
    expect(parsed.json).toBe(true);
    expect(() => parseArgs(['--since', 'not-a-date'])).toThrow(/Invalid --since/);
    expect(() => parseArgs(['--region', 'eu'])).toThrow(/Invalid --region/);
  });
});
