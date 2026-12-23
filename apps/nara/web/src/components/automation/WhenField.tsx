import { useMemo, useState } from 'react';
import { ChevronDown, Globe } from 'lucide-react';
import { updateDraftCronExpr, updateDraftTimezone, type MobileScheduleDraft } from '@cindy/maker-shared/schedule-form';
import { isCronExpr } from '../../cronFires';
import { useI18n } from '../../i18n';
import { modernLocaleOf } from '../../i18n/locales';
import {
  applyScheduleWhen,
  INTERVAL_CHOICES,
  readScheduleWhen,
  type ScheduleRepeat,
  type ScheduleWhen,
  type ScheduleWhenKind,
} from '../../scheduleWhen';
import { FirePreview } from './FirePreview';
import { Segmented } from './Segmented';

const KINDS: readonly ScheduleWhenKind[] = ['interval', 'daily', 'weekly', 'monthly', 'manual', 'custom'];
const WEEK = [1, 2, 3, 4, 5, 6, 0] as const;
const SUNDAY = Date.UTC(2023, 0, 1);
const DAY = 86_400_000;

let timezones: string[] | null = null;
const listTimezones = () => (timezones ??= Intl.supportedValuesOf('timeZone'));

export function repeatOf(draft: MobileScheduleDraft): ScheduleRepeat {
  const minutes = Number(draft.intervalMinutes);
  return {
    cronExpr: draft.cronExpr,
    timezone: draft.timezone,
    manual: draft.runMode === 'manual',
    intervalMs:
      draft.runMode === 'manual'
        ? null
        : minutes > 0
          ? minutes * 60_000
          : draft.intervalMinutesTouched
            ? null
            : (draft.sourceIntervalMs ?? null),
  };
}

export function WhenField({
  draft,
  once = false,
  onChange,
}: {
  draft: MobileScheduleDraft;
  once?: boolean;
  onChange: (draft: MobileScheduleDraft) => void;
}) {
  const { t, locale } = useI18n();
  const [when, setWhen] = useState<ScheduleWhen>(() => readScheduleWhen(draft));
  const weekday = useMemo(() => {
    const narrow = new Intl.DateTimeFormat(modernLocaleOf(locale), { weekday: 'short', timeZone: 'UTC' });
    const full = new Intl.DateTimeFormat(modernLocaleOf(locale), { weekday: 'long', timeZone: 'UTC' });
    return (day: number) => ({ short: narrow.format(SUNDAY + day * DAY), long: full.format(SUNDAY + day * DAY) });
  }, [locale]);
  const change = (patch: Partial<ScheduleWhen>) => {
    const next = { ...when, ...patch };
    setWhen(next);
    onChange(applyScheduleWhen(draft, next));
  };
  const toggleDay = (day: number) => {
    const weekdays = when.weekdays.includes(day)
      ? when.weekdays.filter((item) => item !== day)
      : [...when.weekdays, day].sort((a, b) => a - b);
    if (weekdays.length > 0) change({ weekdays });
  };
  const intervals: number[] = INTERVAL_CHOICES.includes(when.minutes as (typeof INTERVAL_CHOICES)[number])
    ? [...INTERVAL_CHOICES]
    : [...INTERVAL_CHOICES, when.minutes].sort((a, b) => a - b);
  const intervalLabel = (minutes: number) =>
    minutes === 60
      ? t('automations.cadence.hourly')
      : minutes % 60 === 0
        ? t('automations.cadence.everyHours', { n: minutes / 60 })
        : t('automations.cadence.everyMinutes', { n: minutes });
  const zones = listTimezones();
  const timed = when.kind !== 'interval' && when.kind !== 'manual';
  const cronValid = when.kind !== 'custom' || isCronExpr(draft.cronExpr);
  return (
    <div className="nara-when">
      <Segmented
        label={t('automationEditor.when')}
        value={when.kind}
        options={KINDS.map((kind) => ({ value: kind, label: t(`automationEditor.kind.${kind}`) }))}
        onChange={(kind) => change({ kind })}
      />
      <div className="nara-when-controls">
        <div key={when.kind} className="nara-when-inputs nara-m-rise">
          {when.kind === 'interval' && (
            <span className="nara-when-select">
              <select
                aria-label={t('automationEditor.kind.interval')}
                value={when.minutes}
                onChange={(event) => change({ minutes: Number(event.target.value) })}
              >
                {intervals.map((minutes) => (
                  <option key={minutes} value={minutes}>
                    {intervalLabel(minutes)}
                  </option>
                ))}
              </select>
              <ChevronDown size={13} aria-hidden="true" />
            </span>
          )}
          {when.kind === 'weekly' && (
            <div className="nara-when-days" role="group" aria-label={t('automationEditor.kind.weekly')}>
              {WEEK.map((day) => (
                <button
                  key={day}
                  type="button"
                  className={`nara-when-day${when.weekdays.includes(day) ? ' is-on' : ''}`}
                  aria-pressed={when.weekdays.includes(day)}
                  aria-label={weekday(day).long}
                  title={weekday(day).long}
                  onClick={() => toggleDay(day)}
                >
                  {weekday(day).short}
                </button>
              ))}
            </div>
          )}
          {when.kind === 'monthly' && (
            <span className="nara-when-select">
              <select
                aria-label={t('automationEditor.monthDay')}
                value={when.monthDay}
                onChange={(event) => change({ monthDay: Number(event.target.value) })}
              >
                {Array.from({ length: 31 }, (_, index) => (
                  <option key={index + 1} value={index + 1}>
                    {index + 1}
                  </option>
                ))}
              </select>
              <ChevronDown size={13} aria-hidden="true" />
            </span>
          )}
          {(when.kind === 'daily' || when.kind === 'weekly' || when.kind === 'monthly') && (
            <input
              type="time"
              className="nara-when-time"
              aria-label={t('automationEditor.time')}
              value={when.time}
              onChange={(event) => event.target.value && change({ time: event.target.value })}
            />
          )}
          {when.kind === 'custom' && (
            <input
              type="text"
              className="nara-when-cron"
              aria-label={t('automationEditor.cron')}
              aria-invalid={!cronValid}
              value={draft.cronExpr}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              onChange={(event) => onChange(updateDraftCronExpr(draft, event.target.value))}
            />
          )}
        </div>
        <label className="nara-when-zone" hidden={!timed} title={t('automationEditor.timezone')}>
          <Globe size={13} aria-hidden="true" />
          <select
            aria-label={t('automationEditor.timezone')}
            value={draft.timezone}
            onChange={(event) => onChange(updateDraftTimezone(draft, event.target.value))}
          >
            {!zones.includes(draft.timezone) && <option value={draft.timezone}>{draft.timezone}</option>}
            {zones.map((zone) => (
              <option key={zone} value={zone}>
                {zone.replaceAll('_', ' ')}
              </option>
            ))}
          </select>
        </label>
      </div>
      {cronValid ? (
        <FirePreview repeat={repeatOf(draft)} once={once} />
      ) : (
        <div className="nara-fire-preview is-invalid" role="alert">
          {t('automationEditor.cronInvalid')}
        </div>
      )}
    </div>
  );
}
