import { useMemo, type CSSProperties } from 'react';
import { nextFires } from '../../cronFires';
import { useI18n } from '../../i18n';
import { modernLocaleOf } from '../../i18n/locales';
import type { ScheduleRepeat } from '../../scheduleWhen';
import { formatRelativeScheduleTime } from '../../schedules';
import { foreignZoneNames } from '../../scheduleZone';
import { useMinuteClock } from '../../useMinuteClock';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WINDOWS = [6 * HOUR, DAY, 7 * DAY, 28 * DAY, 180 * DAY, 730 * DAY];
const DESIRED_FIRES = 4;
const DENSE_FIRES = 26;

export interface FirePreviewModel {
  span: number;
  fires: number[];
  dense: boolean;
}

export function previewFires(repeat: ScheduleRepeat, now: number, once = false): FirePreviewModel | null {
  const first = nextFires(repeat, now, once ? 1 : DESIRED_FIRES);
  if (first.length === 0) return null;
  const reach = first.at(-1)! - now;
  const span = WINDOWS.find((window) => window >= reach) ?? WINDOWS.at(-1)!;
  const fires = once ? first : nextFires(repeat, now, DENSE_FIRES + 1, now + span);
  return { span, fires, dense: fires.length > DENSE_FIRES };
}

function tickTimes(now: number, span: number): number[] {
  const start = new Date(now);
  if (span <= DAY) {
    const step = span <= 6 * HOUR ? 1 : 4;
    start.setMinutes(0, 0, 0);
    start.setHours(Math.floor(start.getHours() / step) * step + step);
    return Array.from({ length: 8 }, (_, index) => start.getTime() + index * step * HOUR);
  }
  start.setHours(0, 0, 0, 0);
  if (span > 28 * DAY) {
    const months = span <= 180 * DAY ? 1 : 4;
    return Array.from({ length: 8 }, (_, index) =>
      new Date(start.getFullYear(), start.getMonth() + (index + 1) * months, 1).getTime(),
    );
  }
  const days = span <= 7 * DAY ? 1 : 7;
  return Array.from({ length: 8 }, (_, index) => {
    const tick = new Date(start);
    tick.setDate(tick.getDate() + (index + 1) * days);
    return tick.getTime();
  });
}

export function FirePreview({ repeat, once = false }: { repeat: ScheduleRepeat; once?: boolean }) {
  const { t, locale } = useI18n();
  const now = useMinuteClock();
  const { cronExpr, timezone, intervalMs, manual } = repeat;
  const preview = useMemo(
    () => previewFires({ cronExpr, timezone, intervalMs, manual }, now, once),
    [cronExpr, timezone, intervalMs, manual, now, once],
  );
  const span = preview?.span ?? 7 * DAY;
  const tickFormat = useMemo(
    () =>
      new Intl.DateTimeFormat(
        modernLocaleOf(locale),
        span <= DAY
          ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
          : span <= 7 * DAY
            ? { weekday: 'short' }
            : span <= 28 * DAY
              ? { month: 'short', day: 'numeric' }
              : { month: 'short' },
      ),
    [locale, span],
  );
  const nextFormat = useMemo(
    () =>
      new Intl.DateTimeFormat(modernLocaleOf(locale), {
        month: 'short',
        day: 'numeric',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }),
    [locale],
  );
  const position = (at: number) => ({ '--at': `${((at - now) / span) * 100}%` }) as CSSProperties;
  const next = preview?.fires[0];
  const shownZone = manual || intervalMs ? null : foreignZoneNames(timezone, locale)?.browser;
  return (
    <div className="nara-fire-preview">
      <div className="nara-fire-axis" aria-hidden="true">
        <span className="nara-fire-now">{t('automations.now')}</span>
        {tickTimes(now, span)
          .filter((tick) => tick - now > span * 0.1 && tick - now < span * 0.96)
          .map((tick) => (
            <span key={tick} className="nara-fire-tick" style={position(tick)}>
              {tickFormat.format(tick)}
            </span>
          ))}
      </div>
      <div className="nara-fire-track" aria-hidden="true">
        {preview?.dense ? (
          <span className="nara-timeline-dense" style={position(next!)} />
        ) : (
          preview?.fires.map((at) => (
            <span key={at} className="nara-timeline-fire nara-m-pop" style={position(at)} title={nextFormat.format(at)} />
          ))
        )}
      </div>
      <div className="nara-fire-next" role="status">
        {next ? (
          <>
            <span>{nextFormat.format(next)}</span>
            {shownZone && (
              <span className="nara-fire-zone" title={t('automationEditor.timezone')}>
                {shownZone}
              </span>
            )}
            <span className="nara-fire-rel">
              {formatRelativeScheduleTime(next, t as (key: string, params?: Record<string, string | number>) => string, now)}
            </span>
          </>
        ) : (
          <span className="nara-fire-rel">{manual ? t('automationEditor.onlyManual') : t('automationEditor.never')}</span>
        )}
      </div>
    </div>
  );
}
