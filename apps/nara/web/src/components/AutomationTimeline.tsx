import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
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

const FIRE_SPACING_PX = 15;
const LABEL_CLEARANCE_PX = 14;
const DEFAULT_TRACK = { width: 360, nowLabel: 28 };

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
  const scaleRef = useRef<HTMLSpanElement | null>(null);
  const nowLabelRef = useRef<HTMLSpanElement | null>(null);
  const [track, setTrack] = useState(DEFAULT_TRACK);
  useLayoutEffect(() => {
    const scale = scaleRef.current;
    if (!scale || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const width = scale.clientWidth;
      const nowLabel = nowLabelRef.current?.offsetWidth ?? 0;
      if (width === 0) return;
      setTrack((current) =>
        current.width === width && current.nowLabel === nowLabel ? current : { width, nowLabel },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scale);
    if (nowLabelRef.current) observer.observe(nowLabelRef.current);
    return () => observer.disconnect();
  }, []);
  const futureShare = futureHours / (pastHours + futureHours);
  const maxFires = Math.floor((track.width * futureShare) / FIRE_SPACING_PX);
  const window = useMemo(
    () => timelineWindow(now, pastHours, futureHours),
    [now, pastHours, futureHours],
  );
  const lanes = useMemo(
    () => schedules.map((schedule) => buildTimelineLane(schedule, window, history?.get(schedule.id), maxFires)),
    [schedules, window, history, maxFires],
  );
  const ticks = timelineTicks(window, tickHours);
  const nowAt = timelinePosition(now, window);
  const labelGap = ((track.nowLabel / 2 + LABEL_CLEARANCE_PX) / track.width) * 100;
  return (
    <div className={`nara-timeline ${compact ? 'is-compact' : ''}`}
      style={{ '--now': nowAt, '--at': `${nowAt}%` } as CSSProperties}
    >
      <div className="nara-timeline-axis" aria-hidden="true">
        <span className="nara-timeline-gutter" />
        <span ref={scaleRef} className="nara-timeline-scale">
          {ticks.map((tick) => {
            const position = timelinePosition(tick, window);
            if (position < 3 || position > 97 || Math.abs(position - nowAt) < labelGap) return null;
            return (
              <span key={tick} className="nara-timeline-tick" style={at(position)}>
                {new Date(tick).getHours().toString().padStart(2, '0')}
              </span>
            );
          })}
          <span ref={nowLabelRef} className="nara-timeline-now-label">{t('automations.now')}</span>
        </span>
      </div>
      <div className="nara-timeline-lanes" role="list">
        {lanes.map(({ schedule, runs, fires, denseFrom, denseTo }) => {
          const failed = isScheduleInFailedState(schedule);
          const name = formatAutomationDisplayName(schedule.name, t);
          const cadence = formatScheduleCadence(schedule, translate, locale);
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
            <div key={schedule.id} role="listitem">
              <button
                type="button"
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
                  {denseFrom !== null && <span className="nara-timeline-dense" style={{ ...at(denseFrom), right: `${100 - (denseTo ?? 100)}%` }} />}
                  {fires.map((position) => (
                    <span key={position} className="nara-timeline-fire" style={at(position)} />
                  ))}
                  {[...runs].reverse().map((run) => (
                    <span
                      key={run.id}
                      className={`nara-timeline-run ${run.status}`}
                      style={at(run.position)}
                      title={formatAbsoluteScheduleTime(run.at, locale) ?? undefined}
                    />
                  ))}
                </span>
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
