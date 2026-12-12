import type { MessageKey, SupportedLocale } from '../i18n';
import { formatLocalizedNumber } from '../i18n/format';
import { modernLocaleOf } from '../i18n/locales';
import type { UsageWindow } from '../providerUsage';

export function formatWindowUnit(
  value: number,
  unit: 'day' | 'hour' | 'minute',
  locale: SupportedLocale,
): string {
  try {
    return new Intl.NumberFormat(modernLocaleOf(locale), {
      style: 'unit',
      unit,
      unitDisplay: 'narrow',
      maximumFractionDigits: 0,
    }).format(value);
  } catch {
    return `${value}${unit[0]}`;
  }
}

export function formatWindowLength(minutes: number, locale: SupportedLocale): string {
  if (minutes <= 0) return formatWindowUnit(1, 'hour', locale);
  if (minutes % 1440 === 0) return formatWindowUnit(minutes / 1440, 'day', locale);
  if (minutes % 60 === 0) return formatWindowUnit(minutes / 60, 'hour', locale);
  return formatWindowUnit(minutes, 'minute', locale);
}

export function formatUsageWindowName(
  window: UsageWindow,
  t: (key: MessageKey) => string,
  locale: SupportedLocale,
): string {
  if (window.kind === 'scoped') {
    return window.label ?? formatWindowLength(window.windowMinutes, locale);
  }
  if (window.kind === 'week') return t('usage.window.week');
  if (window.kind === 'month') {
    return t(window.label === 'code' ? 'usage.window.monthCode' : 'usage.window.month');
  }
  return formatWindowLength(window.windowMinutes, locale);
}

export function formatUsagePercent(value: number, locale: SupportedLocale): string {
  return formatLocalizedNumber(Math.round(value) / 100, locale, {
    style: 'percent',
    maximumFractionDigits: 0,
  });
}

export function formatUsageDateTime(ms: number, locale: SupportedLocale): string {
  try {
    return new Intl.DateTimeFormat(modernLocaleOf(locale), {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(ms);
  } catch {
    return new Date(ms).toLocaleString();
  }
}
