import { useRef, useState } from 'react';
import { api } from '../../api';
import { formatAutomationDisplayName, useI18n } from '../../i18n';
import { isImeComposing } from '../../ime';
import { draftFromRecord, saveScheduleEdit, type ScheduleRecord } from '../../scheduleEditing';
import type { UnifiedSchedule } from '../../types';
import { automationSaveErrorText } from './automationErrors';
import { readWriteSupport } from './useAutomationDevice';

const RENAME_ATTEMPTS = 3;

export async function renameSchedule(
  schedule: UnifiedSchedule,
  name: string,
): Promise<'saved' | 'missing' | 'conflict'> {
  const { executorId, scheduleId } = schedule;
  const support = await readWriteSupport(executorId);
  const read = () => api.readScheduleRecord(executorId, scheduleId);
  let record: ScheduleRecord | null = await read();
  for (let attempt = 0; record && attempt < RENAME_ATTEMPTS; attempt += 1) {
    if (record.name.trim() !== schedule.name.trim()) return 'conflict';
    const baseline = draftFromRecord(record);
    const result = await saveScheduleEdit(
      { read, write: (patch, expected) => api.updateSchedule(executorId, scheduleId, patch, expected) },
      { record, baseline, draft: { ...baseline, name }, support },
    );
    if (result.status !== 'conflict') return result.status;
    record = result.latest;
  }
  return record ? 'conflict' : 'missing';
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
  const opened = useRef(schedule);
  const name = pending?.from === schedule.name ? pending.to : shown;
  const finish = (save: boolean) => {
    if (leaving.current) return;
    leaving.current = true;
    const next = value?.trim() ?? '';
    setValue(null);
    const original = opened.current;
    if (!save || !next || next === original.name) return;
    setPending({ from: original.name, to: next });
    const fail = (message: string) => {
      setPending(null);
      onError(message);
    };
    renameSchedule(original, next).then(
      (status) => {
        if (status === 'missing') fail(t('automations.unavailableTitle'));
        if (status === 'conflict') fail(t('automationEditor.renameConflict'));
      },
      (error: unknown) => fail(automationSaveErrorText(error, t, schedule.executorName)),
    );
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
            opened.current = schedule;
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
