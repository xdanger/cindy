// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：经公开入口 `lazyView` / `lazyPart` / `preloadLazyViews` 渲染真实 React 树，断言用户看到的
 *   内容：分包已到时首帧即出视图；未到时先出占位再出视图；分包文件因发版被替换而丢失时，零断连换到线上 UI 包
 *   而不是整页报错（同时失败的多个视图只查一次线上版本；用户已离开该视图则不再换包，避免打断其当前操作）；
 *   网络抖动重试一次后恢复；Thin Shell 也已变更时落入错误边界（由其整页刷新取得新 Shell）；
 *   一次失败不会让该视图永久失败，之后的挂载会重新尝试导入。
 * - Bug／规则依据：本 PR 首次把二级视图拆成懒加载 chunk。每次部署都会替换带哈希的资源文件，仍在运行旧 UI 包的
 *   标签页此后请求的 chunk 名已不存在；`moduleLoadRecovery.ts` 的既有自愈在 UI 已挂载时只弹更新提示，
 *   不足以让用户刚点开的视图可用。
 * - 现有覆盖缺口：此前没有任何 `React.lazy` 视图，`versionUpdate.test.ts` 只覆盖启动期与更新提示路径。
 * - 最小失败输入：`load()` 以 `Failed to fetch dynamically imported module` 拒绝（或按 Vite 行为兑现为
 *   `undefined`），同时 `/version.json` 返回 runtimeVersion 相同／不同的新版本。
 * - tier：unit（jsdom + 内存 fake Shell host 与 fetch，无真实网络）
 */
import { Component, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LAZY_VIEW_FAILURE_COOLDOWN_MS,
  LAZY_VIEW_RETRY_DELAY_MS,
  lazyPart,
  lazyView,
  preloadLazyViews,
} from './lazyView';
import { installModuleLoadRecovery } from './moduleLoadRecovery';
import { getNaraShellHost, setNaraShellHost, type NaraShellHost } from './shellHost';
import {
  createVersionUpdateController,
  notifyObservedServerVersion,
  resetObservedServerVersion,
} from './versionUpdate';

const MISSING_CHUNK = () =>
  new TypeError('Failed to fetch dynamically imported module: https://runcindy.com/assets/View-old.js');

function Hello({ name }: { name: string }) {
  return <p>hello {name}</p>;
}
const helloModule = { Hello };

class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <p>view failed</p> : this.props.children;
  }
}

function installHost(swapUi: NaraShellHost['swapUi']): void {
  setNaraShellHost({
    runtimeVersion: 'shell-1',
    currentUiVersion: 'ui-old',
    uiMounted: true,
    singletons: {},
    swapUi,
  } as unknown as NaraShellHost);
}

function serveVersionManifest(manifest: { version: string; runtimeVersion: string } | null): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      manifest
        ? new Response(
            JSON.stringify({
              ...manifest,
              uiVersion: 'hash-new',
              ui: { entry: '/assets/ui-new.js', css: ['/assets/ui-entry-new.css'] },
            }),
            { status: 200 },
          )
        : new Response('', { status: 503 }),
    ),
  );
}

describe('lazy views', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setNaraShellHost(null);
    resetObservedServerVersion();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });

  it('shows the fallback until the chunk arrives, and draws a preloaded view in the first pass', async () => {
    const View = lazyView(async () => helloModule, (mod) => mod.Hello, {
      fallback: (props) => <p>loading {props.name}</p>,
    });

    expect(View.isLoaded()).toBe(false);
    act(() => root.render(<View name="first" />));
    expect(container.textContent).toBe('loading first');
    await settle();
    expect(container.textContent).toBe('hello first');
    expect(View.isLoaded()).toBe(true);

    const Preloaded = lazyView(async () => helloModule, (mod) => mod.Hello, { fallback: <p>loading</p> });
    await Preloaded.preload();
    act(() => root.render(<Preloaded name="second" />));
    expect(container.textContent).toBe('hello second');
  });

  it('swaps to the live UI bundle when a UI-only deploy removed the chunks, with one version lookup for views failing together', async () => {
    let mayCommit: boolean | undefined;
    const swapUi = vi.fn<NaraShellHost['swapUi']>(async (target) => {
      // The Thin Shell asks right before the staged bundle replaces the mounted one.
      mayCommit = target.shouldCommit?.();
      return 'swapped';
    });
    installHost(swapUi);
    serveVersionManifest({ version: 'ui-new', runtimeVersion: 'shell-1' });
    const missing = () =>
      lazyView<typeof helloModule, { name: string }>(
        () => Promise.reject(MISSING_CHUNK()),
        (mod) => mod.Hello,
        { fallback: <p>loading</p> },
      );
    const Sidebar = missing();
    const Detail = missing();

    act(() => root.render(<Boundary><Sidebar name="x" /><Detail name="y" /></Boundary>));
    await settle();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(swapUi).toHaveBeenCalledTimes(1);
    expect(swapUi.mock.calls[0]![0]).toMatchObject({
      version: 'ui-new',
      uiVersion: 'hash-new',
      ui: { entry: '/assets/ui-new.js', css: ['/assets/ui-entry-new.css'] },
    });
    // Both views are still on screen, so the staged bundle may replace this one.
    expect(mayCommit).toBe(true);
    // The old tree is about to be replaced: it keeps waiting instead of reporting a failure.
    await act(async () => { await vi.advanceTimersByTimeAsync(LAZY_VIEW_RETRY_DELAY_MS * 4); });
    expect(container.textContent).toBe('loadingloading');
  });

  it('does not swap the UI once the user has left the view that needed it', async () => {
    const swapUi = vi.fn<NaraShellHost['swapUi']>(async () => 'swapped');
    installHost(swapUi);
    let answerVersion: (response: Response) => void = () => undefined;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { answerVersion = resolve; })));
    const View = lazyView<typeof helloModule, { name: string }>(
      () => Promise.reject(MISSING_CHUNK()),
      (mod) => mod.Hello,
    );

    act(() => root.render(<Boundary><View name="x" /></Boundary>));
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);

    // The user goes back to what they were doing before the live version is known.
    act(() => root.render(<p>threads</p>));
    answerVersion(
      new Response(
        JSON.stringify({
          version: 'ui-new',
          runtimeVersion: 'shell-1',
          uiVersion: 'hash-new',
          ui: { entry: '/assets/ui-new.js', css: [] },
        }),
        { status: 200 },
      ),
    );
    await settle();

    expect(swapUi).not.toHaveBeenCalled();
    expect(container.textContent).toBe('threads');
  });

  it('retries once when no newer deploy explains the failure, treating Vite’s undefined module as a failure too', async () => {
    const swapUi = vi.fn(async () => 'swapped' as const);
    installHost(swapUi);
    serveVersionManifest({ version: 'ui-old', runtimeVersion: 'shell-1' });
    const load = vi
      .fn<() => Promise<typeof helloModule>>()
      .mockResolvedValueOnce(undefined as unknown as typeof helloModule)
      .mockResolvedValueOnce(helloModule);
    const View = lazyView(load, (mod) => mod.Hello, { fallback: <p>loading</p> });

    act(() => root.render(<Boundary><View name="again" /></Boundary>));
    await settle();
    expect(container.textContent).toBe('loading');

    await act(async () => { await vi.advanceTimersByTimeAsync(LAZY_VIEW_RETRY_DELAY_MS); });
    expect(container.textContent).toBe('hello again');
    expect(swapUi).not.toHaveBeenCalled();
  });

  it('shares one version lookup with the Thin Shell listener that sees the same failed import', async () => {
    const swapUi = vi.fn<NaraShellHost['swapUi']>(async () => 'swapped');
    installHost(swapUi);
    serveVersionManifest({ version: 'ui-old', runtimeVersion: 'shell-1' });
    const shellRecovery = installModuleLoadRecovery({ shellHost: getNaraShellHost() });
    // What Vite's import wrapper does in a production bundle: announce the failure, and resolve
    // to nothing once a listener (the Thin Shell's) has taken the event.
    const load = vi
      .fn<() => Promise<typeof helloModule>>()
      .mockImplementationOnce(async () => {
        const event = new Event('vite:preloadError', { cancelable: true });
        window.dispatchEvent(Object.assign(event, { payload: MISSING_CHUNK() }));
        return undefined as unknown as typeof helloModule;
      })
      .mockResolvedValueOnce(helloModule);
    const View = lazyView(load, (mod) => mod.Hello, { fallback: <p>loading</p> });

    try {
      act(() => root.render(<Boundary><View name="shared" /></Boundary>));
      await settle();
      expect(fetch).toHaveBeenCalledTimes(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(LAZY_VIEW_RETRY_DELAY_MS); });
      expect(container.textContent).toBe('hello shared');
    } finally {
      shellRecovery.dispose();
    }
  });

  it('fails into the error boundary when the Thin Shell changed too, without swapping', async () => {
    const swapUi = vi.fn(async () => 'swapped' as const);
    installHost(swapUi);
    serveVersionManifest({ version: 'ui-new', runtimeVersion: 'shell-2' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const View = lazyView<typeof helloModule, { name: string }>(
      () => Promise.reject(MISSING_CHUNK()),
      (mod) => mod.Hello,
    );

    act(() => root.render(<Boundary><View name="x" /></Boundary>));
    await settle();
    await act(async () => { await vi.advanceTimersByTimeAsync(LAZY_VIEW_RETRY_DELAY_MS); });

    expect(container.textContent).toBe('view failed');
    expect(swapUi).not.toHaveBeenCalled();
  });

  it('leaves a missing chunk of an inline part to the caller’s boundary and never swaps the UI', async () => {
    const swapUi = vi.fn(async () => 'swapped' as const);
    installHost(swapUi);
    serveVersionManifest({ version: 'ui-new', runtimeVersion: 'shell-1' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const Part = lazyPart<typeof helloModule, { name: string }>(
      () => Promise.reject(MISSING_CHUNK()),
      (mod) => mod.Hello,
    );

    act(() => root.render(<Boundary><Part name="x" /></Boundary>));
    await settle();

    expect(container.textContent).toBe('view failed');
    expect(swapUi).not.toHaveBeenCalled();
  });

  it('tries the import again on a later mount after a failed one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const load = vi
      .fn<() => Promise<typeof helloModule>>()
      .mockRejectedValueOnce(MISSING_CHUNK())
      .mockResolvedValueOnce(helloModule);
    const Part = lazyPart(load, (mod) => mod.Hello);

    act(() => root.render(<Boundary key="first reply"><Part name="x" /></Boundary>));
    await settle();
    expect(container.textContent).toBe('view failed');

    // The connection is back by the time a later reply needs the same chunk.
    await act(async () => { await vi.advanceTimersByTimeAsync(LAZY_VIEW_FAILURE_COOLDOWN_MS); });
    act(() => root.render(<Boundary key="next reply"><Part name="back" /></Boundary>));
    await settle();
    expect(container.textContent).toBe('hello back');
  });

  it('preloads chunks one at a time while idle and stops when cancelled', async () => {
    const order: string[] = [];
    const view = (name: string) => ({
      preload: async () => {
        order.push(name);
      },
    });

    const cancel = preloadLazyViews([view('a'), view('b'), view('c')]);
    expect(order).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(order).toEqual(['a']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(order).toEqual(['a', 'b']);
    cancel();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(order).toEqual(['a', 'b']);
  });

  it('stops idle preloading after the first failed chunk and skips views already loaded', async () => {
    const loadFirst = vi.fn(async () => helloModule);
    const loadFailing = vi.fn(async () => undefined as unknown as typeof helloModule);
    const loadThird = vi.fn(async () => helloModule);
    const loadRejected = vi.fn<() => Promise<typeof helloModule>>(() =>
      Promise.reject(MISSING_CHUNK()),
    );
    const loadFourth = vi.fn(async () => helloModule);

    const First = lazyView(loadFirst, (mod) => mod.Hello);
    const Failing = lazyView(loadFailing, (mod) => mod.Hello);
    const Third = lazyView(loadThird, (mod) => mod.Hello);
    await First.preload();
    expect(loadFirst).toHaveBeenCalledTimes(1);

    const cancelUndefined = preloadLazyViews([First, Failing, Third]);
    await vi.advanceTimersByTimeAsync(10_000);
    cancelUndefined();
    expect(loadFirst).toHaveBeenCalledTimes(1);
    expect(loadFailing).toHaveBeenCalledTimes(1);
    expect(loadThird).not.toHaveBeenCalled();

    const Rejected = lazyPart(loadRejected, (mod) => mod.Hello);
    const Fourth = lazyView(loadFourth, (mod) => mod.Hello);
    const cancelRejected = preloadLazyViews([Rejected, Fourth]);
    await vi.advanceTimersByTimeAsync(10_000);
    cancelRejected();
    expect(loadRejected).toHaveBeenCalledTimes(1);
    expect(loadFourth).not.toHaveBeenCalled();
  });

  it('skips and aborts idle preloading when a verified newer UI manifest is observed and cleans up its listener', async () => {
    const observedVersionBus = {
      listeners: new Set<(version: string, manifest?: unknown) => void>(),
      lastObserved: null as string | null,
      lastManifest: undefined as unknown,
    };
    setNaraShellHost({
      runtimeVersion: 'shell-1',
      currentUiVersion: 'ui-old',
      currentUiHash: 'hash-old',
      uiMounted: true,
      singletons: {},
      observedVersionBus,
      swapUi: vi.fn(async () => 'swapped' as const),
    } as unknown as NaraShellHost);

    notifyObservedServerVersion('ui-new', {
      version: 'ui-new',
      runtimeVersion: 'shell-1',
      uiVersion: 'hash-new',
    });
    const skippedLoad = vi.fn(async () => helloModule);
    const Skipped = lazyView(skippedLoad, (mod) => mod.Hello);
    const cancelAlreadyStale = preloadLazyViews([Skipped]);
    expect(observedVersionBus.listeners.size).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    cancelAlreadyStale();
    expect(skippedLoad).not.toHaveBeenCalled();

    resetObservedServerVersion();
    const order: string[] = [];
    const loadA = vi.fn(async () => {
      order.push('a');
      return helloModule;
    });
    const loadB = vi.fn(async () => {
      order.push('b');
      return helloModule;
    });
    const ViewA = lazyView(loadA, (mod) => mod.Hello);
    const ViewB = lazyView(loadB, (mod) => mod.Hello);

    const cancelMidQueue = preloadLazyViews([ViewA, ViewB]);
    expect(observedVersionBus.listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(order).toEqual(['a']);
    notifyObservedServerVersion('ui-newer', {
      version: 'ui-newer',
      runtimeVersion: 'shell-1',
      uiVersion: 'hash-newer',
    });
    expect(observedVersionBus.listeners.size).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    cancelMidQueue();
    expect(order).toEqual(['a']);
    expect(loadB).not.toHaveBeenCalled();
  });

  it('continues idle preloading across unverified headers and content-only manifests, then cleans up on completion', async () => {
    const observedVersionBus = {
      listeners: new Set<(version: string, manifest?: unknown) => void>(),
      lastObserved: null as string | null,
      lastManifest: undefined as unknown,
    };
    setNaraShellHost({
      runtimeVersion: 'shell-1',
      currentUiVersion: 'ui-old',
      currentUiHash: 'hash-same',
      uiMounted: true,
      singletons: {},
      observedVersionBus,
      swapUi: vi.fn(async () => 'swapped' as const),
    } as unknown as NaraShellHost);

    const order: string[] = [];
    const ViewA = lazyView(
      async () => {
        order.push('a');
        return helloModule;
      },
      (mod) => mod.Hello,
    );
    const ViewB = lazyView(
      async () => {
        order.push('b');
        return helloModule;
      },
      (mod) => mod.Hello,
    );
    const ViewC = lazyView(
      async () => {
        order.push('c');
        return helloModule;
      },
      (mod) => mod.Hello,
    );

    const cancel = preloadLazyViews([ViewA, ViewB, ViewC]);
    expect(observedVersionBus.listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(order).toEqual(['a']);
    notifyObservedServerVersion('content-only-v2');
    expect(observedVersionBus.listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(order).toEqual(['a', 'b']);
    notifyObservedServerVersion('content-only-v2', {
      version: 'content-only-v2',
      runtimeVersion: 'shell-1',
      uiVersion: 'hash-same',
    });
    notifyObservedServerVersion('content-only-v2');
    expect(observedVersionBus.listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(order).toEqual(['a', 'b', 'c']);
    expect(observedVersionBus.listeners.size).toBe(0);
    cancel();
  });

  it('restarts idle preloading cleanly after a pending update is withdrawn by a rollback', async () => {
    const observedVersionBus = {
      listeners: new Set<(version: string, manifest?: unknown) => void>(),
      lastObserved: null as string | null,
      lastManifest: undefined as unknown,
    };
    setNaraShellHost({
      runtimeVersion: 'shell-1',
      currentUiVersion: 'ui-old',
      currentUiHash: 'hash-same',
      uiMounted: true,
      singletons: {},
      observedVersionBus,
      swapUi: vi.fn(async () => 'swapped' as const),
    } as unknown as NaraShellHost);

    let liveManifest = {
      version: 'ui-new',
      runtimeVersion: 'shell-1',
      uiVersion: 'hash-new',
      ui: { entry: '/assets/ui-new.js', css: [] },
    };
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify(liveManifest), { status: 200 }),
    );
    const controller = createVersionUpdateController({
      currentVersion: 'ui-old',
      runtimeVersion: 'shell-1',
      isBusy: () => true,
      fetchImpl: fetchMock as unknown as typeof fetch,
      storage: null,
      onStateChange: () => undefined,
    });

    notifyObservedServerVersion('ui-new', liveManifest);
    expect(controller.getState().updateAvailable).toBe(true);

    liveManifest = {
      version: 'ui-old-redeploy',
      runtimeVersion: 'shell-1',
      uiVersion: 'hash-same',
      ui: { entry: '/assets/ui-old.js', css: [] },
    };
    notifyObservedServerVersion('ui-old-redeploy');
    await settle();
    expect(controller.getState().updateAvailable).toBe(false);
    expect(observedVersionBus.lastObserved).toBeNull();

    const loadA = vi.fn(async () => helloModule);
    const ViewA = lazyView(loadA, (mod) => mod.Hello);
    const cancel = preloadLazyViews([ViewA]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(loadA).toHaveBeenCalledTimes(1);
    cancel();
    controller.dispose();
  });
});
