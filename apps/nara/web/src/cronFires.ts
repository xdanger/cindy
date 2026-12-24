import type { ScheduleRepeat } from './scheduleWhen';

interface CronFields {
  minutes: number[];
  hours: number[];
  days: number[];
  months: number[];
  weekdays: number[];
  anyDay: boolean;
  anyWeekday: boolean;
}

interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

const DAY_MS = 86_400_000;
const MAX_DAYS = 366 * 5;
const MONTHLY_PRESET = /^\d+\s+\d+\s+\d+\s+\*\s+\*$/;

function parseField(token: string, min: number, max: number): number[] | null {
  const values = new Set<number>();
  for (const part of token.split(',')) {
    const match = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) return null;
    const [, star, from, to, stepText] = match;
    const step = stepText === undefined ? 1 : Number(stepText);
    const low = star ? min : Number(from);
    const high = star ? max : to !== undefined ? Number(to) : stepText !== undefined ? max : low;
    if (step <= 0 || low < min || high > max || low > high) return null;
    for (let value = low; value <= high; value += step) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

function parseCron(expr: string): CronFields | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const minutes = parseField(parts[0]!, 0, 59);
  const hours = parseField(parts[1]!, 0, 23);
  const days = parseField(parts[2]!, 1, 31);
  const months = parseField(parts[3]!, 1, 12);
  const weekdays = parseField(parts[4]!, 0, 7);
  if (!minutes || !hours || !days || !months || !weekdays) return null;
  return {
    minutes,
    hours,
    days,
    months,
    weekdays: [...new Set(weekdays.map((day) => day % 7))],
    anyDay: parts[2] === '*',
    anyWeekday: parts[4] === '*',
  };
}

export function isCronExpr(expr: string): boolean {
  return parseCron(expr) !== null;
}

const formatters = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(timezone: string): Intl.DateTimeFormat | null {
  let formatter = formatters.get(timezone);
  if (formatter === undefined) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
      });
    } catch {
      formatter = null;
    }
    formatters.set(timezone, formatter);
  }
  return formatter;
}

export function isTimezone(timezone: string): boolean {
  return Boolean(timezone.trim()) && formatterFor(timezone.trim()) !== null;
}

function wallTime(at: number, formatter: Intl.DateTimeFormat): WallTime {
  const parts: Record<string, number> = {};
  for (const part of formatter.formatToParts(at)) parts[part.type] = Number(part.value);
  return {
    year: parts.year!,
    month: parts.month!,
    day: parts.day!,
    hour: parts.hour!,
    minute: parts.minute!,
  };
}

const asUtc = (wall: WallTime) =>
  Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);

export function zoneOffsetAt(timezone: string, at: number): number | null {
  const formatter = formatterFor(timezone);
  if (!formatter) return null;
  const minute = Math.floor(at / 60_000) * 60_000;
  return asUtc(wallTime(minute, formatter)) - minute;
}

function instantOf(wall: WallTime, formatter: Intl.DateTimeFormat): number | null {
  const target = asUtc(wall);
  const offsetAt = (at: number) => asUtc(wallTime(at, formatter)) - at;
  const before = target - offsetAt(target - DAY_MS);
  const after = target - offsetAt(target + DAY_MS);
  const exact = [before, after].filter((at) => asUtc(wallTime(at, formatter)) === target);
  return exact.length > 0 ? Math.max(...exact) : null;
}

function runsOn(cron: CronFields, date: Date, clampToMonthEnd: boolean): boolean {
  if (!cron.months.includes(date.getUTCMonth() + 1)) return false;
  const day = date.getUTCDate();
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  const dayMatches =
    cron.days.includes(day) || (clampToMonthEnd && day === lastDay && cron.days[0]! > lastDay);
  const weekdayMatches = cron.weekdays.includes(date.getUTCDay());
  if (cron.anyDay && cron.anyWeekday) return true;
  if (cron.anyDay) return weekdayMatches;
  if (cron.anyWeekday) return dayMatches;
  return dayMatches || weekdayMatches;
}

function cronFires(expr: string, timezone: string, now: number, limit: number, until: number): number[] {
  const cron = parseCron(expr);
  const formatter = formatterFor(timezone);
  if (!cron || !formatter) return [];
  const clampToMonthEnd = MONTHLY_PRESET.test(expr.trim());
  const start = wallTime(now, formatter);
  const fires: number[] = [];
  for (let offset = 0; offset < MAX_DAYS; offset += 1) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + offset));
    if (date.getTime() - 2 * DAY_MS > until) return fires;
    if (!runsOn(cron, date, clampToMonthEnd)) continue;
    for (const hour of cron.hours) {
      for (const minute of cron.minutes) {
        const at = instantOf(
          {
            year: date.getUTCFullYear(),
            month: date.getUTCMonth() + 1,
            day: date.getUTCDate(),
            hour,
            minute,
          },
          formatter,
        );
        if (at === null || at <= now || at <= (fires.at(-1) ?? 0)) continue;
        if (at > until) return fires;
        fires.push(at);
        if (fires.length >= limit) return fires;
      }
    }
  }
  return fires;
}

export function nextFires(
  repeat: ScheduleRepeat,
  now: number,
  limit: number,
  until = Number.MAX_SAFE_INTEGER,
): number[] {
  if (repeat.manual) return [];
  const { intervalMs } = repeat;
  if (intervalMs) {
    const count = Math.min(limit, Math.floor((until - now) / intervalMs));
    return Array.from({ length: Math.max(0, count) }, (_, index) => now + (index + 1) * intervalMs);
  }
  return cronFires(repeat.cronExpr, repeat.timezone, now, limit, until);
}
