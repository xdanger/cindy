import { isTimezone, zoneOffsetAt } from './cronFires';
import { modernLocaleOf, type SupportedLocale } from './i18n/core';
import { browserTimezone } from './scheduleEditing';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const DAYS_AHEAD = 366;
const OFFSET_NAME = /^(?:GMT|UTC)(?:[+\-\u2212]|$)/;

const MAX_ZONE_CACHE_ENTRIES = 512;
const sharedClocks = new Map<string, boolean>();
const singleOffsetZones = new Map<string, boolean>();
const zoneNameFormatters = new Map<string, { format: Intl.DateTimeFormat; isUtc: boolean }>();

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= MAX_ZONE_CACHE_ENTRIES) {
    cache.clear();
  }
  cache.set(key, value);
}

function dayBucketOf(now: number): number {
  return Math.floor(now / DAY_MS);
}

function everyDayAhead(now: number, holds: (at: number) => boolean): boolean {
  for (let day = 0; day <= DAYS_AHEAD; day += 1) {
    if (!holds(now + day * DAY_MS)) return false;
  }
  return true;
}

function keepsOneOffset(zone: string, now: number): boolean {
  const key = `${dayBucketOf(now)}\0${zone}`;
  let constant = singleOffsetZones.get(key);
  if (constant === undefined) {
    const offset = zoneOffsetAt(zone, now);
    constant = everyDayAhead(now, (at) => zoneOffsetAt(zone, at) === offset);
    setBoundedCache(singleOffsetZones, key, constant);
  }
  return constant;
}

export function zonesShareClock(first: string, second: string, now = Date.now()): boolean {
  if (first === second) return true;
  if (!isTimezone(first) || !isTimezone(second)) return false;
  const key = `${dayBucketOf(now)}\0${first}\0${second}`;
  let shared = sharedClocks.get(key);
  if (shared === undefined) {
    const agree = (at: number) => zoneOffsetAt(first, at) === zoneOffsetAt(second, at);
    const changesBefore = (at: number) => zoneOffsetAt(first, at) !== zoneOffsetAt(first, at - DAY_MS);
    shared = everyDayAhead(
      now,
      (at) =>
        agree(at) &&
        (!changesBefore(at) || Array.from({ length: 24 }, (_, hour) => at - hour * HOUR_MS).every(agree)),
    );
    setBoundedCache(sharedClocks, key, shared);
  }
  return shared;
}

export function zoneIdLabel(zone: string): string {
  return zone.replaceAll('_', ' ');
}

function zoneNameFormatterFor(
  zone: string,
  locale: SupportedLocale,
): { format: Intl.DateTimeFormat; isUtc: boolean } {
  const key = `${locale}\0${zone}`;
  let entry = zoneNameFormatters.get(key);
  if (!entry) {
    const format = new Intl.DateTimeFormat(modernLocaleOf(locale), {
      timeZone: zone,
      timeZoneName: 'shortGeneric',
    });
    const resolved = format.resolvedOptions().timeZone;
    entry = { format, isUtc: resolved === 'UTC' || resolved === 'Etc/UTC' };
    setBoundedCache(zoneNameFormatters, key, entry);
  }
  return entry;
}

function localizedZoneName(zone: string, locale: SupportedLocale, now: number): string {
  if (!isTimezone(zone)) return zoneIdLabel(zone);
  try {
    const { format, isUtc } = zoneNameFormatterFor(zone, locale);
    if (isUtc) return 'UTC';
    const name = format.formatToParts(now).find((part) => part.type === 'timeZoneName')?.value.trim();
    if (!name) return zoneIdLabel(zone);
    if (OFFSET_NAME.test(name) && !keepsOneOffset(zone, now)) return zoneIdLabel(zone);
    return name;
  } catch {
    return zoneIdLabel(zone);
  }
}

export interface ForeignZoneNames {
  zone: string;
  browser: string;
}

export function foreignZoneNames(
  timezone: string | null | undefined,
  locale: SupportedLocale,
  now = Date.now(),
): ForeignZoneNames | null {
  const zone = timezone?.trim();
  if (!zone) return null;
  const browser = browserTimezone();
  if (zonesShareClock(zone, browser, now)) return null;
  const names = {
    zone: localizedZoneName(zone, locale, now),
    browser: localizedZoneName(browser, locale, now),
  };
  return names.zone === names.browser ? { zone: zoneIdLabel(zone), browser: zoneIdLabel(browser) } : names;
}
