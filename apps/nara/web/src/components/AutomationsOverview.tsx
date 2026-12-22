import type { ReactNode } from 'react';
import { useI18n } from '../i18n';
import { isScheduleInFailedState } from '../schedules';
import { sortByUpcoming } from '../automationTimeline';
import type { UnifiedSchedule } from '../types';
import { useTimelineRunHistory } from '../useTimelineRunHistory';
import { AutomationTimeline } from './AutomationTimeline';

export function AutomationsOverview({
  schedules,
  isMobile,
  leadingControl,
  onSelect,
}: {
  schedules: readonly UnifiedSchedule[];
  isMobile: boolean;
  leadingControl?: ReactNode;
  onSelect: (schedule: UnifiedSchedule) => void;
}) {
  const { t } = useI18n();
  const spanHours = isMobile ? 6 : 12;
  const history = useTimelineRunHistory(schedules, spanHours * 3_600_000);
  const stats = [
    {
      key: 'active',
      label: t('automations.filter.active'),
      value: schedules.filter((item) => item.status === 'active').length,
    },
    {
      key: 'paused',
      label: t('automations.filter.paused'),
      value: schedules.filter((item) => item.status === 'paused').length,
    },
    {
      key: 'failed',
      label: t('automations.filter.failed'),
      value: schedules.filter((item) => isScheduleInFailedState(item)).length,
    },
  ];
  return (
    <div className="nara-home-shell">
      {leadingControl && <div className="nara-home-topbar">{leadingControl}</div>}
      <div className="nara-desk is-overview">
        <header className="nara-desk-title-row">
          <h1 className="nara-desk-title">{t('automations.title')}</h1>
          <dl className="nara-desk-stats">
            {stats.map((stat) => (
              <div key={stat.key} className={`nara-desk-stat ${stat.key}`} data-zero={stat.value === 0}>
                <dd>{stat.value}</dd>
                <dt>{stat.label}</dt>
              </div>
            ))}
          </dl>
        </header>
        {schedules.length === 0 ? (
          <div className="nara-empty-muted">{t('automations.empty')}</div>
        ) : (
          <AutomationTimeline
            schedules={sortByUpcoming(schedules)}
            pastHours={spanHours}
            futureHours={spanHours}
            tickHours={3}
            history={history}
            onSelect={onSelect}
          />
        )}
      </div>
    </div>
  );
}
