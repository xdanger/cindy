import { useState } from 'react';
import { CheckCheck } from 'lucide-react';
import { api } from '../../api';
import { useI18n } from '../../i18n';
import { schedulePendingReadCount } from '../../schedules';
import type { UnifiedSchedule } from '../../types';

export function MarkAllRunsRead({ schedules }: { schedules: readonly UnifiedSchedule[] }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const devices = [
    ...new Set(
      schedules
        .filter((schedule) => schedule.executorOnline && schedulePendingReadCount(schedule) > 0)
        .map((schedule) => schedule.executorId),
    ),
  ];
  if (devices.length === 0) return null;
  const markAll = async () => {
    setBusy(true);
    await Promise.allSettled(devices.map((deviceId) => api.markAllScheduleRunsRead(deviceId)));
    setBusy(false);
  };
  return (
    <button
      type="button"
      className="nara-icon-btn"
      disabled={busy}
      title={t('automationRuns.markAllRead')}
      aria-label={t('automationRuns.markAllRead')}
      onClick={() => void markAll()}
    >
      <CheckCheck size={16} />
    </button>
  );
}
