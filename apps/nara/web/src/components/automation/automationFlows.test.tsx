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
import type { RunnerDevice, UnifiedSchedule } from '../../types';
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
