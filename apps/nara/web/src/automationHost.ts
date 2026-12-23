import type { RemoteScheduleTemplate } from '@cindy/maker-shared/schedule-types';
import type { ScheduleRecord, ScheduleWriteSupport } from './scheduleEditing';

export interface ScheduleHold {
  scheduleId: string;
  kind: 'waiting' | 'deferred';
  since: number | null;
  count: number;
}

export interface ScheduleRuntimeState {
  slotsInUse: number;
  slots: number;
  holds: ScheduleHold[];
}

export interface PendingAutomation {
  id: string;
  name: string;
  prompt: string;
  cronExpr: string;
  timezone: string | null;
  recurring: boolean;
  manual: boolean;
  intervalMs: number | null;
  agentKind: string | null;
  model: string | null;
  command: string | null;
  other: [name: string, value: string][];
}

export interface PendingAutomationImport {
  workingDir: string;
  configHash: string;
  schedules: PendingAutomation[];
  removedNames: string[];
}

type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(isRow) : []);
const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value : null;
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export const EMPTY_RUNTIME_STATE: ScheduleRuntimeState = { slotsInUse: 0, slots: 0, holds: [] };

export function parseScheduleRecord(raw: unknown): ScheduleRecord | null {
  return isRow(raw) && text(raw.id) ? (raw as ScheduleRecord) : null;
}

export function parseScheduleTemplates(raw: unknown): RemoteScheduleTemplate[] {
  return rows(raw).filter((row) => text(row.id) && text(row.name)) as unknown as RemoteScheduleTemplate[];
}

export function parseScheduleRuntimeState(raw: unknown): ScheduleRuntimeState {
  if (!isRow(raw)) return EMPTY_RUNTIME_STATE;
  const hold = (kind: ScheduleHold['kind'], row: Row, since: unknown): ScheduleHold[] => {
    const scheduleId = text(row.scheduleId);
    return scheduleId ? [{ scheduleId, kind, since: count(since), count: count(row.count) ?? 1 }] : [];
  };
  return {
    slotsInUse: count(raw.slotsInUse) ?? 0,
    slots: count(raw.maxConcurrentRuns) ?? 0,
    holds: [
      ...rows(raw.waitingSchedules).flatMap((row) => hold('waiting', row, row.waitingSince)),
      ...rows(raw.deferredSchedules).flatMap((row) => hold('deferred', row, row.firstAt)),
    ],
  };
}

export function parseScheduleWriteSupport(raw: unknown): ScheduleWriteSupport {
  const flags = isRow(raw) ? raw : {};
  return {
    intervalNullClear: flags.supportsScheduleIntervalNullClear === true,
    modelSelection: flags.supportsScheduleModelSelection === true,
    preRunHook: flags.supportsSchedulePreRunHook === true,
    agentDeviceSelection: flags.supportsScheduleAgentDeviceSelection === true,
    ...(typeof flags.supportsScheduleDesktopNotification === 'boolean'
      ? { desktopNotification: flags.supportsScheduleDesktopNotification }
      : {}),
  };
}

const SHOWN_FIELDS = new Set([
  'id',
  'name',
  'prompt',
  'cronExpr',
  'timezone',
  'recurring',
  'manual',
  'intervalMs',
  'agentKind',
  'model',
]);

function parsePendingAutomation(row: Row): PendingAutomation[] {
  const id = text(row.id);
  if (!id) return [];
  const hook = isRow(row.preRunHook) ? row.preRunHook : null;
  const command = hook ? text(hook.command) : null;
  return [
    {
      id,
      name: text(row.name) ?? id,
      prompt: text(row.prompt) ?? '',
      cronExpr: text(row.cronExpr) ?? '',
      timezone: text(row.timezone),
      recurring: row.recurring !== false,
      manual: row.manual === true,
      intervalMs: count(row.intervalMs),
      agentKind: text(row.agentKind),
      model: text(row.model),
      command,
      other: Object.entries(row).flatMap(([name, value]): [string, string][] => {
        if (SHOWN_FIELDS.has(name) || value === undefined || value === null || value === false) return [];
        if (name === 'preRunHook' && command) {
          const timeout = count(hook?.timeoutMs);
          return timeout === null ? [] : [['preRunHook.timeoutMs', String(timeout)]];
        }
        return [[name, typeof value === 'string' ? value : JSON.stringify(value)]];
      }),
    },
  ];
}

export type ImportApproval =
  | { status: 'applied' }
  | { status: 'changed'; request: PendingAutomationImport }
  | { status: 'skipped' };

export function parseImportApproval(raw: unknown): ImportApproval {
  const reply = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const request = parsePendingAutomationImports([reply.pendingImport])[0];
  if (request) return { status: 'changed', request };
  return { status: reply.skipped ? 'skipped' : 'applied' };
}

export function parsePendingAutomationImports(raw: unknown): PendingAutomationImport[] {
  return rows(raw).flatMap((row) => {
    const workingDir = text(row.workingDir);
    const configHash = text(row.configHash);
    if (!workingDir || !configHash) return [];
    return [
      {
        workingDir,
        configHash,
        schedules: rows(row.schedules).flatMap(parsePendingAutomation),
        removedNames: Array.isArray(row.removedNames)
          ? row.removedNames.filter((name): name is string => typeof name === 'string')
          : [],
      },
    ];
  });
}
