// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage: Storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
});

const catalogReads = vi.hoisted(() => [] as Array<{ executorId: string; enabled: boolean }>);
const catalogState = vi.hoisted(() => ({ catalog: { allItems: [] } as unknown }));

vi.mock('../useRunnerModelCatalog', () => ({
  useRunnerModelCatalog: (args: { executorId: string; enabled: boolean }) => {
    catalogReads.push({ executorId: args.executorId, enabled: args.enabled });
    return { catalog: catalogState.catalog, runnerMeta: null, loading: false };
  },
}));

import { DEFAULT_ORCA_COLLABORATION_SETTINGS, type OrcaTeamWorker } from '@cindy/maker-shared/orca-team';
import { api } from '../api';
import { I18nProvider } from '../i18n';
import { buildModelPickerCatalog } from '../modelPicker';
import type { OrcaWorkerProjectSupport, RunnerDevice, UnifiedThread } from '../types';
import { OrcaWorkerModal } from './OrcaWorkerModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function runner(deviceId: string, name: string, online: boolean): RunnerDevice {
  return {
    deviceId,
    name,
    online,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '1.0.0',
    lastSeenAt: 0,
    transport: 'device-link',
    path: null,
    rttMs: null,
    linked: true,
    isSelf: false,
  };
}

const RUNNERS = [runner('dev-1', 'Studio', true), runner('dev-2', 'Linux box', true), runner('dev-3', 'Laptop', false)];
const LEAD = {
  id: 'dev-1::lead',
  sessionId: 'lead',
  executorId: 'dev-1',
  executorName: 'Studio',
  agentKind: 'claude-code',
  remoteHostId: null,
  workingDir: '/work/app',
} as unknown as UnifiedThread;

let container: HTMLDivElement;
let root: Root;

const flush = async () => {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

function setup(
  support: OrcaWorkerProjectSupport | Promise<OrcaWorkerProjectSupport>,
  inherited = { directory: '/work/app', baseRepo: '/work/app', exists: true },
  runners: RunnerDevice[] = RUNNERS,
) {
  vi.spyOn(api, 'listOrcaExecutionDevices').mockResolvedValue([
    { deviceId: 'dev-2', name: 'Linux box', platform: 'linux', supported: true, supportsAgentDevice: true },
    { deviceId: 'dev-3', name: 'Laptop', platform: 'darwin', supported: true },
  ]);
  vi.spyOn(api, 'readOrcaWorkerProjectSupport').mockReturnValue(Promise.resolve(support));
  const context = vi.spyOn(api, 'getOrcaWorkerProjectContext').mockResolvedValue({
    recordedDirectory: inherited.directory,
    inherited,
    dialogue: false,
    projects: [{ path: '/work/docs', name: 'docs', missing: false }],
  });
  const probe = vi.spyOn(api, 'probeOrcaWorkerProject').mockImplementation(async (_lead, directory) => ({
    directory,
    baseRepo: directory === '/work/docs/site' ? '/work/docs' : directory,
    exists: true,
  }));
  const list = vi.spyOn(api, 'listRunnerDirectory').mockImplementation(async (_deviceId, path) => {
    const resolved = path === '~' ? '/home' : path;
    return {
      path: resolved,
      parent: resolved === '/home' ? '/' : '/home',
      entries: resolved === '/home' ? [{ name: 'repo', path: '/home/repo' }] : [],
    };
  });
  const onCreateWorker = vi.fn(async () => undefined);
  const renderRunners = (currentRunners: RunnerDevice[]) => act(() => {
    root.render(
      <I18nProvider>
        <OrcaWorkerModal
          mode={{ kind: 'create', leadThreadId: 'dev-1::lead' }}
          leadThread={LEAD}
          existingWorkers={[]}
          runners={currentRunners}
          onClose={vi.fn()}
          onStartCollab={vi.fn(async () => undefined)}
          onCreateWorker={onCreateWorker}
          onUpdateWorker={vi.fn(async () => undefined)}
        />
      </I18nProvider>,
    );
  });
  renderRunners(runners);
  return { onCreateWorker, context, probe, list, renderRunners };
}

const q = <T extends Element>(selector: string) => container.querySelector<T>(selector);
const click = async (el: Element | null) => {
  act(() => {
    (el as HTMLElement).click();
  });
  await flush();
};
const submit = () => click(q('.nara-orca-modal-footer button[type="submit"]'));
const dirChip = () => q<HTMLButtonElement>('.nara-orca-dir-chip');
const dirRow = (label: string) =>
  [...container.querySelectorAll('.nara-orca-dir-list [role="option"]')].find((row) =>
    row.querySelector('.nara-popover-row-title')?.textContent === label,
  ) ?? null;
const selectDevice = async (deviceId: string) => {
  const select = [...container.querySelectorAll<HTMLSelectElement>('select')].find((el) =>
    [...el.options].some((option) => option.value === deviceId),
  )!;
  act(() => {
    select.value = deviceId;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
};
const sentOptions = (mock: ReturnType<typeof vi.fn>) => mock.mock.calls.at(-1)?.[1] as Record<string, unknown>;

beforeEach(() => {
  vi.spyOn(api, 'getOrcaCollaborationSettings').mockResolvedValue(DEFAULT_ORCA_COLLABORATION_SETTINGS);
  catalogReads.length = 0;
  catalogState.catalog = { allItems: [] };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('OrcaWorkerModal execution device reachability', () => {
  it('uses the Lead remote worker preset including its provider and effort only on another computer', async () => {
    vi.mocked(api.getOrcaCollaborationSettings).mockResolvedValue({
      ...DEFAULT_ORCA_COLLABORATION_SETTINGS,
      remoteWorkerModel: { agent: 'acp', model: 'team-model', providerId: 'acp-plugin:test:engine', effort: 'high' },
    });
    const { onCreateWorker } = setup({ project: false, dialogue: false });
    await flush();
    await selectDevice('dev-2');
    expect(q<HTMLSelectElement>('.nara-orca-task-toolbar select')?.selectedOptions[0]?.textContent).toContain('team-model · High');
    await submit();
    expect(sentOptions(onCreateWorker)).toMatchObject({ agent: 'acp', model: 'team-model', providerId: 'acp-plugin:test:engine', effort: 'high', executionDeviceId: 'dev-2' });
    expect(sentOptions(onCreateWorker)).not.toHaveProperty('agentDeviceId');
    await selectDevice('dev-1');
    await submit();
    expect(sentOptions(onCreateWorker)).toMatchObject({ agent: 'claude-code' });
    expect(sentOptions(onCreateWorker)).not.toHaveProperty('model');
  });

  it('rediscovers the selected runner when it reconnects after the Lead', async () => {
    const { renderRunners, onCreateWorker } = setup({ project: false, dialogue: false });
    await flush();
    await selectDevice('dev-2');
    renderRunners([]);
    await flush();
    vi.mocked(api.listOrcaExecutionDevices).mockResolvedValueOnce([]);
    renderRunners([RUNNERS[0]!]);
    await flush();
    await submit();
    expect(onCreateWorker).not.toHaveBeenCalled();
    renderRunners(RUNNERS);
    await flush();
    await submit();
    expect(sentOptions(onCreateWorker)).toMatchObject({ executionDeviceId: 'dev-2' });
  });

  it('shows unreachable devices as disabled, never reads their models and blocks submit', async () => {
    const { onCreateWorker, list } = setup({ project: false, dialogue: false });
    await flush();
    const options = [...container.querySelectorAll<HTMLOptionElement>('option')];
    const laptop = options.find((option) => option.value === 'dev-3')!;
    const linux = options.find((option) => option.value === 'dev-2')!;
    expect(laptop.disabled).toBe(true);
    expect(laptop.textContent).toBe('Laptop · Unreachable');
    expect(linux.disabled).toBe(false);

    await selectDevice('dev-3');
    expect(catalogReads.filter((read) => read.executorId === 'dev-3' && read.enabled)).toEqual([]);
    expect(dirChip()).toBeNull();
    expect(q<HTMLButtonElement>('.nara-orca-modal-footer button[type="submit"]')!.disabled).toBe(true);
    await submit();
    expect(onCreateWorker).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('treats the Lead computer going offline like an unreachable device', async () => {
    const offlineLead = [runner('dev-1', 'Studio', false), ...RUNNERS.slice(1)];
    const { onCreateWorker, context, list } = setup(
      { project: true, dialogue: true },
      undefined,
      offlineLead,
    );
    await flush();
    expect(catalogReads.filter((read) => read.enabled)).toEqual([]);
    expect(api.readOrcaWorkerProjectSupport).not.toHaveBeenCalled();
    expect(context).not.toHaveBeenCalled();
    expect(dirChip()).toBeNull();
    expect(q('.nara-orca-unreachable')?.textContent).toBe('Studio · Unreachable');
    expect(q<HTMLButtonElement>('.nara-orca-modal-footer button[type="submit"]')!.disabled).toBe(true);
    await submit();
    expect(onCreateWorker).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('closes an open directory step when the Lead computer drops offline', async () => {
    const { list } = setup({ project: true, dialogue: true });
    await flush();
    await click(dirChip());
    expect(q('.nara-orca-dir-list')).not.toBeNull();
    act(() => {
      root.render(
        <I18nProvider>
          <OrcaWorkerModal
            mode={{ kind: 'create', leadThreadId: 'dev-1::lead' }}
            leadThread={LEAD}
            existingWorkers={[]}
            runners={[runner('dev-1', 'Studio', false), ...RUNNERS.slice(1)]}
            onClose={vi.fn()}
            onStartCollab={vi.fn(async () => undefined)}
            onCreateWorker={vi.fn(async () => undefined)}
            onUpdateWorker={vi.fn(async () => undefined)}
          />
        </I18nProvider>,
      );
    });
    await flush();
    expect(q('.nara-orca-dir-list')).toBeNull();
    expect(dirChip()).toBeNull();
    expect(list).not.toHaveBeenCalled();
    expect(q<HTMLButtonElement>('.nara-orca-modal-footer button[type="submit"]')!.disabled).toBe(true);
  });
});

describe('OrcaWorkerModal Worker directory', () => {
  it('keeps keyboard focus in place as the directory steps open and close', async () => {
    setup({ project: true, dialogue: true });
    await flush();
    const escape = async () => {
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      await flush();
    };
    await click(dirChip());
    expect(document.activeElement).toBe(dirRow("Lead's project"));
    await click(dirRow('Another folder…'));
    expect(document.activeElement?.getAttribute('role')).toBe('combobox');
    await escape();
    expect(document.activeElement).toBe(dirRow('Another folder…'));
    await escape();
    expect(document.activeElement).toBe(dirChip());
    await click(dirChip());
    await click(dirRow('Chat'));
    expect(document.activeElement).toBe(dirChip());
    await click(dirChip());
    expect(document.activeElement).toBe(dirRow('Chat'));
  });

  it('keeps the old request and offers no directory step when the host lacks the capability', async () => {
    const { onCreateWorker, context } = setup({ project: false, dialogue: false });
    await flush();
    expect(dirChip()).toBeNull();
    expect(context).not.toHaveBeenCalled();
    await submit();
    expect(sentOptions(onCreateWorker)).toEqual({
      role: 'reviewer',
      label: expect.any(String),
      agent: 'claude-code',
    });
  });

  it('waits for the Lead directory lookup before allowing a Worker on the Lead computer', async () => {
    const { onCreateWorker } = setup(new Promise<OrcaWorkerProjectSupport>(() => undefined));
    await flush();
    expect(q<HTMLButtonElement>('.nara-orca-modal-footer button[type="submit"]')!.disabled).toBe(true);
    await submit();
    expect(onCreateWorker).not.toHaveBeenCalled();
    await selectDevice('dev-2');
    expect(q<HTMLButtonElement>('.nara-orca-modal-footer button[type="submit"]')!.disabled).toBe(false);
  });

  it('inherits the Lead project by default and sends a dialogue Worker when chosen', async () => {
    const { onCreateWorker } = setup({ project: true, dialogue: true });
    await flush();
    expect(dirChip()?.textContent).toBe("Lead's project");
    await submit();
    expect(sentOptions(onCreateWorker)).not.toHaveProperty('workingDir');
    expect(sentOptions(onCreateWorker)).not.toHaveProperty('workerDialogue');

    await click(dirChip());
    expect(q('.nara-orca-task-box')).toBeNull();
    await click(dirRow('Chat'));
    expect(dirChip()?.textContent).toBe('Chat');
    await submit();
    expect(sentOptions(onCreateWorker)).toMatchObject({ workerDialogue: true });
    expect(sentOptions(onCreateWorker)).not.toHaveProperty('workingDir');
  });

  it('blocks inheriting a Lead project that no longer exists until another directory is chosen', async () => {
    const { onCreateWorker } = setup(
      { project: true, dialogue: true },
      { directory: '/work/gone', baseRepo: null, exists: false },
    );
    await flush();
    const submitButton = () => q<HTMLButtonElement>('.nara-orca-modal-footer button[type="submit"]')!;
    expect(submitButton().disabled).toBe(true);
    await click(dirChip());
    expect(dirRow("Lead's project")?.textContent).toContain('Not found');
    await click(dirRow('Chat'));
    expect(submitButton().disabled).toBe(false);
    await submit();
    expect(sentOptions(onCreateWorker)).toMatchObject({ workerDialogue: true });
  });

  it('hides the dialogue choice when only the project capability is declared', async () => {
    setup({ project: true, dialogue: false });
    await flush();
    await click(dirChip());
    expect(dirRow('Chat')).toBeNull();
    expect(dirRow("Lead's project")).not.toBeNull();
  });

  it('probes another project on the Lead computer and sends its project and directory', async () => {
    const { onCreateWorker, probe } = setup({ project: true, dialogue: true });
    await flush();
    await click(dirChip());
    await click(dirRow('docs'));
    await submit();
    expect(probe).toHaveBeenCalledWith('dev-1::lead', '/work/docs');
    expect(sentOptions(onCreateWorker)).toMatchObject({ projectPath: '/work/docs', workingDir: '/work/docs' });
  });

  it('picks a specified path on the Lead computer with the folder path field', async () => {
    const { onCreateWorker, list } = setup({ project: true, dialogue: true });
    await flush();
    await click(dirChip());
    await click(dirRow('Another folder…'));
    await vi.waitFor(() => expect(list).toHaveBeenCalledWith('dev-1', '~'));
    await flush();
    expect(container.querySelectorAll('.nara-orca-modal-body input')).toHaveLength(1);
    await click(q('.nara-orca-modal-footer .nara-btn-primary'));
    expect(dirChip()?.textContent).toBe('home');
    await submit();
    expect(sentOptions(onCreateWorker)).toMatchObject({ projectPath: '/home', workingDir: '/home' });
  });

  it('offers dialogue or a specified path on another computer without the Lead capability', async () => {
    const { onCreateWorker, list } = setup({ project: false, dialogue: false });
    await flush();
    await selectDevice('dev-2');
    expect(dirChip()?.textContent).toBe('Chat');
    await submit();
    expect(sentOptions(onCreateWorker)).toMatchObject({ executionDeviceId: 'dev-2' });
    expect(sentOptions(onCreateWorker)).not.toHaveProperty('workingDir');

    await click(dirChip());
    expect(dirRow("Lead's project")).toBeNull();
    await click(dirRow('Another folder…'));
    await vi.waitFor(() => expect(list).toHaveBeenCalledWith('dev-2', '~'));
    await flush();
    await click(q('.nara-orca-modal-footer .nara-btn-primary'));
    await submit();
    expect(sentOptions(onCreateWorker)).toMatchObject({ executionDeviceId: 'dev-2', workingDir: '/home' });
    expect(sentOptions(onCreateWorker)).not.toHaveProperty('projectPath');
  });

  it('shows localized copy instead of the raw refusal and keeps the requested directory', async () => {
    const { onCreateWorker } = setup({ project: true, dialogue: true });
    onCreateWorker.mockRejectedValueOnce(
      new Error('[ORCA_WORKER_PROJECT_UNSUPPORTED] controlled device could not confirm Worker project support'),
    );
    await flush();
    await click(dirChip());
    await click(dirRow('Chat'));
    await submit();
    expect(q('[role="alert"]')?.textContent).toBe(
      "Couldn't confirm Worker directory support. No Worker was created.",
    );
    expect(dirChip()?.textContent).toBe('Chat');
    await submit();
    expect(sentOptions(onCreateWorker)).toMatchObject({ workerDialogue: true });
  });
});

describe('OrcaWorkerModal model choices', () => {
  it('lists one choice for two connections to the same login on the Lead computer', async () => {
    const claude = (id: string, name: string) => ({
      id,
      name,
      connected: true,
      subscriptionAccountKeys: ['anthropic:acct-1'],
      agents: ['claude-code'],
      routing: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
      models: {
        'claude-code': [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: [], contextWindow: 200_000 }],
      },
    });
    catalogState.catalog = buildModelPickerCatalog({
      deviceId: 'dev-1',
      workdirs: [],
      agents: [{ id: 'claude-code', name: 'Claude Code' }],
      providers: [claude('anthropic', 'Claude'), claude('anthropic-2', 'Claude 2')],
    });
    setup({ project: false, dialogue: false });
    await flush();
    const labels = [...container.querySelectorAll<HTMLOptionElement>('option')].map(
      (option) => option.textContent ?? '',
    );
    expect(labels.filter((label) => label.includes('Opus 5.5'))).toEqual(['Opus 5.5 · Claude']);
  });

  it('remembers the manual model on its runner and blocks submission if that model disappears', async () => {
    catalogState.catalog = buildModelPickerCatalog({
      deviceId: 'dev-2',
      workdirs: [],
      agents: [{ id: 'codex', name: 'Codex' }],
      providers: [{
        id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'],
        routing: { codex: { wireProtocol: 'openai-responses' } },
        models: { codex: [{ id: 'test-model', name: 'Test model', efforts: [] }] },
      }],
    });
    const { renderRunners, onCreateWorker } = setup({ project: false, dialogue: false });
    await flush();
    await selectDevice('dev-2');
    const picker = q<HTMLSelectElement>('.nara-orca-task-toolbar select')!;
    const key = picker.options[1]!.value;
    act(() => {
      picker.value = key;
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await selectDevice('dev-1');
    expect(picker.value).toBe('');
    await selectDevice('dev-2');
    expect(picker.value).toBe(key);
    await submit();
    expect(sentOptions(onCreateWorker)).toMatchObject({ model: 'test-model', executionDeviceId: 'dev-2', agent: 'codex' });
    expect(sentOptions(onCreateWorker)).not.toHaveProperty('agentDeviceId');
    catalogState.catalog = { allItems: [] };
    renderRunners(RUNNERS);
    await flush();
    expect(picker.selectedOptions[0]?.disabled).toBe(true);
    expect(q<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
    await submit();
    expect(onCreateWorker).toHaveBeenCalledTimes(1);
  });

  it('lists one choice when the duplicate connection holds a favorite for the same model', async () => {
    const claude = (id: string, name: string) => ({
      id,
      name,
      connected: true,
      subscriptionAccountKeys: ['anthropic:acct-1'],
      agents: ['claude-code'],
      routing: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
      models: {
        'claude-code': [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: [], contextWindow: 200_000 }],
      },
    });
    catalogState.catalog = buildModelPickerCatalog({
      deviceId: 'dev-1',
      workdirs: [],
      agents: [{ id: 'claude-code', name: 'Claude Code' }],
      providers: [claude('anthropic', 'Claude'), claude('anthropic-2', 'Claude 2')],
      favorites: [{ uid: 'fav-2', providerId: 'anthropic-2', modelId: 'claude-opus-5-5', agent: 'cc' }],
    });
    setup({ project: false, dialogue: false });
    await flush();
    const labels = [...container.querySelectorAll<HTMLOptionElement>('option')].map(
      (option) => option.textContent ?? '',
    );
    expect(labels.filter((label) => label.includes('Opus 5.5'))).toEqual(['Opus 5.5 · Claude']);
  });
});

describe('OrcaWorkerModal roles', () => {
  const type = async (input: HTMLInputElement, value: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
  };
  const edit = async (role: string, label: string) => {
    const onUpdateWorker = vi.fn(async () => undefined);
    const worker = { workerId: 'w1', sessionId: 's1', role, label } as OrcaTeamWorker;
    act(() => {
      root.render(
        <I18nProvider>
          <OrcaWorkerModal
            mode={{ kind: 'edit', leadThreadId: 'dev-1::lead', worker }}
            leadThread={LEAD}
            existingWorkers={[worker]}
            runners={RUNNERS}
            onClose={vi.fn()}
            onStartCollab={vi.fn(async () => undefined)}
            onCreateWorker={vi.fn(async () => undefined)}
            onUpdateWorker={onUpdateWorker}
          />
        </I18nProvider>,
      );
    });
    await flush();
    return { onUpdateWorker, inputs: [...container.querySelectorAll<HTMLInputElement>('input.nara-input')] };
  };

  it('creates the built-in role when its shown name is typed as a custom one', async () => {
    const { onCreateWorker } = setup({ project: false, dialogue: false });
    await flush();
    await click(q('.nara-orca-role-add-chip'));
    await type(q<HTMLInputElement>('.nara-orca-role-custom-input')!, ' develop ');
    await submit();
    expect(sentOptions(onCreateWorker)).toMatchObject({ role: 'developer', label: 'developer' });
    await type(q<HTMLInputElement>('.nara-orca-role-custom-input')!, 'Copywriter');
    await submit();
    expect(sentOptions(onCreateWorker)).toMatchObject({ role: 'Copywriter', label: 'copywriter' });
  });

  it('edits a role by its shown name and leaves an untouched one alone', async () => {
    const builtin = await edit('developer', 'developer');
    expect(builtin.inputs[0]!.value).toBe('Develop');
    await type(builtin.inputs[1]!, 'frontend');
    await submit();
    expect(builtin.onUpdateWorker).toHaveBeenLastCalledWith('dev-1::lead', 'w1', { label: 'frontend' });
    await type(builtin.inputs[0]!, 'review');
    await submit();
    expect(builtin.onUpdateWorker).toHaveBeenLastCalledWith('dev-1::lead', 'w1', {
      role: 'reviewer',
      label: 'frontend',
    });

    act(() => root.unmount());
    root = createRoot(container);
    const lookalike = await edit('Review', 'worker');
    await type(lookalike.inputs[1]!, 'copy');
    await submit();
    expect(lookalike.onUpdateWorker).toHaveBeenLastCalledWith('dev-1::lead', 'w1', { label: 'copy' });
  });
});
