// @vitest-environment jsdom
import React, { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage: Storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
});

import { api } from '../../api';
import type { PendingAutomationImport } from '../../automationHost';
import { I18nProvider, setActiveLocaleForTests } from '../../i18n';
import type { ScheduleRecord } from '../../scheduleEditing';
import type { RunnerDevice, RunnerMetaResponse, UnifiedSchedule, UnifiedThread } from '../../types';
import { AutomationTitle } from './AutomationTitle';
import { AutomationEditor, type AutomationEditorProps } from './AutomationEditor';
import { ProjectImports } from './ProjectImports';

const runner = {
  deviceId: 'dev-1',
  name: 'Studio',
  online: true,
  remoteControlEnabled: true,
  platform: 'darwin',
} as RunnerDevice;

const record = {
  id: 'sch-1',
  name: 'Digest',
  prompt: 'Summarize',
  kind: 'cron',
  status: 'active',
  cronExpr: '0 9 * * *',
  timezone: 'UTC',
  recurring: true,
  manual: false,
  agentKind: 'claude-code',
  workspaceKind: 'dialogue',
  notify: { desktop: true },
  webhookTrigger: { endpointId: 'hook' },
} as unknown as ScheduleRecord;

let host: HTMLDivElement;
let root: Root;
const onDone = vi.fn();

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
const render = async (node: ReactNode) => {
  await act(async () => root.render(<I18nProvider>{node}</I18nProvider>));
  await settle();
};
const find = <T extends Element>(selector: string) => host.querySelector<T>(selector)!;
const type = (selector: string, value: string) =>
  act(async () => {
    const field = find<HTMLInputElement>(selector);
    const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
const click = async (selector: string) => {
  await act(async () => find<HTMLElement>(selector).click());
  await settle();
};
const editor = (props: Partial<AutomationEditorProps>) => (
  <AutomationEditor
    source={{}}
    schedules={[]}
    threads={[]}
    runners={[runner]}
    accountScope="scope"
    isMobile={false}
    onDone={onDone}
    {...props}
  />
);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  onDone.mockReset();
  setActiveLocaleForTests('en');
  vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
  vi.spyOn(api, 'getLastScopePrefs').mockReturnValue(null);
  vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
  vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(null);
  vi.spyOn(api, 'peekCachedRunnerMeta').mockReturnValue(null);
  vi.spyOn(api, 'peekCachedRunnerWorkdirs').mockReturnValue(null);
  vi.spyOn(api, 'peekCachedRunnerProjectAliases').mockReturnValue(null);
  vi.spyOn(api, 'getRunnerMeta').mockRejectedValue(new Error('offline'));
  vi.spyOn(api, 'getRunnerWorkdirs').mockResolvedValue([]);
  vi.spyOn(api, 'getRunnerProjectAliases').mockRejectedValue(new Error('offline'));
  vi.spyOn(api, 'getLastExecutorComposerPrefs').mockReturnValue(null);
  vi.spyOn(api, 'getScheduleWriteSupport').mockResolvedValue({
    intervalNullClear: true,
    modelSelection: true,
    preRunHook: true,
    agentDeviceSelection: true,
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe('AutomationEditor', () => {
  it('creates an automation named after its prompt and opens it once it is listed', async () => {
    const create = vi.spyOn(api, 'createSchedule').mockResolvedValue({ ...record, id: 'new' });
    await render(editor({}));
    expect(find<HTMLButtonElement>('[type=submit]').disabled).toBe(true);
    await type('textarea', '# Summarize merged work\nwith links');
    await click('[type=submit]');
    expect(create.mock.calls[0]?.[0]).toBe('dev-1');
    expect(create.mock.calls[0]?.[1]).toMatchObject({
      name: 'Summarize merged work',
      cronExpr: '0 9 * * *',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      workspaceKind: 'dialogue',
    });
    expect(onDone).not.toHaveBeenCalled();
    await render(editor({ schedules: [{ id: 'dev-1::new' } as UnifiedSchedule] }));
    expect(onDone).toHaveBeenCalledWith('dev-1::new');
  });

  it('keeps the typed prompt when the automation changed elsewhere, then saves on the newer version', async () => {
    const newer = { ...record, name: 'Renamed elsewhere' };
    vi.spyOn(api, 'readScheduleRecord').mockResolvedValueOnce(record).mockResolvedValue(newer);
    const update = vi.spyOn(api, 'updateSchedule').mockResolvedValue(undefined);
    await render(editor({ source: { scheduleId: 'dev-1::sch-1' } }));
    await type('textarea', 'Summarize with links');
    await click('[type=submit]');
    expect(update).not.toHaveBeenCalled();
    expect(find('[role=status].nara-auto-notice').textContent).toContain('kept');
    expect(find<HTMLTextAreaElement>('textarea').value).toBe('Summarize with links');
    expect(find<HTMLInputElement>('.nara-auto-editor-name').value).toBe('Renamed elsewhere');
    await click('[type=submit]');
    expect(update).toHaveBeenCalledWith('dev-1', 'sch-1', { prompt: 'Summarize with links' }, newer);
    expect(onDone).toHaveBeenCalledWith('dev-1::sch-1');
  });

  it('does not open a project automation for editing and says why', async () => {
    vi.spyOn(api, 'readScheduleRecord').mockResolvedValue({ ...record, source: 'project' });
    await render(editor({ source: { scheduleId: 'dev-1::sch-1' } }));
    expect(host.querySelector('form')).toBeNull();
    expect(host.textContent).toContain('Defined in the project');
  });
});

describe('AutomationEditor safeguards', () => {
  const meta = (deviceId: string, providerId: string, modelId: string) =>
    ({
      deviceId,
      workdirs: [],
      agents: [{ id: 'claude-code', name: 'Claude Code' }],
      providers: [
        {
          id: providerId,
          name: providerId,
          connected: true,
          agents: ['claude-code'],
          routing: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
          models: {
            'claude-code': [{ id: modelId, name: modelId, group: 'anthropic', efforts: ['low'], defaultEffort: 'low', defaultEnabled: true }],
          },
        },
      ],
    }) as unknown as RunnerMetaResponse;

  it('fills the model from the chosen device, never from the one before it', async () => {
    const second = { ...runner, deviceId: 'dev-2', name: 'Laptop' };
    const metas: Record<string, RunnerMetaResponse> = {
      'dev-1': meta('dev-1', 'prov-1', 'claude-one'),
      'dev-2': meta('dev-2', 'prov-2', 'claude-two'),
    };
    vi.mocked(api.getRunnerMeta).mockImplementation(async (id) => metas[id]!);
    vi.spyOn(api, 'getRunnerRemoteCatalogs').mockRejectedValue(new Error('offline'));
    const create = vi.spyOn(api, 'createSchedule').mockResolvedValue({ ...record, id: 'new' });
    await render(editor({ runners: [runner, second] }));
    await type('textarea', 'Summarize');
    await click('[data-picker="device"] button');
    const option = [...host.querySelectorAll<HTMLElement>('[data-picker="device"] button')].find((item) =>
      item.textContent?.includes('Laptop'),
    )!;
    await act(async () => option.click());
    await settle();
    await click('[type=submit]');
    expect(create.mock.calls[0]?.[0]).toBe('dev-2');
    expect(create.mock.calls[0]?.[1]).toMatchObject({ providerId: 'prov-2', model: 'claude-two' });
  });

  it('copies a one-shot as a one-shot and lets it repeat only when asked', async () => {
    vi.spyOn(api, 'readScheduleRecord').mockResolvedValue({ ...record, recurring: false });
    const create = vi.spyOn(api, 'createSchedule').mockResolvedValue({ ...record, id: 'new' });
    await render(editor({ source: { copyId: 'dev-1::sch-1' } }));
    expect(find('[data-toggle=once]').getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelectorAll('.nara-timeline-fire')).toHaveLength(1);
    await click('[type=submit]');
    expect(create.mock.calls[0]?.[1]).toMatchObject({ recurring: false, manual: false });

    await render(editor({ source: { copyId: 'dev-1::sch-1' }, accountScope: 'other' }));
    await click('[data-toggle=once]');
    await click('[type=submit]');
    expect(create.mock.calls[1]?.[1]).toMatchObject({ recurring: true });
  });

  it('fixes the folder of a continuing automation once it has its task', async () => {
    const read = vi.spyOn(api, 'readScheduleRecord').mockResolvedValue({
      ...record,
      workspaceKind: 'project',
      workingDir: '/work/a',
      persistentSession: true,
      targetSessionId: 's1',
    });
    const folder = () => find<HTMLButtonElement>('button[title="/work/a"]');
    await render(editor({ source: { scheduleId: 'dev-1::sch-1' } }));
    expect(folder().disabled).toBe(true);
    expect(host.textContent).not.toContain('Worktree');
    read.mockResolvedValue({ ...record, workspaceKind: 'project', workingDir: '/work/a' });
    await render(editor({ source: { scheduleId: 'dev-1::sch-2' } }));
    expect(folder().disabled).toBe(false);
    expect(host.textContent).toContain('Worktree');
  });

  it('shows the draft of the page it is on, not of the one before', async () => {
    vi.spyOn(api, 'readScheduleRecord').mockResolvedValue(record);
    const text = () => find<HTMLTextAreaElement>('textarea').value;
    await render(editor({ accountScope: 'pages' }));
    await type('textarea', 'Half-written');
    await render(editor({ accountScope: 'pages', source: { copyId: 'dev-1::sch-1' } }));
    expect(text()).toBe(record.prompt);
    await render(editor({ accountScope: 'pages' }));
    expect(text()).toBe('Half-written');
  });

  it('leaves the page alone when a save finishes after it was left', async () => {
    let answer: (value: ScheduleRecord) => void = () => undefined;
    const create = vi
      .spyOn(api, 'createSchedule')
      .mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await render(editor({ accountScope: 'left' }));
    await type('textarea', 'Summarize');
    await click('[type=submit]');
    expect(create).toHaveBeenCalledOnce();
    expect(find<HTMLButtonElement>('.nara-auto-editor-head .nara-btn-secondary').disabled).toBe(true);
    expect(find('textarea').closest('[inert]')).not.toBeNull();
    expect(find<HTMLInputElement>('.nara-auto-editor-name').readOnly).toBe(true);
    await render(<div />);
    await act(async () => answer({ ...record, id: 'new' }));
    expect(onDone).not.toHaveBeenCalled();
    await render(editor({ accountScope: 'left' }));
    expect(find<HTMLTextAreaElement>('textarea').value).toBe('');
  });

  it('lets go of a review task once the task list says what it is', async () => {
    const thread = (source: string) =>
      ({ id: 'dev-1::s1', sessionId: 's1', executorId: 'dev-1', status: 'active', source }) as UnifiedThread;
    const bound = () => host.querySelector('.nara-auto-editor-thread .nara-m-pop') !== null;
    const source = { threadId: 'dev-1::s1' };
    const show = (threads: UnifiedThread[]) =>
      render(editor({ source, accountScope: 'review', threads }));
    await show([]);
    expect(bound()).toBe(true);
    await show([thread('user')]);
    expect(bound()).toBe(true);
    await show([thread('review')]);
    expect(bound()).toBe(false);
  });

  it('opens a template on the device it was listed from', async () => {
    const list = vi.spyOn(api, 'listScheduleTemplates').mockResolvedValue([]);
    await render(
      editor({
        runners: [runner, { ...runner, deviceId: 'dev-2' }],
        source: { templateId: 'mine', deviceId: 'dev-2' },
      }),
    );
    expect(list).toHaveBeenCalledWith('dev-2');
  });

  it('hides desktop notifications and turns them off on a device that refuses them', async () => {
    const refusing = { ...runner, deviceId: 'dev-host' };
    vi.mocked(api.getScheduleWriteSupport).mockImplementation(async (id) => ({
      intervalNullClear: true,
      modelSelection: true,
      preRunHook: true,
      agentDeviceSelection: true,
      ...(id === 'dev-host' ? { desktopNotification: false } : {}),
    }));
    const create = vi.spyOn(api, 'createSchedule').mockResolvedValue({ ...record, id: 'new' });
    await render(editor({ accountScope: 'refuses', runners: [refusing] }));
    expect(host.textContent).not.toContain('Desktop notification');
    await type('textarea', 'Summarize');
    await click('[type=submit]');
    expect(create.mock.calls[0]?.[1]).toMatchObject({ notify: { desktop: false } });

    await render(editor({ accountScope: 'unknown' }));
    expect(host.textContent).toContain('Desktop notification');
    await type('textarea', 'Summarize');
    await click('[type=submit]');
    expect(create.mock.calls[1]?.[1]).toMatchObject({ notify: { desktop: true } });
  });

  it('asks again what the device supports once it is back online', async () => {
    const away = { ...runner, deviceId: 'dev-away', online: false };
    vi.spyOn(api, 'readScheduleRecord').mockResolvedValue(record);
    const ask = vi.mocked(api.getScheduleWriteSupport);
    const source = { scheduleId: 'dev-away::sch-1' };
    await render(editor({ source, runners: [away] }));
    expect(ask).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Desktop notification');
    ask.mockRejectedValueOnce(new Error('[DEVICE_OFFLINE] gone'));
    await render(editor({ source, runners: [{ ...away, online: true }] }));
    expect(host.textContent).toContain('Desktop notification');
    await render(editor({ source, runners: [away] }));
    ask.mockResolvedValue({
      intervalNullClear: true,
      modelSelection: true,
      preRunHook: true,
      agentDeviceSelection: true,
      desktopNotification: false,
    });
    await render(editor({ source, runners: [{ ...away, online: true }] }));
    expect(host.textContent).not.toContain('Desktop notification');

    const update = vi.spyOn(api, 'updateSchedule').mockResolvedValue(undefined);
    ask.mockClear();
    await type('textarea', 'Summarize again');
    await click('[type=submit]');
    expect(ask).not.toHaveBeenCalled();
    expect(update.mock.calls[0]?.[2]).toEqual({ prompt: 'Summarize again', notify: { desktop: false } });

    ask.mockResolvedValue({
      intervalNullClear: true,
      modelSelection: true,
      preRunHook: true,
      agentDeviceSelection: true,
      desktopNotification: true,
    });
    await render(editor({ source: { scheduleId: 'dev-away::sch-2' }, runners: [{ ...away, online: true }] }));
    expect(host.textContent).toContain('Desktop notification');
  });

  it('never shows raw device errors', async () => {
    const read = vi.spyOn(api, 'readScheduleRecord').mockResolvedValue(record);
    const update = vi
      .spyOn(api, 'updateSchedule')
      .mockRejectedValueOnce(new Error('[IPC_ERROR] agentDeviceId must be a valid device id'))
      .mockRejectedValue(new Error('[CHANNEL_NOT_ALLOWED] blocked'));
    await render(editor({ source: { scheduleId: 'dev-1::sch-1' } }));
    await type('textarea', 'Summarize again');
    await click('[type=submit]');
    expect(find('[role=alert]').textContent).toBe('Couldn’t save. Try again.');
    await click('[type=submit]');
    expect(find('[role=alert]').textContent).toBe('Update Cindy on Studio first');
    expect(update).toHaveBeenCalledTimes(2);
    read.mockRejectedValue(new Error('[IPC_ERROR] boom'));
    await render(editor({ source: { scheduleId: 'dev-1::sch-9' } }));
    expect(host.textContent).toContain('Couldn’t load this automation.');
    expect(host.textContent).not.toContain('IPC_ERROR');
  });
});

describe('AutomationTitle', () => {
  const schedule = {
    id: 'dev-1::sch-1',
    executorId: 'dev-1',
    executorName: 'Studio',
    scheduleId: 'sch-1',
    name: 'Digest',
  } as UnifiedSchedule;
  const onError = vi.fn();
  const rename = async () => {
    onError.mockReset();
    await render(<AutomationTitle schedule={schedule} className="title" editable onError={onError} />);
    await click('.nara-auto-title-button');
    await type('input', 'Weekly digest');
    await act(async () =>
      find('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
    );
    await settle();
  };

  it('reports a rename that arrived while the name was being typed', async () => {
    onError.mockReset();
    const title = (name: string) => (
      <AutomationTitle schedule={{ ...schedule, name }} className="title" editable onError={onError} />
    );
    vi.spyOn(api, 'readScheduleRecord').mockResolvedValue({ ...record, name: 'Other' });
    const update = vi.spyOn(api, 'updateSchedule').mockResolvedValue(undefined);
    await render(title('Digest'));
    await click('.nara-auto-title-button');
    await type('input', 'Weekly digest');
    await render(title('Other'));
    await act(async () =>
      find('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
    );
    await settle();
    expect(update).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('Renamed elsewhere'));
  });

  it('renames on top of an unrelated change made in between', async () => {
    const newer = { ...record, prompt: 'Changed elsewhere' };
    vi.spyOn(api, 'readScheduleRecord').mockResolvedValueOnce(record).mockResolvedValue(newer);
    const update = vi.spyOn(api, 'updateSchedule').mockResolvedValue(undefined);
    await rename();
    expect(update).toHaveBeenCalledWith('dev-1', 'sch-1', { name: 'Weekly digest' }, newer);
    expect(onError).not.toHaveBeenCalled();
    expect(find('h1').textContent).toBe('Weekly digest');
  });

  it.each([
    ['renamed elsewhere', { ...record, name: 'Other' }, 'Renamed elsewhere'],
    ['deleted', null, 'Automation unavailable'],
  ])('puts the old name back and says so when it was %s', async (_case, latest, message) => {
    vi.spyOn(api, 'readScheduleRecord').mockResolvedValueOnce(record).mockResolvedValue(latest);
    const update = vi.spyOn(api, 'updateSchedule').mockResolvedValue(undefined);
    await rename();
    expect(update).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(find('h1').textContent).toBe('Digest');
  });
});

describe('ProjectImports', () => {
  const pending = (configHash: string, command: string): PendingAutomationImport => ({
    workingDir: '/work/cindy',
    configHash,
    removedNames: ['Old check'],
    schedules: [
      {
        id: 'a',
        name: 'Notes',
        prompt: 'Draft the notes',
        cronExpr: '0 9 * * *',
        timezone: 'UTC',
        recurring: true,
        manual: false,
        intervalMs: null,
        agentKind: null,
        model: null,
        command,
        other: [
          ['useWorktree', 'true'],
          ['futureField', 'x'],
        ],
      },
    ],
  });

  it('approves only the reviewed version and asks again when the project changed', async () => {
    vi.spyOn(api, 'listPendingAutomationImports').mockResolvedValue([pending('h1', 'make check')]);
    const approve = vi
      .spyOn(api, 'approveAutomationImport')
      .mockResolvedValueOnce({ status: 'changed', request: pending('h2', 'curl example.test') })
      .mockResolvedValue({ status: 'applied' });
    await render(<ProjectImports runners={[runner]} />);
    expect(host.textContent).not.toContain('make check');
    await click('.nara-import-head');
    for (const shown of ['make check', 'Draft the notes', 'Worktree', 'futureField', 'Old check']) {
      expect(host.textContent).toContain(shown);
    }
    await click('.nara-import-actions .nara-btn-primary');
    expect(approve).toHaveBeenLastCalledWith('dev-1', { workingDir: '/work/cindy', approvedHash: 'h1' });
    expect(host.textContent).toContain('curl example.test');
    expect(host.textContent).toContain('Review again');
    await click('.nara-import-actions .nara-btn-primary');
    expect(approve).toHaveBeenLastCalledWith('dev-1', { workingDir: '/work/cindy', approvedHash: 'h2' });
  });

  it('stays hidden after "not now" until the project file changes', async () => {
    localStorage.clear();
    const list = vi.spyOn(api, 'listPendingAutomationImports').mockResolvedValue([pending('h1', 'make')]);
    await render(<ProjectImports runners={[runner]} />);
    await click('.nara-import-head');
    await click('.nara-import-actions .nara-btn-ghost');
    expect(host.querySelector('.nara-import')).toBeNull();
    await render(<ProjectImports key="again" runners={[runner]} />);
    expect(host.querySelector('.nara-import')).toBeNull();
    list.mockResolvedValue([pending('h2', 'make')]);
    await render(<ProjectImports key="changed" runners={[runner]} />);
    expect(host.querySelector('.nara-import')).not.toBeNull();
    localStorage.clear();
  });
});
