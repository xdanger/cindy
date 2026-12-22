import type { MessageKey } from './i18n';

type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const STEPS: ReadonlyArray<{ limit: number; unit: number; key: MessageKey }> = [
  { limit: HOUR, unit: MINUTE, key: 'time.compact.minute' },
  { limit: DAY, unit: HOUR, key: 'time.compact.hour' },
  { limit: 7 * DAY, unit: DAY, key: 'time.compact.day' },
  { limit: 30 * DAY, unit: 7 * DAY, key: 'time.compact.week' },
  { limit: 365 * DAY, unit: 30 * DAY, key: 'time.compact.month' },
];

export function formatCompactAge(
  timestampMs: number | null | undefined,
  nowMs: number,
  t: TranslateFn,
): string | null {
  if (!timestampMs || !Number.isFinite(timestampMs)) return null;
  const elapsed = Math.max(0, nowMs - timestampMs);
  if (elapsed < MINUTE) return t('time.compact.now');
  const step = STEPS.find((item) => elapsed < item.limit);
  if (!step) return t('time.compact.year', { count: Math.floor(elapsed / (365 * DAY)) });
  return t(step.key, { count: Math.floor(elapsed / step.unit) });
}
