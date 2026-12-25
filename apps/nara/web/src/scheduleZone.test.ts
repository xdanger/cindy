import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadLocaleCatalog, translate, type MessageKey, type SupportedLocale } from './i18n/core';
import { browserTimezone } from './scheduleEditing';
import { formatScheduleCadence } from './schedules';
import { foreignZoneNames, zonesShareClock } from './scheduleZone';

vi.mock('./scheduleEditing', () => ({ browserTimezone: vi.fn(() => 'America/Los_Angeles') }));

const browserIn = (zone: string) => vi.mocked(browserTimezone).mockReturnValue(zone);

const cadence = (
  patch: Partial<Parameters<typeof formatScheduleCadence>[0]> = {},
  locale: SupportedLocale = 'en',
) =>
  formatScheduleCadence(
    {
      manual: false,
      recurring: true,
      intervalMs: null,
      cronExpr: '0 9 * * *',
      hasWebhook: false,
      timezone: 'Asia/Shanghai',
      ...patch,
    },
    (key, params) => translate(locale, key as MessageKey, params),
    locale,
  );

beforeAll(() => loadLocaleCatalog('zh-CN'));
afterEach(() => browserIn('America/Los_Angeles'));

describe('automation time zones', () => {
  it('names the zone of a timed schedule set elsewhere', () => {
    expect(cadence()).toBe('Daily 09:00 (China Time)');
    expect(cadence({}, 'zh-CN')).toBe('每天 09:00（中国时间）');
    expect(cadence({ cronExpr: '0 9 * * 1-5' })).toBe('Weekdays 09:00 (China Time)');
    expect(cadence({ cronExpr: '0 9 1 1 *' })).toBe('0 9 1 1 * (China Time)');
    expect(cadence({ cronExpr: '30 */2 * * *' })).toBe('30 */2 * * * (China Time)');
    expect(cadence({ cronExpr: '30 * * * *', timezone: 'Asia/Kolkata' })).toBe('30 * * * * (India Time)');
    expect(cadence({ timezone: 'UTC' })).toBe('Daily 09:00 (UTC)');
    expect(cadence({ timezone: 'Etc/GMT-8' })).toBe('Daily 09:00 (GMT+8)');
  });

  it('stays quiet when the clock reads the same here', () => {
    browserIn('Asia/Kolkata');
    expect(cadence({ timezone: 'Asia/Calcutta' })).toBe('Daily 09:00');
    expect(cadence({ timezone: 'Asia/Kolkata' })).toBe('Daily 09:00');
    browserIn('Asia/Singapore');
    expect(cadence()).toBe('Daily 09:00');
  });

  it('tells apart zones that only agree for part of the year', () => {
    expect(zonesShareClock('America/Los_Angeles', 'America/Phoenix')).toBe(false);
    expect(zonesShareClock('Asia/Jerusalem', 'Europe/Athens', Date.UTC(2026, 11, 24))).toBe(false);
    expect(zonesShareClock('America/Havana', 'America/New_York', Date.UTC(2026, 11, 24))).toBe(false);
    expect(zonesShareClock('US/Pacific', 'America/Los_Angeles')).toBe(true);
  });

  it.each([
    [{ manual: true }, 'Manual'],
    [{ manual: true, hasWebhook: true }, 'Webhook'],
    [{ recurring: false }, 'One-time'],
    [{ intervalMs: 30 * 60_000 }, 'Every 30m'],
    [{ intervalMs: 86_400_000 }, 'Daily'],
    [{ cronExpr: '*/15 * * * *' }, 'Every 15m'],
    [{ cronExpr: '0 * * * *' }, 'Hourly'],
    [{ cronExpr: '0 */2 * * *' }, 'Every 2h'],
    [{ cronExpr: '' }, 'Manual'],
  ])('adds no zone where the cadence names no clock time: %o', (patch, text) => {
    expect(cadence(patch)).toBe(text);
  });

  it('leaves out a missing zone and shows an unknown one as stored', () => {
    expect(cadence({ timezone: '' })).toBe('Daily 09:00');
    expect(cadence({ timezone: null })).toBe('Daily 09:00');
    expect(cadence({ timezone: undefined })).toBe('Daily 09:00');
    expect(cadence({ timezone: 'Mars/Olympus_Mons' })).toBe('Daily 09:00 (Mars/Olympus Mons)');
  });

  it('names both zones, falling back to ids when their names collide', () => {
    expect(foreignZoneNames('Asia/Shanghai', 'en')).toEqual({ zone: 'China Time', browser: 'PT' });
    browserIn('Europe/Berlin');
    expect(foreignZoneNames('Africa/Algiers', 'de')).toEqual({ zone: 'Africa/Algiers', browser: 'Europe/Berlin' });
  });

  it('caches formatters and fixed-offset scans while refreshing localized names across intraday DST transitions', () => {
    const beforeDst = Date.UTC(2026, 2, 29, 0, 0);
    const afterDst = Date.UTC(2026, 2, 29, 2, 0);
    expect(foreignZoneNames('Etc/GMT-7', 'en', beforeDst)).toEqual({ zone: 'GMT+7', browser: 'PT' });
    const dtfSpy = vi.spyOn(Intl, 'DateTimeFormat');
    const formatSpy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    try {
      expect(foreignZoneNames('Etc/GMT-7', 'en', beforeDst + 60_000)).toEqual({ zone: 'GMT+7', browser: 'PT' });
      expect(dtfSpy).not.toHaveBeenCalled();
      expect(formatSpy.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      formatSpy.mockRestore();
      dtfSpy.mockRestore();
    }
    browserIn('Europe/Berlin');
    expect(foreignZoneNames('Africa/Algiers', 'de', beforeDst)).toEqual({
      zone: 'Africa/Algiers',
      browser: 'Europe/Berlin',
    });
    expect(foreignZoneNames('Africa/Algiers', 'de', afterDst)).toEqual({
      zone: 'MEZ (Algier)',
      browser: 'MEZ',
    });
  });

  it('formats multi-space interval crons without attaching a zone', () => {
    expect(cadence({ cronExpr: '0  * * * *' })).toBe('Hourly');
    expect(cadence({ cronExpr: '*  * * * *' })).toBe('Every minute');
    expect(cadence({ cronExpr: '0  */2 * * *' })).toBe('Every 2h');
    expect(cadence({ cronExpr: '0  9 * * *' })).toBe('Daily 09:00 (China Time)');
  });

  it('keys shared-clock scans by day bucket so results do not leak across days', () => {
    expect(zonesShareClock('America/Los_Angeles', 'America/New_York', Date.UTC(2026, 0, 1))).toBe(false);
    const formatSpy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    try {
      expect(zonesShareClock('America/Los_Angeles', 'America/New_York', Date.UTC(2026, 0, 1, 12))).toBe(false);
      expect(formatSpy).not.toHaveBeenCalled();
      expect(zonesShareClock('America/Los_Angeles', 'America/New_York', Date.UTC(2026, 0, 2))).toBe(false);
      expect(formatSpy).toHaveBeenCalled();
    } finally {
      formatSpy.mockRestore();
    }
  });
});
