import { useI18n, type SupportedLocale } from '../i18n';
import { modernLocaleOf } from '../i18n/locales';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Translate = ReturnType<typeof useI18n>['t'];

const UNSPACED_DURATION_LOCALES = new Set(['zh', 'ja']);

/** The two largest units, which is as precise as a quota countdown needs. */
export function formatCountdown(ms: number, t: Translate, locale: SupportedLocale): string {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  const days = (n: number) => t('usage.duration.days', { n });
  const hours = (n: number) => t('usage.duration.hours', { n });
  const mins = (n: number) => t('usage.duration.minutes', { n });
  const join = (major: string, minor: string | null) =>
    minor === null
      ? major
      : `${major}${UNSPACED_DURATION_LOCALES.has(modernLocaleOf(locale).split('-')[0]!) ? '' : ' '}${minor}`;
  if (minutes < 60) return mins(minutes);
  if (minutes < 24 * 60) {
    const rest = minutes % 60;
    return join(hours(Math.floor(minutes / 60)), rest > 0 ? mins(rest) : null);
  }
  const hoursTotal = Math.round(ms / HOUR);
  const rest = hoursTotal % 24;
  return join(days(Math.floor(hoursTotal / 24)), rest > 0 ? hours(rest) : null);
}
