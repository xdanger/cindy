import {
  applyScheduleWireCompat,
  buildMobileScheduleInput,
  createMobileScheduleDraft,
  type MobileScheduleDraft,
} from '@cindy/maker-shared/schedule-form';
import type { RemoteSchedule, RemoteScheduleWriteInput } from '@cindy/maker-shared/schedule-types';
import type { SchedulesResponse } from './types';
import type { ResolvedModelSelection } from './modelPicker';

export type ScheduleRecord = Omit<RemoteSchedule, 'source'> & {
  source?: string;
  [field: string]: unknown;
};

export interface ScheduleWriteSupport {
  intervalNullClear: boolean;
  modelSelection: boolean;
  preRunHook: boolean;
  agentDeviceSelection: boolean;
  desktopNotification?: boolean;
}

export type SchedulePatch = Partial<Record<keyof RemoteScheduleWriteInput, unknown>>;

export type ScheduleEditBlock = 'project' | 'buddy' | 'script' | 'other';

export type ScheduleExtra = 'webhook' | 'pr' | 'plugin' | 'precheck' | 'delivery' | 'deadline';

const VOLATILE_FIELDS = new Set([
  'updatedAt',
  'lastFiredAt',
  'lastFinishedAt',
  'nextFireAt',
  'status',
  'scheduleRevision',
  'modelSelectionWarning',
  'effectiveWorkingDir',
  'primaryHostKey',
]);

const TIMING_FIELDS = ['cronExpr', 'timezone', 'recurring', 'manual', 'intervalMs'] as const;

const ROUTE_FIELDS = [
  'agentKind',
  'modelAgentKind',
  'modelAgentDeviceId',
  'model',
  'providerId',
  'effort',
  'fastMode',
  'modelGroup',
] as const;

const PLACE_FIELDS = [
  'workspaceKind',
  'workingDir',
  'useWorktree',
  'targetSessionId',
  'persistentSession',
] as const;

const CREATED_FIELDS = [
  'prompt',
  'silentWhenIdle',
  ...TIMING_FIELDS,
  ...ROUTE_FIELDS,
  ...PLACE_FIELDS.filter((key) => key !== 'targetSessionId'),
] as const;

const NOTIFY_FIELDS = ['desktop', 'feishu', 'wecomGroup'] as const;

const CLEARED_WITH_NULL = new Set<string>([
  'modelAgentKind',
  'modelAgentDeviceId',
  'model',
  'providerId',
  'effort',
  'modelGroup',
  'targetSessionId',
  'intervalMs',
]);

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .filter(([, entry]) => entry !== undefined && entry !== null)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stable(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const isBlank = (value: unknown) => value === undefined || value === null || value === '';

const sameValue = (a: unknown, b: unknown) =>
  (isBlank(a) && isBlank(b)) || stable(a) === stable(b);

const pinsLocalModel = (input: { modelAgentDeviceId?: unknown; model?: unknown }) =>
  input.modelAgentDeviceId === '' && !isBlank(input.model);

export function scheduleEditBlock(record: ScheduleRecord): ScheduleEditBlock | null {
  if (record.source === 'project') return 'project';
  if (record.source === 'bot') return 'buddy';
  if (record.executionMode === 'script') return 'script';
  if (typeof record.jobType === 'string' && record.jobType !== 'prompt') return 'other';
  return null;
}

export function isTimingLocked(record: ScheduleRecord): boolean {
  return Boolean(record.prTrigger) || runsOnce(record);
}

export function runsOnce(record: ScheduleRecord): boolean {
  return record.recurring === false && !record.manual;
}

export function scheduleExtras(record: ScheduleRecord): ScheduleExtra[] {
  return [
    ...(record.webhookTrigger ? ['webhook' as const] : []),
    ...(record.prTrigger ? ['pr' as const] : []),
    ...(record.preRunPlugin ? ['plugin' as const] : []),
    ...(record.preRunHook ? ['precheck' as const] : []),
    ...(record.groupDelivery ? ['delivery' as const] : []),
    ...(record.expireAt ? ['deadline' as const] : []),
  ];
}

export function browserTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function newScheduleDraft(workingDir: string | null): MobileScheduleDraft {
  return {
    ...createMobileScheduleDraft(null, { fallbackWorkingDir: workingDir }),
    timezone: browserTimezone(),
  };
}

export function draftFromRecord(record: ScheduleRecord): MobileScheduleDraft {
  return createMobileScheduleDraft(record as RemoteSchedule);
}

export function duplicateDraft(record: ScheduleRecord, name: string): MobileScheduleDraft {
  const { preRunHook: _hook, boundAgent, ...draft } = draftFromRecord(record);
  return {
    ...draft,
    name,
    ...(draft.persistentSession ? { targetSessionId: '' } : boundAgent ? { boundAgent } : {}),
  };
}

export function chooseDraftModel(
  draft: MobileScheduleDraft,
  { item, harness, effort, speed }: ResolvedModelSelection,
  targetRunsElsewhere = false,
): MobileScheduleDraft {
  const chosen: MobileScheduleDraft = {
    ...draft,
    agentKind: harness.id,
    modelAgentKind: harness.id,
    modelAgentDeviceId:
      item.agentDeviceId ?? (draft.modelAgentDeviceId === undefined ? undefined : ''),
    model: harness.wireModelId ?? item.modelId,
    providerId: item.providerId,
    effort,
    fastMode: item.kind === 'plugin' ? false : speed,
    ...(draft.modelGroup === undefined ? {} : { modelGroup: null }),
  };
  return targetRunsElsewhere ? pinModelLocation(chosen) : chosen;
}

export function pinModelLocation(draft: MobileScheduleDraft): MobileScheduleDraft {
  return draft.model.trim() && draft.modelAgentDeviceId === undefined
    ? { ...draft, modelAgentDeviceId: '' }
    : draft;
}

export function sameDefinition(a: ScheduleRecord, b: ScheduleRecord): boolean {
  const definition = (record: ScheduleRecord) =>
    stable(
      Object.fromEntries(
        Object.entries(record).filter(
          ([key]) =>
            !VOLATILE_FIELDS.has(key) && !(key === 'targetSessionId' && record.persistentSession),
        ),
      ),
    );
  return definition(a) === definition(b);
}

export function rebaseDraft(
  edited: MobileScheduleDraft,
  baseline: MobileScheduleDraft,
  latest: MobileScheduleDraft,
): MobileScheduleDraft {
  const rebased: Record<string, unknown> = { ...latest };
  const before = baseline as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(edited)) {
    if (stable(value) !== stable(before[key])) rebased[key] = value;
  }
  return rebased as unknown as MobileScheduleDraft;
}

export function buildSchedulePatch(
  record: ScheduleRecord,
  baseline: MobileScheduleDraft,
  edited: MobileScheduleDraft,
): SchedulePatch {
  const before = buildMobileScheduleInput(baseline);
  const after = buildMobileScheduleInput(edited);
  const changed = (key: keyof RemoteScheduleWriteInput) => !sameValue(before[key], after[key]);
  const patch: SchedulePatch = {};
  const include = (keys: readonly (keyof RemoteScheduleWriteInput)[]) => {
    for (const key of keys) {
      if (!isBlank(after[key])) patch[key] = after[key];
      else if (!CLEARED_WITH_NULL.has(key)) continue;
      else if (key === 'intervalMs' || !isBlank(record[key])) patch[key] = null;
    }
  };
  if (changed('name')) patch.name = after.name;
  if (changed('prompt')) patch.prompt = after.prompt;
  if (changed('silentWhenIdle')) patch.silentWhenIdle = after.silentWhenIdle;
  if (changed('notify')) patch.notify = { ...record.notify, ...after.notify };
  if (TIMING_FIELDS.some(changed)) {
    include(['cronExpr', 'timezone', 'manual', 'intervalMs']);
    if (changed('recurring')) patch.recurring = after.recurring;
  }
  if (PLACE_FIELDS.some(changed)) {
    include(PLACE_FIELDS.filter((key) => changed(key) || key === 'workspaceKind'));
  }
  const routeChanged =
    pinsLocalModel(baseline) !== pinsLocalModel(edited) ||
    ROUTE_FIELDS.some((key) => !sameValue(baseline[key], edited[key]));
  if (changed('agentKind') || routeChanged) {
    include(ROUTE_FIELDS);
    if (pinsLocalModel(after)) patch.modelAgentDeviceId = '';
    patch.fastMode = after.fastMode ?? false;
  }
  return patch;
}

function compatible<T extends object>(input: T, support: ScheduleWriteSupport): T {
  return applyScheduleWireCompat(input as unknown as RemoteScheduleWriteInput, {
    supportsIntervalNullClear: support.intervalNullClear,
    supportsModelSelection: support.modelSelection,
    supportsPreRunHook: support.preRunHook,
    supportsAgentDeviceSelection: support.agentDeviceSelection,
  }) as unknown as T;
}

function supportedNotify<T extends { desktop?: boolean }>(notify: T, support: ScheduleWriteSupport): T {
  return support.desktopNotification === false && notify.desktop ? { ...notify, desktop: false } : notify;
}

export function scheduleCreateInput(
  draft: MobileScheduleDraft,
  support: ScheduleWriteSupport,
  once = false,
): RemoteScheduleWriteInput {
  const full = buildMobileScheduleInput(draft);
  const input = compatible(
    { ...full, ...(once ? { recurring: false } : {}), notify: supportedNotify(full.notify, support) },
    support,
  );
  return Object.fromEntries(
    Object.entries(input).filter(
      ([key, value]) => !isBlank(value) || (key === 'modelAgentDeviceId' && pinsLocalModel(input)),
    ),
  ) as unknown as RemoteScheduleWriteInput;
}

export function scheduleUpdatePatch(
  record: ScheduleRecord,
  baseline: MobileScheduleDraft,
  edited: MobileScheduleDraft,
  support: ScheduleWriteSupport,
): SchedulePatch {
  const patch = buildSchedulePatch(record, baseline, edited);
  const targetSessionId = buildMobileScheduleInput(edited).targetSessionId;
  if (patch.persistentSession === false && !targetSessionId && !isBlank(record.targetSessionId)) {
    patch.targetSessionId = null;
  }
  const wire = compatible({ ...patch, targetSessionId }, support) as SchedulePatch;
  if (!('targetSessionId' in patch)) delete wire.targetSessionId;
  else if (patch.targetSessionId === null) wire.targetSessionId = null;
  if (patch.intervalMs === null && !('intervalMs' in wire)) {
    wire.notify = { ...record.notify, ...buildMobileScheduleInput(edited).notify };
  }
  const notify = (wire.notify ?? record.notify) as ScheduleRecord['notify'];
  if (Object.keys(wire).length > 0 && notify && supportedNotify(notify, support) !== notify) {
    wire.notify = supportedNotify(notify, support);
  }
  return wire;
}

export type ScheduleSaveResult =
  | { status: 'saved' }
  | { status: 'missing' }
  | { status: 'conflict'; latest: ScheduleRecord };

export const isStaleRecordError = (error: unknown) =>
  error instanceof Error && error.message.includes('Schedule changed');

export async function saveScheduleEdit(
  io: {
    read: () => Promise<ScheduleRecord | null>;
    write: (patch: SchedulePatch, expected: ScheduleRecord) => Promise<unknown>;
  },
  edit: {
    record: ScheduleRecord;
    baseline: MobileScheduleDraft;
    draft: MobileScheduleDraft;
    support: ScheduleWriteSupport;
  },
  attempts = 2,
): Promise<ScheduleSaveResult> {
  const latest = await io.read();
  if (!latest) return { status: 'missing' };
  if (!sameDefinition(edit.record, latest)) return { status: 'conflict', latest };
  const patch = scheduleUpdatePatch(latest, edit.baseline, edit.draft, edit.support);
  if (Object.keys(patch).length === 0) return { status: 'saved' };
  try {
    await io.write(patch, latest);
    return { status: 'saved' };
  } catch (error) {
    if (!isStaleRecordError(error) || attempts <= 1) throw error;
    return saveScheduleEdit(io, edit, attempts - 1);
  }
}

export async function findCreatedSchedule(
  wanted: { deviceId: string; input: RemoteScheduleWriteInput; knownIds: ReadonlySet<string> },
  listSchedules: (force: boolean, deviceIds: readonly string[]) => Promise<SchedulesResponse>,
  readRecord: (deviceId: string, scheduleId: string) => Promise<ScheduleRecord | null>,
): Promise<string | null> {
  const listed = await listSchedules(true, [wanted.deviceId]).catch(() => null);
  const { input } = wanted;
  const named = (listed?.schedules ?? []).filter(
    (item) =>
      item.executorId === wanted.deviceId &&
      item.name === input.name &&
      !wanted.knownIds.has(item.id),
  );
  const matches = await Promise.all(
    named.map(async (item) => {
      const record = await readRecord(wanted.deviceId, item.scheduleId).catch(() => null);
      return record &&
        CREATED_FIELDS.every((key) => sameValue(record[key] || null, input[key] || null)) &&
        NOTIFY_FIELDS.every((key) => Boolean(record.notify?.[key]) === Boolean(input.notify[key])) &&
        (input.persistentSession || sameValue(record.targetSessionId, input.targetSessionId))
        ? item.id
        : null;
    }),
  );
  const found = matches.filter((id) => id !== null);
  return found.length === 1 ? found[0]! : null;
}
