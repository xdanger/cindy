import type { ReactNode } from 'react';
import { useI18n } from '../i18n';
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
  return (
    <div className="nara-home-shell">
      {leadingControl && <div className="nara-home-topbar">{leadingControl}</div>}
      <div className="nara-desk is-overview">
        <h1 className="nara-desk-title">{t('automations.title')}</h1>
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
