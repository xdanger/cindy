import { useMemo, type CSSProperties } from 'react';
import { formatAutomationDisplayName, useI18n } from '../i18n';
import {
  buildTimelineLane,
  timelinePosition,
  timelineTicks,
  timelineWindow,
} from '../automationTimeline';
import {
  formatAbsoluteScheduleTime,
  formatRelativeScheduleTime,
  formatScheduleCadence,
  isScheduleInFailedState,
} from '../schedules';
import type { UnifiedSchedule } from '../types';
import type { TimelineRunHistory } from '../useTimelineRunHistory';
import { useMinuteClock } from '../useMinuteClock';
import { ThreadCrystal } from './ThreadCrystal';

const at = (position: number) => ({ '--at': `${position}%` }) as CSSProperties;

export function AutomationTimeline({
  schedules,
  pastHours,
  futureHours,
  tickHours,
  compact = false,
  history,
  onSelect,
}: {
  schedules: readonly UnifiedSchedule[];
  pastHours: number;
  futureHours: number;
  tickHours: number;
  compact?: boolean;
  history?: TimelineRunHistory;
  onSelect: (schedule: UnifiedSchedule) => void;
}) {
  const { t, locale } = useI18n();
  const translate = t as (key: string, params?: Record<string, string | number>) => string;
  const now = useMinuteClock();
  const window = useMemo(
    () => timelineWindow(now, pastHours, futureHours),
    [now, pastHours, futureHours],
  );
  const lanes = useMemo(
    () => schedules.map((schedule) => buildTimelineLane(schedule, window, history?.get(schedule.id))),
    [schedules, window, history],
  );
  const ticks = timelineTicks(window, tickHours);
  const nowAt = timelinePosition(now, window);
  const labelGap = compact ? 13 : 8;
  return (
    <div className={`nara-timeline ${compact ? 'is-compact' : ''}`}
      style={{ '--now': nowAt, '--at': `${nowAt}%` } as CSSProperties}
    >
      <div className="nara-timeline-axis" aria-hidden="true">
        <span className="nara-timeline-gutter" />
        <span className="nara-timeline-scale">
          {ticks.map((tick) => {
            const position = timelinePosition(tick, window);
            if (position < 3 || position > 97 || Math.abs(position - nowAt) < labelGap) return null;
            return (
              <span key={tick} className="nara-timeline-tick" style={at(position)}>
                {new Date(tick).getHours().toString().padStart(2, '0')}
              </span>
            );
          })}
          <span className="nara-timeline-now-label">{t('automations.now')}</span>
        </span>
      </div>
      <div className="nara-timeline-lanes" role="list">
        {lanes.map(({ schedule, runs, fires, denseFrom }) => {
          const failed = isScheduleInFailedState(schedule);
          const name = formatAutomationDisplayName(schedule.name, t);
          const cadence = formatScheduleCadence(schedule, translate);
          const upcoming =
            schedule.status === 'active' && !schedule.manual
              ? formatRelativeScheduleTime(schedule.nextFireAt, translate, now)
              : null;
          const status = schedule.running
            ? t('automations.status.running')
            : schedule.status === 'paused'
              ? t('automations.status.paused')
              : upcoming;
          return (
            <button
              key={schedule.id}
              type="button"
              role="listitem"
              className={`nara-timeline-lane ${failed ? 'is-failed' : ''} ${schedule.status === 'active' ? '' : 'is-idle'} ${schedule.executorOnline ? '' : 'is-offline'}`}
              title={[name, cadence, schedule.executorName].filter(Boolean).join(' · ')}
              onClick={() => onSelect(schedule)}
            >
              <span className="nara-timeline-gutter">
                <span className={`nara-timeline-mark ${schedule.running ? 'running' : ''}`}>
                  <ThreadCrystal running={schedule.running} />
                </span>
                <span className="nara-timeline-text">
                  <span className="nara-timeline-name">{name}</span>
                  <span className="nara-timeline-sub">
                    {compact ? (status ?? cadence) : [cadence, status].filter(Boolean).join(' · ')}
                  </span>
                </span>
              </span>
              <span className="nara-timeline-track" aria-hidden="true">
                {denseFrom !== null && <span className="nara-timeline-dense" style={at(denseFrom)} />}
                {runs.map((run) => (
                  <span
                    key={run.id}
                    className={`nara-timeline-run ${run.status}`}
                    style={at(run.position)}
                    title={formatAbsoluteScheduleTime(run.at, locale) ?? undefined}
                  />
                ))}
                {fires.map((position) => (
                  <span key={position} className="nara-timeline-fire" style={at(position)} />
                ))}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
