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

export function formatMoney(value: number, symbol: string, locale: SupportedLocale): string {
  if (value > 0 && value < 0.01) {
    return `<${symbol}${formatLocalizedNumber(0.01, locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }
  const digits = value >= 100 ? 0 : 2;
  return `${symbol}${formatLocalizedNumber(value, locale, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

export function formatCurrencyAmount(amount: string, currency: string, locale: SupportedLocale): string {
  const options = { style: 'currency', currency } as const;
  const fraction = amount.split('.')[1]?.replace(/0+$/, '').length ?? 0;
  try {
    const intlLocale = modernLocaleOf(locale);
    const digits = new Intl.NumberFormat(intlLocale, options).resolvedOptions().maximumFractionDigits ?? 2;
    return new Intl.NumberFormat(intlLocale, {
      ...options,
      maximumFractionDigits: Math.max(digits, fraction),
    }).format(Number(amount) === 0 ? 0 : (amount as `${number}`));
  } catch {
    return `${currency} ${amount}`;
  }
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
