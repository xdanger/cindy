import {
  updateDraftCronExpr,
  updateDraftIntervalMinutes,
  updateDraftRunMode,
  type MobileScheduleDraft,
} from '@cindy/maker-shared/schedule-form';

export interface ScheduleRepeat {
  cronExpr: string;
  timezone: string;
  intervalMs: number | null;
  manual: boolean;
}

export type ScheduleWhenKind = 'interval' | 'daily' | 'weekly' | 'monthly' | 'manual' | 'custom';

export interface ScheduleWhen {
  kind: ScheduleWhenKind;
  minutes: number;
  time: string;
  weekdays: number[];
  monthDay: number;
}

export const INTERVAL_CHOICES = [5, 10, 15, 30, 60, 120, 180, 240, 360, 720] as const;

const DEFAULTS: Omit<ScheduleWhen, 'kind'> = {
  minutes: 60,
  time: '09:00',
  weekdays: [1, 2, 3, 4, 5],
  monthDay: 1,
};

const pad = (value: number) => String(value).padStart(2, '0');

export function readWeekdays(token: string): number[] | null {
  const days = new Set<number>();
  for (const part of token.split(',')) {
    const match = /^0*([0-7])(?:-0*([0-7]))?$/.exec(part);
    if (!match) return null;
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    if (from > to) return null;
    for (let day = from; day <= to; day += 1) days.add(day % 7);
  }
  return [...days].sort((a, b) => a - b);
}

function writeWeekdays(days: readonly number[]): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  if (sorted.length === 0) return '*';
  const first = sorted[0]!;
  const last = sorted.at(-1)!;
  return sorted.length > 2 && last - first === sorted.length - 1 ? `${first}-${last}` : sorted.join(',');
}

export function readScheduleWhen(draft: MobileScheduleDraft): ScheduleWhen {
  if (draft.runMode === 'manual') return { ...DEFAULTS, kind: 'manual' };
  if (draft.intervalMinutes) {
    return { ...DEFAULTS, kind: 'interval', minutes: Number(draft.intervalMinutes) };
  }
  if (draft.sourceIntervalMs && !draft.intervalMinutesTouched) {
    return { ...DEFAULTS, kind: 'interval', minutes: draft.sourceIntervalMs / 60_000 };
  }
  const [minute, hour, day, month, weekday] = draft.cronExpr.trim().split(/\s+/);
  const isNumber = (token: string | undefined, max: number) =>
    token !== undefined && /^\d+$/.test(token) && Number(token) <= max;
  if (!isNumber(minute, 59) || !isNumber(hour, 23) || month !== '*') {
    return { ...DEFAULTS, kind: 'custom' };
  }
  const at = { ...DEFAULTS, time: `${pad(Number(hour))}:${pad(Number(minute))}` };
  if (day === '*' && weekday === '*') return { ...at, kind: 'daily' };
  if (day === '*' && weekday) {
    const weekdays = readWeekdays(weekday);
    if (weekdays) return { ...at, kind: 'weekly', weekdays };
  }
  if (weekday === '*' && isNumber(day, 31) && Number(day) > 0) {
    return { ...at, kind: 'monthly', monthDay: Number(day) };
  }
  return { ...at, kind: 'custom' };
}

export function applyScheduleWhen(draft: MobileScheduleDraft, when: ScheduleWhen): MobileScheduleDraft {
  if (when.kind === 'manual') return updateDraftRunMode(draft, 'manual');
  const recurring = updateDraftRunMode(draft, 'recurring');
  if (when.kind === 'interval') return updateDraftIntervalMinutes(recurring, String(when.minutes));
  const timed = updateDraftIntervalMinutes(recurring, '');
  if (when.kind === 'custom') return timed;
  const [hour, minute] = when.time.split(':').map(Number);
  const at = `${minute ?? 0} ${hour ?? 0}`;
  return updateDraftCronExpr(
    timed,
    when.kind === 'daily'
      ? `${at} * * *`
      : when.kind === 'weekly'
        ? `${at} * * ${writeWeekdays(when.weekdays)}`
        : `${at} ${when.monthDay} * *`,
  );
}
