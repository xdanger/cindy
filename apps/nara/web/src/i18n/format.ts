/**
 * Locale-aware Intl formatting helpers for Nara.
 *
 * All Intl calls resolve through `modernLocaleOf(locale)` so Classical Chinese
 * editions (`zh-Hant-x-lzh` / `zh-Hans-x-lzh`) format dates, numbers, lists,
 * and plurals using their modern Chinese base (`zh-TW` / `zh-CN`) rather than
 * falling back to English.
 *
 * Intl formatter instances are cached per locale so high-frequency tables
 * (such as the 150-row connection log view) avoid repeated constructor overhead.
 */

import { modernLocaleOf, type SupportedLocale } from './locales';

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CASED_PRIMARY_LOCALES = new Set(['en', 'es', 'fr', 'de', 'pt']);
const IDEOGRAPHIC_COMMA_LOCALES = new Set(['zh', 'ja']);

const clockFormatterCache = new Map<string, Intl.DateTimeFormat>();
const isoDateFormatterCache = new Map<string, Intl.DateTimeFormat>();
const numberFormatterCache = new Map<string, Intl.NumberFormat>();
const pluralRulesCache = new Map<string, Intl.PluralRules>();

function toIntlLocale(locale: SupportedLocale): string {
  return modernLocaleOf(locale);
}

function getCachedNumberFormatter(
  intlLocale: string,
  minFraction: number,
  maxFraction: number,
): Intl.NumberFormat | null {
  const key = `${intlLocale}|${minFraction}|${maxFraction}`;
  const cached = numberFormatterCache.get(key);
  if (cached) return cached;
  try {
    const formatter = new Intl.NumberFormat(intlLocale, {
      minimumFractionDigits: minFraction,
      maximumFractionDigits: maxFraction,
    });
    numberFormatterCache.set(key, formatter);
    return formatter;
  } catch {
    return null;
  }
}

export function formatLocalizedNumber(
  value: number,
  locale: SupportedLocale,
  options?: Intl.NumberFormatOptions,
): string {
  if (!Number.isFinite(value)) return '0';
  const intlLocale = toIntlLocale(locale);
  try {
    if (!options) {
      return getCachedNumberFormatter(intlLocale, 0, 3)?.format(value) ?? String(value);
    }
    return new Intl.NumberFormat(intlLocale, options).format(value);
  } catch {
    return String(value);
  }
}

export function formatLocalizedBytes(bytes: number, locale: SupportedLocale = 'en'): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const intlLocale = toIntlLocale(locale);
  if (bytes < 1024) {
    const num = getCachedNumberFormatter(intlLocale, 0, 0)?.format(Math.round(bytes)) ?? String(Math.round(bytes));
    return `${num} B`;
  }
  if (bytes < 1024 * 1024) {
    const val = bytes / 1024;
    const num = getCachedNumberFormatter(intlLocale, 1, 1)?.format(val) ?? val.toFixed(1);
    return `${num} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    const val = bytes / (1024 * 1024);
    const num = getCachedNumberFormatter(intlLocale, 1, 1)?.format(val) ?? val.toFixed(1);
    return `${num} MB`;
  }
  const val = bytes / (1024 * 1024 * 1024);
  const num = getCachedNumberFormatter(intlLocale, 2, 2)?.format(val) ?? val.toFixed(2);
  return `${num} GB`;
}

/**
 * Formats an ISO calendar date (`YYYY-MM-DD`) in UTC so local time zones never
 * shift the publication date by a day.
 */
export function formatLocalizedIsoDate(isoDate: string, locale: SupportedLocale): string {
  const match = ISO_DATE_RE.exec(isoDate.trim());
  if (!match) return isoDate;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    return isoDate;
  }
  const intlLocale = toIntlLocale(locale);
  try {
    let formatter = isoDateFormatterCache.get(intlLocale);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(intlLocale, {
        dateStyle: 'medium',
        timeZone: 'UTC',
      });
      isoDateFormatterCache.set(intlLocale, formatter);
    }
    return formatter.format(utcDate);
  } catch {
    return isoDate;
  }
}

/**
 * Formats a diagnostic clock timestamp with millisecond precision (`HH:MM:SS.mmm`)
 * using a cached `Intl.DateTimeFormat` per locale.
 */
export function formatLocalizedClock(ts: number | null | undefined, locale: SupportedLocale): string {
  if (!ts || !Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  const intlLocale = toIntlLocale(locale);
  try {
    let formatter = clockFormatterCache.get(intlLocale);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(intlLocale, {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        fractionalSecondDigits: 3,
        hour12: false,
      });
      clockFormatterCache.set(intlLocale, formatter);
    }
    return formatter.format(d);
  } catch {
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const ms = String(d.getMilliseconds()).padStart(3, '0');
    return `${hh}:${mm}:${ss}.${ms}`;
  }
}

/**
 * Formats a list of short discrete items (such as task tags) with an explicit
 * locale-appropriate delimiter so multi-word and CJK items never run together.
 */
export function formatLocalizedList(
  items: readonly string[],
  locale: SupportedLocale,
): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0]!;
  const primary = toIntlLocale(locale).split('-')[0]?.toLowerCase() ?? '';
  const separator = IDEOGRAPHIC_COMMA_LOCALES.has(primary) ? '、' : ', ';
  return items.join(separator);
}

/**
 * Resolves the CLDR cardinal plural category for `count` in `locale`.
 */
export function selectPluralCategory(count: number, locale: SupportedLocale): Intl.LDMLPluralRule {
  const intlLocale = toIntlLocale(locale);
  try {
    let rules = pluralRulesCache.get(intlLocale);
    if (!rules && typeof Intl !== 'undefined' && typeof Intl.PluralRules === 'function') {
      rules = new Intl.PluralRules(intlLocale);
      pluralRulesCache.set(intlLocale, rules);
    }
    if (rules) return rules.select(count);
  } catch {
    // Fall through to simple cardinal check
  }
  return count === 1 ? 'one' : 'other';
}

/**
 * Capitalizes the first character of a sentence for Latin/cased locales
 * (`en`, `es`, `fr`, `de`, `pt-PT`, `pt-BR`), leaving CJK scripts untouched.
 */
export function capitalizeFirstLocalized(text: string, locale: SupportedLocale): string {
  if (!text) return text;
  const primary = modernLocaleOf(locale).split('-')[0]?.toLowerCase() ?? '';
  if (!CASED_PRIMARY_LOCALES.has(primary)) return text;
  const first = text.charAt(0);
  return first.toLocaleUpperCase(toIntlLocale(locale)) + text.slice(1);
}
