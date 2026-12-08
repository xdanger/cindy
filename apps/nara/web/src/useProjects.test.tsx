// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：`useProjects` 决定「项目」页向哪些设备读取项目列表、何时重读，
 *   以及一份读回的列表属于哪个账号。
 * - Bug／规则依据：设备不会通知项目列表的变化，页面只能自己读；切换账号后，上一个账号读到
 *   （或仍在路上）的列表不得出现在新账号下；不开放远程控制的设备问了也不会答；
 *   读取途中又发生的改动必须再读一次，否则页面停在改动之前。
 * - 现有覆盖缺口：新模块。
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

import { api } from './api';
import type { RunnerDevice, RunnerProjectCatalog } from './types';
import { useProjects } from './useProjects';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function runner(deviceId: string, patch: Partial<RunnerDevice> = {}): RunnerDevice {
  return {
    deviceId,
    name: deviceId,
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '1.0.0',
    lastSeenAt: 0,
    transport: 'agent-net',
    path: null,
    rttMs: null,
    linked: true,
    isSelf: false,
    ...patch,
  };
}

function catalog(deviceId: string, dir: string): RunnerProjectCatalog {
  return {
    deviceId,
    directories: [{ path: dir, lastUsedAt: 1, exists: true }],
    settings: { platform: 'darwin', aliases: [], settingsSupported: true, settingsVersion: 10, icons: {} },
  };
}

describe('useProjects', () => {
  let container: HTMLDivElement;
  let root: Root;
  let page: ReturnType<typeof useProjects>;
  /** Reads the page has out, oldest first, each settled by hand. */
  let reads: Array<{ deviceId: string; resolve: (value: RunnerProjectCatalog) => void; reject: (err: Error) => void }>;

  function Probe(props: { scope: string; runners: RunnerDevice[] }) {
    page = useProjects({ enabled: true, scope: props.scope, runners: props.runners, threads: [], threadLimit: 200 });
    return null;
  }
  const render = (scope: string, runners: RunnerDevice[]) => act(() => root.render(<Probe scope={scope} runners={runners} />));
  const settle = async (run: () => void) => {
    await act(async () => {
      run();
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  const dirs = () => page.projects.map((project) => project.dir);

  beforeEach(() => {
    vi.useFakeTimers();
    reads = [];
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getRunnerProjectCatalog').mockImplementation(
      (deviceId) => new Promise((resolve, reject) => reads.push({ deviceId, resolve, reject })),
    );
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

  it('asks only devices open to remote control, and tells an unanswered one from an unreachable one', async () => {
    render('cn:a:', [runner('dev-mac'), runner('dev-locked', { remoteControlEnabled: false }), runner('dev-off', { online: false })]);
    expect(reads.map((read) => read.deviceId)).toEqual(['dev-mac']);
    expect(page.loading).toBe(true);
    expect(page.deviceState('dev-mac')).toBe('pending');
    expect(page.deviceState('dev-locked')).toBe('unreachable');
    expect(page.deviceState('dev-off')).toBe('unreachable');

    await settle(() => reads[0]!.resolve(catalog('dev-mac', '/work/app')));
    expect(page.loading).toBe(false);
    expect(page.canCreate).toBe(true);
    expect(page.deviceState('dev-mac')).toBe('answered');
    expect(dirs()).toEqual(['/work/app']);
  });

  it('drops what another account read, including a read still on its way', async () => {
    render('cn:a:', [runner('dev-a'), runner('dev-shared')]);
    await settle(() => reads[0]!.resolve(catalog('dev-a', '/work/a')));
    expect(dirs()).toEqual(['/work/a']);

    // Account B signs in on the same tab while A's second read is still out.
    render('cn:b:', [runner('dev-shared')]);
    expect(dirs()).toEqual([]);
    expect(page.catalogs.size).toBe(0);
    expect(reads.map((read) => read.deviceId)).toEqual(['dev-a', 'dev-shared', 'dev-shared']);
    await settle(() => reads[1]!.resolve(catalog('dev-shared', '/work/from-a')));
    expect(dirs()).toEqual([]);
    expect(page.loading).toBe(true);
    await settle(() => reads[2]!.resolve(catalog('dev-shared', '/work/from-b')));
    expect(dirs()).toEqual(['/work/from-b']);
  });

  it('reads once more when a change lands during a read, and waits on it before calling a project gone', async () => {
    render('cn:a:', [runner('dev-mac')]);
    await settle(() => reads[0]!.resolve(catalog('dev-mac', '/work/app')));

    // A minute tick's read is out when the page adds a project on that device.
    act(() => vi.advanceTimersByTime(60_000));
    expect(reads).toHaveLength(2);
    act(() => page.reload('dev-mac'));
    expect(reads).toHaveLength(2);
    expect(page.deviceState('dev-mac')).toBe('pending');

    // That read predates the change; the one after it has the new project.
    await settle(() => reads[1]!.resolve(catalog('dev-mac', '/work/app')));
    expect(reads).toHaveLength(3);
    expect(page.deviceState('dev-mac')).toBe('pending');
    await settle(() => reads[2]!.resolve(catalog('dev-mac', '/work/new')));
    expect(dirs()).toEqual(['/work/new']);
    expect(page.deviceState('dev-mac')).toBe('answered');
  });

  it('retries a device that failed once, early and alone, then leaves it to the next minute', async () => {
    render('cn:a:', [runner('dev-bad'), runner('dev-good')]);
    await settle(() => {
      reads[0]!.reject(new Error('timeout'));
      reads[1]!.resolve(catalog('dev-good', '/work/app'));
    });
    // A device that failed to answer is not waited on, and not taken to have no projects.
    expect(page.loading).toBe(false);
    expect(page.deviceState('dev-bad')).toBe('unreachable');

    act(() => vi.advanceTimersByTime(5_000));
    expect(reads.slice(2).map((read) => read.deviceId)).toEqual(['dev-bad']);
    await settle(() => reads[2]!.reject(new Error('timeout')));
    act(() => vi.advanceTimersByTime(20_000));
    expect(reads).toHaveLength(3);
    expect(dirs()).toEqual(['/work/app']);
  });
});
