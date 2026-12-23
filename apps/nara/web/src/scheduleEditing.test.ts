import { describe, expect, it, vi } from 'vitest';
import { applyScheduleWhen, readScheduleWhen } from './scheduleWhen';
import {
  buildSchedulePatch,
  chooseDraftModel,
  pinModelLocation,
  draftFromRecord,
  duplicateDraft,
  findCreatedSchedule,
  isTimingLocked,
  rebaseDraft,
  saveScheduleEdit,
  scheduleCreateInput,
  scheduleEditBlock,
  scheduleExtras,
  scheduleUpdatePatch,
  type ScheduleRecord,
} from './scheduleEditing';

const support = {
  intervalNullClear: true,
  modelSelection: true,
  preRunHook: true,
  agentDeviceSelection: true,
};

const record = (patch: Partial<ScheduleRecord> = {}): ScheduleRecord => ({
  id: 'sch-1',
  name: 'Audit',
  prompt: 'Check it',
  source: 'user',
  kind: 'cron',
  cronExpr: '0 9 * * 1-5',
  timezone: 'Asia/Shanghai',
  recurring: true,
  manual: false,
  agentKind: 'claude-code',
  model: 'opus',
  providerId: 'p1',
  workspaceKind: 'project',
  workingDir: '/work/a',
  useWorktree: false,
  notify: { desktop: true, feishu: false },
  status: 'active',
  nextFireAt: 100,
  webhookTrigger: { endpointId: 'e1' },
  preRunHook: { command: 'check.sh' },
  expireAt: 5_000,
  ...patch,
});

const model = {
  item: { modelId: 'gpt', providerId: 'p2', kind: 'builtin' },
  harness: { id: 'codex', wireModelId: 'gpt-wire' },
  effort: 'high',
  speed: true,
} as unknown as Parameters<typeof chooseDraftModel>[1];

describe('schedule patches', () => {
  it('sends only what changed', () => {
    const current = record();
    const base = draftFromRecord(current);
    expect(buildSchedulePatch(current, base, base)).toEqual({});
    expect(buildSchedulePatch(current, base, { ...base, name: 'Renamed' })).toEqual({ name: 'Renamed' });
    expect(buildSchedulePatch(current, base, { ...base, notifyDesktop: false })).toEqual({
      notify: { desktop: false, feishu: false, wecomGroup: false },
    });
  });

  it('sends timing as one group and clears a former interval', () => {
    const current = record({ cronExpr: '*/30 * * * *', intervalMs: 1_800_000 });
    const base = draftFromRecord(current);
    const daily = applyScheduleWhen(base, { ...readScheduleWhen(base), kind: 'daily', time: '08:00' });
    expect(buildSchedulePatch(current, base, daily)).toEqual({
      cronExpr: '0 8 * * *',
      timezone: 'Asia/Shanghai',
      manual: false,
      intervalMs: null,
    });
  });

  it('leaves an interval the form cannot offer alone', () => {
    const current = record({ cronExpr: '0 9 * * *', intervalMs: 7 * 60_000 });
    const base = draftFromRecord(current);
    expect(buildSchedulePatch(current, base, { ...base, name: 'B' })).toEqual({ name: 'B' });
  });

  it('sends the whole model route, including fields it has to clear', () => {
    const current = record({ modelAgentDeviceId: 'other', modelGroup: 'pool', effort: 'low' });
    const base = draftFromRecord(current);
    expect(buildSchedulePatch(current, base, chooseDraftModel(base, model))).toEqual({
      agentKind: 'codex',
      modelAgentKind: 'codex',
      modelAgentDeviceId: '',
      model: 'gpt-wire',
      providerId: 'p2',
      effort: 'high',
      fastMode: true,
      modelGroup: null,
    });
  });

  it('keeps a model picked for the automation computer there when the task runs elsewhere', () => {
    const current = record({ targetSessionId: 's1', model: 'old', modelAgentKind: 'codex' });
    const base = draftFromRecord(current);
    const local = chooseDraftModel(base, model, true);
    expect(buildSchedulePatch(current, base, local)).toMatchObject({ modelAgentDeviceId: '' });
    expect(buildSchedulePatch(current, base, pinModelLocation(base))).toMatchObject({
      modelAgentDeviceId: '',
      model: 'old',
    });
    expect(scheduleCreateInput(local, support)).toMatchObject({ modelAgentDeviceId: '' });
    expect(scheduleCreateInput(chooseDraftModel(base, model), support)).not.toHaveProperty(
      'modelAgentDeviceId',
    );
  });

  it('moves between a bound task and a project', () => {
    const current = record({ targetSessionId: 's1' });
    const base = draftFromRecord(current);
    expect(buildSchedulePatch(current, base, { ...base, targetSessionId: '', boundAgent: undefined })).toEqual({
      workspaceKind: 'project',
      workingDir: '/work/a',
      targetSessionId: null,
    });
  });

  it('adapts to devices that cannot clear an interval or pick a model location', () => {
    const current = record({ cronExpr: '*/30 * * * *', intervalMs: 1_800_000 });
    const base = draftFromRecord(current);
    const daily = applyScheduleWhen(base, { ...readScheduleWhen(base), kind: 'daily' });
    const patch = scheduleUpdatePatch(current, base, daily, { ...support, intervalNullClear: false });
    expect(patch).not.toHaveProperty('intervalMs');
    expect(patch).toMatchObject({ cronExpr: '0 9 * * *', manual: false, notify: { desktop: true } });
    const remote = chooseDraftModel(base, { ...model, item: { ...model.item, agentDeviceId: 'mac' } });
    expect(() =>
      scheduleUpdatePatch(current, base, remote, { ...support, agentDeviceSelection: false }),
    ).toThrow();
  });
});

describe('what can be edited', () => {
  it('names why a schedule is off limits', () => {
    expect(scheduleEditBlock(record())).toBeNull();
    expect(scheduleEditBlock(record({ source: 'project' }))).toBe('project');
    expect(scheduleEditBlock(record({ source: 'bot' }))).toBe('buddy');
    expect(scheduleEditBlock(record({ executionMode: 'script' }))).toBe('script');
    expect(scheduleEditBlock(record({ jobType: 'issue-triage' }))).toBe('other');
  });

  it('locks timing it cannot express and lists the settings it keeps', () => {
    expect(isTimingLocked(record())).toBe(false);
    expect(isTimingLocked(record({ recurring: false }))).toBe(true);
    expect(isTimingLocked(record({ recurring: false, manual: true }))).toBe(false);
    expect(isTimingLocked(record({ prTrigger: { on: 'any' } }))).toBe(true);
    expect(scheduleExtras(record())).toEqual(['webhook', 'precheck', 'deadline']);
  });
});

it('duplicates the task without its triggers and checks', () => {
  const input = scheduleCreateInput(
    duplicateDraft(record({ persistentSession: true, targetSessionId: 's1' }), 'Audit copy'),
    support,
  );
  expect(input).toMatchObject({ name: 'Audit copy', persistentSession: true, workingDir: '/work/a' });
  expect(Object.keys(input)).not.toEqual(
    expect.arrayContaining(['preRunHook']),
  );
  expect(input).not.toHaveProperty('targetSessionId');
  expect(input).not.toHaveProperty('webhookTrigger');
});

describe('saving', () => {
  const edit = (current: ScheduleRecord) => {
    const baseline = draftFromRecord(current);
    return { record: current, baseline, draft: { ...baseline, name: 'Mine' }, support };
  };

  it('guards with the record it just read, even after the schedule fired', async () => {
    const latest = record({ nextFireAt: 900, lastFiredAt: 800, updatedAt: 800 });
    const write = vi.fn().mockResolvedValue({});
    await expect(saveScheduleEdit({ read: async () => latest, write }, edit(record()))).resolves.toEqual({
      status: 'saved',
    });
    expect(write).toHaveBeenCalledExactlyOnceWith({ name: 'Mine' }, latest);
  });

  it('reads again when the device moved on in between', async () => {
    const write = vi.fn().mockRejectedValueOnce(new Error('[INTERNAL] Schedule changed; refresh')).mockResolvedValue({});
    const read = vi.fn().mockResolvedValue(record());
    await expect(saveScheduleEdit({ read, write }, edit(record()))).resolves.toEqual({ status: 'saved' });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('stops on a newer definition and keeps the edits when rebasing', async () => {
    const latest = record({ prompt: 'Theirs', name: 'Theirs too' });
    const write = vi.fn();
    const mine = edit(record());
    await expect(saveScheduleEdit({ read: async () => latest, write }, mine)).resolves.toEqual({
      status: 'conflict',
      latest,
    });
    expect(write).not.toHaveBeenCalled();
    expect(rebaseDraft(mine.draft, mine.baseline, draftFromRecord(latest))).toMatchObject({
      name: 'Mine',
      prompt: 'Theirs',
    });
  });

  it('starts fresh even when the first run picked a task while editing', async () => {
    const opened = record({ persistentSession: true });
    const latest = record({ persistentSession: true, targetSessionId: 's9' });
    const write = vi.fn(async () => undefined);
    const baseline = draftFromRecord(opened);
    await saveScheduleEdit(
      { read: async () => latest, write },
      { record: opened, baseline, draft: { ...baseline, persistentSession: false }, support },
    );
    expect(write).toHaveBeenCalledWith({ persistentSession: false, targetSessionId: null, workspaceKind: 'project' }, latest);
  });

  it('stays with the task the first run picked when that task is chosen', () => {
    const current = record({ persistentSession: true, targetSessionId: 's9' });
    const base = draftFromRecord(current);
    const patch = scheduleUpdatePatch(current, base, { ...base, persistentSession: false }, support);
    expect(patch).toMatchObject({ persistentSession: false });
    expect(patch).not.toHaveProperty('targetSessionId');
  });

  it('reports a schedule that is gone', async () => {
    await expect(
      saveScheduleEdit({ read: async () => null, write: vi.fn() }, edit(record())),
    ).resolves.toEqual({ status: 'missing' });
  });
});

describe('an automation whose creation got no answer', () => {
  const listed = (names: string[]) => async () =>
    ({
      schedules: names.map((name, index) => ({
        id: `dev::${index}`,
        scheduleId: String(index),
        executorId: 'dev',
        name,
      })),
    }) as never;
  const input = scheduleCreateInput(draftFromRecord(record({ name: 'Nightly' })), support);
  const wanted = { deviceId: 'dev', input, knownIds: new Set(['dev::0']) };
  const same = async () => record({ name: 'Nightly' });

  it('is recognised when the device did create it', async () => {
    await expect(findCreatedSchedule(wanted, listed(['Nightly', 'Nightly']), same)).resolves.toBe('dev::1');
  });

  it('is recognised even after its first run picked a task', async () => {
    const lasting = record({ name: 'Nightly', persistentSession: true });
    const asked = { ...wanted, input: scheduleCreateInput(draftFromRecord(lasting), support) };
    const ran = async () => ({ ...lasting, targetSessionId: 's9' });
    await expect(findCreatedSchedule(asked, listed(['Other', 'Nightly']), ran)).resolves.toBe('dev::1');
  });

  it('is not confused with one of the same name that was there before', async () => {
    await expect(findCreatedSchedule(wanted, listed(['Nightly']), same)).resolves.toBeNull();
    const unknown = { ...wanted, knownIds: new Set<string>() };
    const others = [
      { prompt: 'Something else' },
      { manual: true, recurring: false },
      { model: 'sonnet' },
      { useWorktree: true },
      { notify: { desktop: false, feishu: false } },
    ];
    for (const patch of others) {
      const other = async () => record({ name: 'Nightly', ...patch });
      await expect(findCreatedSchedule(unknown, listed(['Nightly']), other)).resolves.toBeNull();
    }
    await expect(
      findCreatedSchedule(unknown, listed(['Nightly', 'Nightly']), same),
    ).resolves.toBeNull();
  });
});

it('creates a copied one-shot as a one-shot unless repeating was chosen', () => {
  const copy = duplicateDraft(record({ recurring: false }), 'Copy');
  expect(scheduleCreateInput(copy, support, true)).toMatchObject({ recurring: false, manual: false });
  expect(scheduleCreateInput(copy, support)).toMatchObject({ recurring: true, manual: false });
});

describe('a device that refuses desktop notifications', () => {
  const refuses = { ...support, desktopNotification: false };
  const current = record({ notify: { desktop: true, feishu: true } });
  const base = draftFromRecord(current);

  it('gets them turned off in anything created', () => {
    expect(scheduleCreateInput(base, refuses).notify).toMatchObject({ desktop: false, feishu: true });
    expect(scheduleCreateInput(base, { ...support, desktopNotification: true }).notify.desktop).toBe(true);
    expect(scheduleCreateInput(base, support).notify.desktop).toBe(true);
  });

  it('gets them turned off along with any other edit, keeping the other channels', () => {
    const renamed = { ...base, name: 'Mine' };
    expect(scheduleUpdatePatch(current, base, renamed, refuses)).toEqual({
      name: 'Mine',
      notify: { desktop: false, feishu: true },
    });
    expect(scheduleUpdatePatch(current, base, renamed, support)).toEqual({ name: 'Mine' });
    expect(scheduleUpdatePatch(current, base, base, refuses)).toEqual({});
    const silent = record({ notify: { desktop: false, feishu: false } });
    const quiet = draftFromRecord(silent);
    expect(scheduleUpdatePatch(silent, quiet, { ...quiet, name: 'Mine' }, refuses)).toEqual({ name: 'Mine' });
  });

  it('is still recognised as having created the automation', async () => {
    const input = scheduleCreateInput(base, refuses);
    await expect(
      findCreatedSchedule(
        { deviceId: 'dev', input, knownIds: new Set() },
        async () =>
          ({ schedules: [{ id: 'dev::1', scheduleId: '1', executorId: 'dev', name: input.name }] }) as never,
        async () => record({ notify: { desktop: false, feishu: true } }),
      ),
    ).resolves.toBe('dev::1');
  });
});
