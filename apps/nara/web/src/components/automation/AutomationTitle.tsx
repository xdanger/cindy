import { useRef, useState } from 'react';
import { api } from '../../api';
import { formatAutomationDisplayName, useI18n } from '../../i18n';
import { isImeComposing } from '../../ime';
import { draftFromRecord, saveScheduleEdit } from '../../scheduleEditing';
import type { UnifiedSchedule } from '../../types';
import { readWriteSupport } from './useAutomationDevice';

export async function renameSchedule(schedule: UnifiedSchedule, name: string): Promise<void> {
  const { executorId, scheduleId } = schedule;
  const support = await readWriteSupport(executorId);
  const read = () => api.readScheduleRecord(executorId, scheduleId);
  const record = await read();
  if (!record) return;
  const baseline = draftFromRecord(record);
  await saveScheduleEdit(
    { read, write: (patch, expected) => api.updateSchedule(executorId, scheduleId, patch, expected) },
    { record, baseline, draft: { ...baseline, name }, support },
  );
}

export function AutomationTitle({
  schedule,
  className,
  editable,
  onError,
}: {
  schedule: UnifiedSchedule;
  className: string;
  editable: boolean;
  onError: (message: string) => void;
}) {
  const { t } = useI18n();
  const shown = formatAutomationDisplayName(schedule.name, t);
  const [value, setValue] = useState<string | null>(null);
  const [pending, setPending] = useState<{ from: string; to: string } | null>(null);
  const leaving = useRef(false);
  const name = pending?.from === schedule.name ? pending.to : shown;
  const finish = (save: boolean) => {
    if (leaving.current) return;
    leaving.current = true;
    const next = value?.trim() ?? '';
    setValue(null);
    if (!save || !next || next === schedule.name) return;
    setPending({ from: schedule.name, to: next });
    renameSchedule(schedule, next).catch((error: unknown) => {
      setPending(null);
      onError(error instanceof Error ? error.message : String(error));
    });
  };
  if (value !== null) {
    return (
      <input
        className={`${className} nara-auto-title-input`}
        aria-label={t('automationEditor.rename')}
        value={value}
        maxLength={120}
        autoFocus
        onFocus={(event) => event.target.select()}
        onChange={(event) => setValue(event.target.value)}
        onBlur={() => finish(true)}
        onKeyDown={(event) => {
          if (isImeComposing(event)) return;
          if (event.key === 'Enter') finish(true);
          if (event.key !== 'Escape') return;
          event.stopPropagation();
          finish(false);
        }}
      />
    );
  }
  return (
    <h1 className={className} title={name}>
      {editable ? (
        <button
          type="button"
          className="nara-auto-title-button"
          title={`${name} · ${t('automationEditor.rename')}`}
          onClick={() => {
            leaving.current = false;
            setValue(name);
          }}
        >
          {name}
        </button>
      ) : (
        name
      )}
    </h1>
  );
}
