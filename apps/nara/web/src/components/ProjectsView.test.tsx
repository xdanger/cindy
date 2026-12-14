// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：挂载真实的 `ProjectsView` 与 `NewProjectModal`，验证「项目」页的
 *   总览、详情操作（改名／静音／移除）以及新建项目对话框（先定文件夹：输入路径或选建议、
 *   可当场新建；再填项目名）
 *   各自向设备发出的请求，以及完成后页面的去向。
 * - Bug／规则依据：项目是「某台设备上的一个目录」，所有写操作都必须落到该设备的该目录；
 *   仍有进行中任务的项目不可移除（移除后它仍会因任务而出现）。
 * - 现有覆盖缺口：新页面。
 * - 最小失败输入：见各用例。
 * - tier：unit
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The runtime module reads its device id from storage as soon as it is imported.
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

import { api } from '../api';
import { I18nProvider } from '../i18n';
import { buildProjects, makeProjectId, type ProjectSummary } from '../projects';
import type { RunnerDevice, RunnerProjectCatalog, UnifiedThread } from '../types';
import { NewProjectModal, splitTypedPath } from './NewProjectModal';
import { ProjectsView } from './ProjectsView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.now();
const RUNNERS: RunnerDevice[] = [
  {
    deviceId: 'dev-mac',
    name: 'MacBook',
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '1.0.0',
    lastSeenAt: NOW,
    transport: 'agent-net',
    path: null,
    rttMs: null,
    linked: true,
    isSelf: false,
  },
];
const CATALOGS = new Map<string, RunnerProjectCatalog>([
  [
    'dev-mac',
    {
      deviceId: 'dev-mac',
      directories: [
        { path: '/work/app', lastUsedAt: NOW - 60_000, exists: true },
        { path: '/work/idle', lastUsedAt: NOW - 3_600_000, exists: true },
      ],
      settings: {
        platform: 'darwin',
        settingsSupported: true,
        settingsVersion: 10,
        aliases: [{ projectKey: 'local:/work/app', alias: 'The App' }],
        icons: {},
      },
    },
  ],
]);
const idOf = (dir: string) => makeProjectId('dev-mac', dir, 'darwin')!;
const THREADS: UnifiedThread[] = [
  {
    id: 'dev-mac::t1',
    sessionId: 't1',
    executorId: 'dev-mac',
    executorName: 'MacBook',
    executorOnline: true,
    title: 'Ship the thing',
    preview: 'Almost there',
    workingDir: '/work/app',
    projectDir: '/work/app',
    projectName: 'app',
    agentKind: 'claude-code',
    model: null,
    status: 'active',
    pinned: false,
    running: true,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: NOW - 120_000,
    updatedAt: NOW - 60_000,
  },
];

describe('Projects page', () => {
  let container: HTMLDivElement;
  let root: Root;
  let projects: ProjectSummary[];

  beforeEach(() => {
    projects = buildProjects({ runners: RUNNERS, threads: THREADS, catalogs: CATALOGS, now: NOW });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const flush = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  const click = async (target: Element | null | undefined) => {
    if (!target) throw new Error('Missing element to click');
    act(() => (target as HTMLElement).click());
    await flush();
  };
  const type = (input: HTMLInputElement, value: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const byLabel = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  const submit = async (form: HTMLFormElement | null | undefined) => {
    if (!form) throw new Error('Missing form');
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
  };

  function renderView(selectedProjectId: string | null, handlers: Partial<Parameters<typeof ProjectsView>[0]> = {}) {
    act(() => {
      root.render(
        <I18nProvider>
          <ProjectsView
            projects={projects}
            selectedProjectId={selectedProjectId}
            loading={false}
            canCreate
            onShowOverview={vi.fn()}
            onSelectProject={vi.fn()}
            onNewProject={vi.fn()}
            onOpenThread={vi.fn()}
            onNewThread={vi.fn()}
            onChanged={vi.fn()}
            {...handlers}
          />
        </I18nProvider>,
      );
    });
  }

  it('lists every project with where it lives, searches them, and opens one', async () => {
    const onSelectProject = vi.fn();
    const onNewProject = vi.fn();
    renderView(null, { onSelectProject, onNewProject });

    const rows = () => [...container.querySelectorAll<HTMLElement>('.nara-projects-table-row')];
    expect(rows().map((row) => row.querySelector('.nara-projects-table-title')?.textContent)).toEqual([
      'The App',
      'idle',
    ]);
    expect(rows()[0]!.querySelector('.nara-projects-table-sub')?.textContent).toBe('MacBook · /work/app');
    expect(rows()[0]!.querySelector('.nara-projects-table-count')?.textContent).toBe('1');
    // A project with a task in flight breathes; an idle one shows nothing.
    expect(rows()[0]!.querySelector('.nara-working-light')).not.toBeNull();
    expect(rows()[1]!.querySelector('.nara-working-light')).toBeNull();

    type(container.querySelector<HTMLInputElement>('.nara-projects-search input')!, 'idle');
    expect(rows()).toHaveLength(1);
    await click(rows()[0]);
    expect(onSelectProject).toHaveBeenCalledWith(expect.objectContaining({ id: idOf('/work/idle') }));

    await click(byLabel('New project'));
    expect(onNewProject).toHaveBeenCalledTimes(1);
  });

  it('renames and mutes a project on its device, and opens its threads', async () => {
    const save = vi.spyOn(api, 'saveRunnerProject').mockResolvedValue({ dir: '/work/app' });
    const onChanged = vi.fn();
    const onOpenThread = vi.fn();
    const onNewThread = vi.fn();
    renderView(idOf('/work/app'), { onChanged, onOpenThread, onNewThread });

    expect(container.querySelector('.nara-auto-header-title')?.textContent).toBe('The App');

    await click(byLabel('Rename'));
    const input = container.querySelector<HTMLInputElement>('.nara-project-rename-input')!;
    expect(input.value).toBe('The App');
    type(input, '  Renamed ');
    await submit(input.form);
    expect(save).toHaveBeenLastCalledWith('dev-mac', { dir: '/work/app', name: 'Renamed' });
    expect(onChanged).toHaveBeenLastCalledWith('dev-mac');

    await click(byLabel('Mute notifications'));
    expect(save).toHaveBeenLastCalledWith('dev-mac', { dir: '/work/app', muted: true });

    // Removing it would not make it go away while a task still runs there.
    expect(byLabel('Remove project')?.disabled).toBe(true);

    await click(container.querySelector('.nara-project-thread-row'));
    expect(onOpenThread).toHaveBeenCalledWith('dev-mac::t1');
    await click(byLabel('New thread in The App'));
    expect(onNewThread).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev-mac', dir: '/work/app' }));
  });

  it('keeps a save that is still on its way with the project it was started for', async () => {
    let fail: (err: Error) => void = () => undefined;
    vi.spyOn(api, 'saveRunnerProject').mockImplementation(
      () => new Promise((_resolve, reject) => (fail = reject)),
    );
    renderView(idOf('/work/app'));
    await click(byLabel('Mute notifications'));

    // The user moves on to another project before the device answers, then it refuses.
    renderView(idOf('/work/idle'));
    expect(byLabel('Mute notifications')?.disabled).toBe(false);
    await act(async () => {
      fail(new Error('[IPC_ERROR] [PRECONDITION_FAILED] Project owner changed'));
      await Promise.resolve();
    });
    expect(container.querySelector('.nara-auto-header-title')?.textContent).toBe('idle');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('marks counts as a floor when a device has more threads than were loaded', () => {
    projects = buildProjects({ runners: RUNNERS, threads: THREADS, catalogs: CATALOGS, now: NOW, threadLimit: 1 });
    renderView(null);
    const counts = [...container.querySelectorAll('.nara-projects-table-count')].map((cell) => cell.textContent);
    expect(counts).toEqual(['1+', '0']);
    renderView(idOf('/work/app'));
    expect(container.querySelector('.nara-project-threads-partial')?.textContent).toBe(
      'Only the most recent threads on this device are shown',
    );
  });

  it('removes a project that has no active threads only after it is confirmed', async () => {
    const remove = vi.spyOn(api, 'removeRunnerProject').mockResolvedValue(undefined);
    const onChanged = vi.fn();
    const onShowOverview = vi.fn();
    renderView(idOf('/work/idle'), { onChanged, onShowOverview });

    await click(byLabel('Remove project'));
    expect(remove).not.toHaveBeenCalled();
    expect(container.querySelector('#nara-remove-project-title')?.textContent).toBe('Remove “idle”?');
    await click(container.querySelector('.nara-action-modal .nara-btn-danger'));
    expect(remove).toHaveBeenCalledWith('dev-mac', '/work/idle');
    expect(onChanged).toHaveBeenCalledWith('dev-mac');
    expect(onShowOverview).toHaveBeenCalledTimes(1);
  });

  it('says a linked project is gone only once its device has answered', () => {
    const title = () => container.querySelector('.nara-route-fallback-title')?.textContent;
    renderView(idOf('/work/gone'), { selectedDevice: 'pending' });
    expect(title()).toBe('Loading projects…');
    renderView(idOf('/work/gone'), { selectedDevice: 'unreachable' });
    expect(title()).toBe('That device can’t be reached right now');
    renderView(idOf('/work/gone'), { selectedDevice: 'answered' });
    expect(title()).toBe('This project is no longer on that device');
    expect(container.querySelector('.nara-projects-table-row')).toBeNull();
  });

  it('keeps a project whose folder is gone removable, and words a device\'s bare error code plainly', async () => {
    projects = buildProjects({
      runners: RUNNERS,
      threads: [],
      catalogs: new Map([
        ['dev-mac', { ...CATALOGS.get('dev-mac')!, directories: [{ path: '/work/gone', lastUsedAt: null, exists: false }] }],
      ]),
      now: NOW,
    });
    const remove = vi
      .spyOn(api, 'removeRunnerProject')
      .mockRejectedValueOnce(new Error('[IPC_ERROR] [INTERNAL] disk I/O error'))
      .mockRejectedValueOnce(new Error('[PROJECT_DEVICE_OUTDATED]'));
    renderView(idOf('/work/gone'));

    const chip = container.querySelector('.nara-project-facts .nara-meta-project');
    expect(chip?.classList.contains('is-missing')).toBe(true);
    expect(chip?.getAttribute('title')).toBe('This folder is no longer on that device');
    // Nothing can be started in a folder that is not there.
    expect(byLabel('New thread in gone')?.disabled).toBe(true);

    await click(byLabel('Remove project'));
    await click(container.querySelector('.nara-action-modal .nara-btn-danger'));
    const alert = () => container.querySelector('.nara-action-modal [role="alert"]');
    expect(alert()?.textContent).toBe('That didn’t work. Try again.');
    expect(alert()?.getAttribute('title')).toBe('[IPC_ERROR] [INTERNAL] disk I/O error');

    // A failure the page has words for is named instead.
    await click(container.querySelector('.nara-action-modal .nara-btn-danger'));
    expect(remove).toHaveBeenCalledTimes(2);
    expect(alert()?.textContent).toBe('Update Cindy on that device to manage its projects.');
    expect(alert()?.getAttribute('title')).toBeNull();
  });

  it('finds the folder by typing its path or picking a suggestion, then asks for the project\'s name', async () => {
    vi.useFakeTimers();
    const folders: Record<string, string[]> = { '/Users/dev': ['.cache', 'Work', 'Notes'], '/Users/dev/Work': ['app'], '/Users/dev/Work/fresh': [] };
    const list = vi.spyOn(api, 'listRunnerDirectory').mockImplementation(async (_deviceId, path) => {
      const resolved = path === '~' ? '/Users/dev' : path;
      if (resolved === '/Users/dev/Locked') {
        throw new Error("[IPC_ERROR] [FS_BROWSE_FAILED] list dir failed: EACCES: permission denied, scandir '/Users/dev/Locked'");
      }
      if (!folders[resolved]) {
        throw new Error("[IPC_ERROR] [FS_BROWSE_FAILED] list dir failed: ENOENT: no such file or directory, scandir");
      }
      return {
        path: resolved,
        parent: resolved === '/Users/dev' ? '/Users' : resolved.slice(0, resolved.lastIndexOf('/')),
        entries: folders[resolved].map((name) => ({ name, path: `${resolved}/${name}` })),
      };
    });
    const mkdir = vi.spyOn(api, 'createRunnerDirectory').mockImplementation(async (_deviceId, path) => {
      folders[path] = [];
      return path;
    });
    const save = vi.spyOn(api, 'saveRunnerProject').mockResolvedValue({ dir: '/Users/dev/Work/fresh' });
    const onCreated = vi.fn();
    act(() => {
      root.render(
        <I18nProvider>
          <NewProjectModal runners={RUNNERS} catalogs={CATALOGS} onClose={vi.fn()} onCreated={onCreated} />
        </I18nProvider>,
      );
    });
    // The device is asked once typing rests.
    const settle = async () => {
      act(() => void vi.advanceTimersByTime(200));
      await flush();
    };
    await settle();

    const path = () => container.querySelector<HTMLInputElement>('.nara-new-project-path input')!;
    const options = () =>
      [...container.querySelectorAll<HTMLElement>('.nara-new-project-folders [role="option"]')].map((row) =>
        `${row.getAttribute('aria-selected') === 'true' ? '>' : ''}${row.textContent}`,
      );
    const press = async (key: string) => {
      act(() => void path().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
      await settle();
    };
    const primary = () => container.querySelector<HTMLButtonElement>('.nara-action-modal-footer .nara-btn-primary')!;

    // The first step is only about the folder: one field, holding a path, starting at home.
    expect(list).toHaveBeenLastCalledWith('dev-mac', '~');
    expect(path().value).toBe('~/');
    expect(container.querySelectorAll('.nara-action-modal-body input')).toHaveLength(1);
    // Hidden folders wait behind the rest.
    expect(options()).toEqual(['Work', 'Notes', '.cache']);
    expect(primary().textContent).toBe('Next');

    // Typing narrows the suggestions and lights the first; Enter goes into it.
    type(path(), '~/wo');
    expect(options()).toEqual(['>Work', 'New folder “wo”']);
    expect(primary().disabled).toBe(true);
    await press('Enter');
    expect(path().value).toBe('~/Work/');
    expect(list).toHaveBeenLastCalledWith('dev-mac', '/Users/dev/Work');
    expect(options()).toEqual(['app']);

    // A name that is not there can be made, but only by choosing to.
    type(path(), '~/Work/fresh');
    expect(options()).toEqual(['New folder “fresh”']);
    await press('Enter');
    expect(mkdir).not.toHaveBeenCalled();
    await press('ArrowDown');
    expect(options()).toEqual(['>New folder “fresh”']);
    // Editing the path lets go of the choice: it has to be made again for the new name.
    type(path(), '~/Work/fresh2');
    type(path(), '~/Work/fresh');
    expect(options()).toEqual(['New folder “fresh”']);
    await press('ArrowDown');
    await press('Enter');
    expect(mkdir).toHaveBeenCalledWith('dev-mac', '/Users/dev/Work/fresh');
    // The new folder is then opened like any other.
    await settle();
    expect(path().value).toBe('~/Work/fresh/');
    // The keyboard stays in the field, so Enter can carry on from here.
    expect(document.activeElement).toBe(path());
    expect(options()).toEqual([]);
    expect(container.querySelector('.nara-popover-empty')?.textContent).toBe('No folders here');

    // A path the device does not have cannot be confirmed.
    type(path(), '~/Nope/');
    await settle();
    expect(container.querySelector('.nara-popover-empty')?.textContent).toBe('No such folder');
    expect(primary().disabled).toBe(true);
    // A folder that is there but cannot be read is not called missing.
    type(path(), '~/Locked/');
    await settle();
    expect(container.querySelector('.nara-popover-empty')).toBeNull();
    expect(container.querySelector('.nara-new-project-folders [role="alert"]')?.textContent).toBe(
      'That didn’t work. Try again.',
    );
    expect(primary().disabled).toBe(true);
    // Nor is an emptied field taken to mean the home folder it would list.
    type(path(), '');
    await settle();
    expect(options()).toEqual(['Work', 'Notes', '.cache']);
    expect(primary().disabled).toBe(true);
    type(path(), '~/Work/fresh/');
    await settle();

    // Enter on a whole path confirms it; only then is the project's name asked for.
    await press('Enter');
    expect(container.querySelector('.nara-new-project-path')).toBeNull();
    expect(container.querySelector('.nara-new-project-chosen')?.textContent).toBe('~/Work/freshMacBook');
    const name = container.querySelector<HTMLInputElement>('.nara-new-project-name')!;
    expect(document.activeElement).toBe(name);
    expect(name.placeholder).toBe('fresh');
    expect(primary().textContent).toBe('Add “fresh”');

    // Going back keeps the folder that was found.
    await click(container.querySelector('.nara-action-modal-footer .nara-btn-ghost'));
    expect(path().value).toBe('~/Work/fresh/');
    await click(primary());

    type(container.querySelector<HTMLInputElement>('.nara-new-project-name')!, ' Fresh start ');
    expect(primary().textContent).toBe('Add “Fresh start”');
    await click(primary());
    expect(save).toHaveBeenCalledWith('dev-mac', { dir: '/Users/dev/Work/fresh', create: true, name: 'Fresh start' });
    expect(onCreated).toHaveBeenCalledWith(idOf('/Users/dev/Work/fresh'), 'dev-mac');
    vi.useRealTimers();
  });

  it('reads a typed path the way the device does', async () => {
    expect(splitTypedPath('~/', false)).toEqual({ dir: '~', filter: '' });
    expect(splitTypedPath('~/Work/ci', false)).toEqual({ dir: '~/Work', filter: 'ci' });
    expect(splitTypedPath('/', false)).toEqual({ dir: '/', filter: '' });
    expect(splitTypedPath('/srv', false)).toEqual({ dir: '/', filter: 'srv' });
    // A bare name is looked for at home.
    expect(splitTypedPath('Work', false)).toEqual({ dir: '~', filter: 'Work' });
    expect(splitTypedPath('', false)).toEqual({ dir: '~', filter: '' });
    // Only Windows separates folders with `\`; elsewhere it is part of a name.
    expect(splitTypedPath('C:\\Work\\', true)).toEqual({ dir: 'C:\\Work', filter: '' });
    expect(splitTypedPath('C:\\', true)).toEqual({ dir: 'C:\\', filter: '' });
    expect(splitTypedPath('~/reports\\2026', true)).toEqual({ dir: '~/reports', filter: '2026' });
    expect(splitTypedPath('~/reports\\2026', false)).toEqual({ dir: '~', filter: 'reports\\2026' });

    // On Linux `work` and `Work` are two folders: the one typed in full is the one Enter opens.
    vi.useFakeTimers();
    vi.spyOn(api, 'listRunnerDirectory').mockResolvedValue({
      path: '/home/dev',
      parent: '/home',
      entries: ['Work', 'work', 'workshop'].map((name) => ({ name, path: `/home/dev/${name}` })),
    });
    const linux = [{ ...RUNNERS[0]!, platform: 'linux' }];
    const catalogs = new Map([
      ['dev-mac', { ...CATALOGS.get('dev-mac')!, settings: { ...CATALOGS.get('dev-mac')!.settings!, platform: 'linux' } }],
    ]);
    act(() => {
      root.render(
        <I18nProvider>
          <NewProjectModal runners={linux} catalogs={catalogs} onClose={vi.fn()} onCreated={vi.fn()} />
        </I18nProvider>,
      );
    });
    act(() => void vi.advanceTimersByTime(200));
    await flush();
    const options = () =>
      [...container.querySelectorAll<HTMLElement>('.nara-new-project-folders [role="option"]')].map((row) =>
        `${row.getAttribute('aria-selected') === 'true' ? '>' : ''}${row.textContent}`,
      );
    type(container.querySelector<HTMLInputElement>('.nara-new-project-path input')!, '~/work');
    expect(options()).toEqual(['>work', 'Work', 'workshop']);
    // A name with a backslash is one folder there, and can be made as one.
    type(container.querySelector<HTMLInputElement>('.nara-new-project-path input')!, '~/a\\b');
    expect(options()).toEqual(['New folder “a\\b”']);
  });

  it.each(['darwin', 'linux'])('opens a folder stored decomposed by the name as typed on %s', async (platform) => {
    vi.useFakeTimers();
    const typed = 'プロジェクト';
    const stored = typed.normalize('NFD');
    const list = vi.spyOn(api, 'listRunnerDirectory').mockImplementation(async (_deviceId, path) =>
      path === '~'
        ? {
            path: '/home/dev',
            parent: '/home',
            entries: [`${stored} 2`, stored, 'Work'].map((name) => ({ name, path: `/home/dev/${name}` })),
          }
        : { path, parent: '/home/dev', entries: [] },
    );
    const settings = { ...CATALOGS.get('dev-mac')!.settings!, platform };
    act(() => {
      root.render(
        <I18nProvider>
          <NewProjectModal
            runners={[{ ...RUNNERS[0]!, platform }]}
            catalogs={new Map([['dev-mac', { ...CATALOGS.get('dev-mac')!, settings }]])}
            onClose={vi.fn()}
            onCreated={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    const settle = async () => {
      act(() => void vi.advanceTimersByTime(200));
      await flush();
    };
    await settle();

    const path = container.querySelector<HTMLInputElement>('.nara-new-project-path input')!;
    const options = () =>
      [...container.querySelectorAll('.nara-new-project-folders [role="option"]')].map((row) => row.textContent);
    type(path, `~/${typed.slice(0, 3)}`);
    expect(options()).toEqual([`${stored} 2`, stored, `New folder “${typed.slice(0, 3)}”`]);
    type(path, `~/${typed}`);
    expect(options()).toEqual([stored, `${stored} 2`]);

    act(() => void path.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    await settle();
    expect(list).toHaveBeenLastCalledWith('dev-mac', `/home/dev/${stored}`);
  });

  it('puts the folder whose stored name is exactly as typed ahead of its lookalike', async () => {
    vi.useFakeTimers();
    const typed = 'résumé';
    const lookalike = typed.normalize('NFD');
    vi.spyOn(api, 'listRunnerDirectory').mockResolvedValue({
      path: '/home/dev',
      parent: '/home',
      entries: [lookalike, 'Résumé', typed].map((name) => ({ name, path: `/home/dev/${name}` })),
    });
    const settings = { ...CATALOGS.get('dev-mac')!.settings!, platform: 'linux' };
    act(() => {
      root.render(
        <I18nProvider>
          <NewProjectModal
            runners={[{ ...RUNNERS[0]!, platform: 'linux' }]}
            catalogs={new Map([['dev-mac', { ...CATALOGS.get('dev-mac')!, settings }]])}
            onClose={vi.fn()}
            onCreated={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    act(() => void vi.advanceTimersByTime(200));
    await flush();
    type(container.querySelector<HTMLInputElement>('.nara-new-project-path input')!, `~/${typed}`);
    expect(
      [...container.querySelectorAll('.nara-new-project-folders [role="option"]')].map((row) => row.textContent),
    ).toEqual([typed, lookalike, 'Résumé']);
  });
});
