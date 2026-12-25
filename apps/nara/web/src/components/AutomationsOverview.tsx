import { useMemo, type ReactNode } from 'react';
import { Plus } from 'lucide-react';
import { AUTOMATION_LIST_EMPTY_KEYS, type ListReadState } from '../listReadState';
import { useI18n } from '../i18n';
import { sortByUpcoming } from '../automationTimeline';
import type { RunnerDevice, UnifiedSchedule } from '../types';
import { useTimelineRunHistory } from '../useTimelineRunHistory';
import { MarkAllRunsRead } from './automation/MarkAllRunsRead';
import { ProjectImports } from './automation/ProjectImports';
import { TemplateCards, type AutomationTemplateRef } from './automation/TemplateCards';
import { isRunnerReady } from './automation/useAutomationDevice';
import { AutomationTimeline } from './AutomationTimeline';

export function AutomationsOverview({
  schedules,
  runners = [],
  isMobile,
  leadingControl,
  listState = 'loaded',
  onSelect,
  onCreate,
}: {
  schedules: readonly UnifiedSchedule[];
  runners?: readonly RunnerDevice[];
  isMobile: boolean;
  leadingControl?: ReactNode;
  listState?: ListReadState;
  onSelect: (schedule: UnifiedSchedule) => void;
  onCreate?: (template?: AutomationTemplateRef) => void;
}) {
  const { t } = useI18n();
  const spanHours = isMobile ? 6 : 12;
  const history = useTimelineRunHistory(schedules, spanHours * 3_600_000);
  const devices = useMemo(() => runners.filter(isRunnerReady).map((runner) => runner.deviceId), [runners]);
  return (
    <div className="nara-home-shell">
      {leadingControl && <div className="nara-home-topbar">{leadingControl}</div>}
      <div className="nara-desk is-overview">
        <header className="nara-auto-overview-head">
          <h1 className="nara-desk-title">{t('automations.title')}</h1>
          <MarkAllRunsRead schedules={schedules} />
          {onCreate && devices.length > 0 && (
            <button
              type="button"
              className="nara-btn-primary nara-auto-new"
              title={t('automationEditor.new')}
              aria-label={t('automationEditor.new')}
              onClick={() => onCreate()}
            >
              <Plus size={15} aria-hidden="true" />
              {t('automationEditor.create')}
            </button>
          )}
        </header>
        <ProjectImports runners={runners} />
        {schedules.length > 0 ? (
          <AutomationTimeline
            schedules={sortByUpcoming(schedules)}
            pastHours={spanHours}
            futureHours={spanHours}
            tickHours={3}
            history={history}
            onSelect={onSelect}
          />
        ) : (
          (!onCreate || devices.length === 0 || listState !== 'loaded') && (
            <div className={`nara-empty-muted${listState === 'loading' ? ' is-loading' : ''}`}>
              {t(AUTOMATION_LIST_EMPTY_KEYS[listState])}
            </div>
          )
        )}
        {onCreate && devices[0] && <TemplateCards deviceId={devices[0]} onSelect={onCreate} />}
      </div>
    </div>
  );
}
