// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunnerDevice } from '../types';
import { createDemoPluginsHost } from '../dev/demoPlugins';
import { I18nProvider, loadLocaleCatalog, useI18n } from '../i18n';
import { isEditableElementFocused } from '../versionUpdateStorage';
import { NaraLinkNavigationProvider } from './NaraLink';
import { PluginPageView } from './PluginPageView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const demoHostRef = vi.hoisted(() => ({
  current: null as ReturnType<typeof createDemoPluginsHost> | null,
}));

const invokeSpy = vi.hoisted(() => vi.fn());
const invokeOverrideRef = vi.hoisted(() => ({
  current: null as null | ((deviceId: string, req: { actionId?: string; input?: Record<string, unknown> }) => Promise<unknown> | undefined),
}));

vi.mock('../api', () => ({
  api: {
    remoteResourceList: vi.fn(async (deviceId: string) => demoHostRef.current!.handleList(deviceId)),
    remoteResourceGet: vi.fn(async (deviceId: string, req: never) =>
      demoHostRef.current!.handleGet(deviceId, req),
    ),
    remoteResourceInvoke: vi.fn(async (deviceId: string, req: never) => {
      invokeSpy(deviceId, req);
      const override = invokeOverrideRef.current?.(deviceId, req);
      if (override !== undefined) return override;
      return demoHostRef.current!.handleInvoke(deviceId, req);
    }),
    subscribeEvents: vi.fn(() => () => undefined),
  },
}));

const RUNNERS: RunnerDevice[] = [
  {
    deviceId: 'runner-studio',
    name: 'MacBook Pro · Studio',
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '0.19.4',
    lastSeenAt: Date.now(),
    transport: 'agent-net',
    path: 'p2p-direct',
    rttMs: 11,
    linked: true,
    isSelf: false,
  },
  {
    deviceId: 'runner-linux',
    name: 'Linux Build Box',
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'linux',
    appVersion: '0.19.4',
    lastSeenAt: Date.now(),
    transport: 'agent-net',
    path: 'relay',
    rttMs: 42,
    linked: true,
    isSelf: false,
  },
];

async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe('PluginPageView', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    invokeSpy.mockClear();
    invokeOverrideRef.current = null;
    demoHostRef.current = createDemoPluginsHost();
    (globalThis as { __NARA_SANDBOX_ORIGIN__?: string }).__NARA_SANDBOX_ORIGIN__ =
      'https://sandbox.test';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    delete (globalThis as { __NARA_SANDBOX_ORIGIN__?: unknown }).__NARA_SANDBOX_ORIGIN__;
  });

  it('opens mainView in sandbox iframe, recovers from offline to online, and sends close on unmount', async () => {
    const renderPage = (runners: RunnerDevice[]) => {
      act(() => {
        root.render(
          <I18nProvider>
            <PluginPageView
              runnerId="runner-studio"
              pluginId="cindy-github"
              surface="mainView"
              runners={runners}
              authScopeKey="global:demo-user-01"
              onOpenPluginSettings={vi.fn()}
              onSwitchSurface={vi.fn()}
              onOpenTask={vi.fn()}
              onBackToPlugins={vi.fn()}
            />
          </I18nProvider>,
        );
      });
    };

    renderPage(RUNNERS.map((r) => ({ ...r, online: false })));
    await settle();
    expect(container.textContent).toContain('Device is offline');

    renderPage(RUNNERS);
    await settle();

    const iframe = container.querySelector('[data-testid="nara-plugin-page-view"] iframe');
    expect(iframe?.getAttribute('src')).toContain('https://sandbox.test/sandbox/host.html#');

    act(() => root.unmount());
    await settle();

    expect(
      invokeSpy.mock.calls.some(
        (call) => (call[1] as { actionId?: string })?.actionId === 'close',
      ),
    ).toBe(true);
  });

  it('shows unsupported state for headless runners and unadvertised taskView surfaces', async () => {
    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-linux"
            pluginId="cindy-deploy"
            surface="mainView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={vi.fn()}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();
    expect(container.textContent).toContain('This plugin view isn’t available on this device');

    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-github"
            surface="taskView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={vi.fn()}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();
    expect(container.textContent).toContain('This plugin view isn’t available on this device');
  });

  it('closes pages whose open request resolves after unmount', async () => {
    let resolveOpen!: (value: unknown) => void;
    invokeOverrideRef.current = (_deviceId, req) => {
      if (req.actionId === 'open:mainView') {
        return new Promise((resolve) => {
          resolveOpen = resolve;
        });
      }
      return undefined;
    };

    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-github"
            surface="mainView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={vi.fn()}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();

    act(() => root.unmount());
    await settle();

    resolveOpen({
      effects: [],
      result: {
        pageId: 'orphaned-page-99',
        pluginId: 'cindy-github',
        title: 'GitHub',
        surface: 'mainView',
        entry: 'pages/dashboard.html',
        channels: [],
        files: [{ path: 'pages/dashboard.html', mime: 'text/html', size: 12 }],
      },
    });
    await settle();

    expect(
      invokeSpy.mock.calls.some(
        (call) =>
          (call[1] as { actionId?: string; input?: { pageId?: string } })?.actionId === 'close' &&
          (call[1] as { input?: { pageId?: string } })?.input?.pageId === 'orphaned-page-99',
      ),
    ).toBe(true);
  });

  it('scopes drafts by surface and reports storage write failures to the guest', async () => {
    const store = new Map<string, string>();
    let failWrites = false;
    const mockStorage: Storage = {
      get length() {
        return store.size;
      },
      clear: () => store.clear(),
      getItem: (k: string) => store.get(k) ?? null,
      key: (i: number) => [...store.keys()][i] ?? null,
      removeItem: (k: string) => {
        if (failWrites) throw new Error('QuotaExceededError');
        store.delete(k);
      },
      setItem: (k: string, v: string) => {
        if (failWrites) throw new Error('QuotaExceededError');
        store.set(k, v);
      },
    };
    const origDesc = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: mockStorage,
    });

    try {
      const postSpy = vi.fn();
      act(() => {
        root.render(
          <I18nProvider>
            <PluginPageView
              runnerId="runner-studio"
              pluginId="cindy-github"
              surface="panel"
              runners={RUNNERS}
              authScopeKey="global:demo-user-01"
              onOpenPluginSettings={vi.fn()}
              onSwitchSurface={vi.fn()}
              onOpenTask={vi.fn()}
              onBackToPlugins={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await settle();

      const iframe = container.querySelector<HTMLIFrameElement>(
        '[data-testid="nara-plugin-page-view"] iframe',
      )!;
      const bridgeKey = new URLSearchParams(new URL(iframe.src).hash.slice(1)).get('bridgeKey')!;
      Object.defineProperty(iframe, 'contentWindow', {
        configurable: true,
        value: { postMessage: postSpy },
      });

      const openCall = invokeSpy.mock.calls.find(
        (call) => (call[1] as { actionId?: string })?.actionId === 'open:panel',
      );
      expect(openCall).toBeTruthy();

      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'https://sandbox.test',
            source: iframe.contentWindow,
            data: { bridgeKey, type: 'cindy:sandbox-proxy-ready' },
          }),
        );
      });

      const renderMsg = postSpy.mock.calls.find(
        (call) => (call[0] as { type?: string })?.type === 'cindy:sandbox-render',
      );
      const html = String((renderMsg?.[0] as { html?: string })?.html ?? '');
      const pageId = /"pageId":"([^"]+)"/.exec(html)?.[1] ?? '';
      expect(pageId).toBeTruthy();

      postSpy.mockClear();
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'https://sandbox.test',
            source: iframe.contentWindow,
            data: {
              bridgeKey,
              type: 'cindy:sandbox-rpc',
              message: {
                jsonrpc: '2.0',
                method: 'cindy/plugin-bridge',
                params: { pageId, type: 'draft:set', id: 'local:1', key: 'note', value: 'hello' },
              },
            },
          }),
        );
      });
      expect(
        store.get(
          'nara.pluginDraft.v1:global:demo-user-01:runner-studio:cindy-github:panel:note',
        ),
      ).toBe('"hello"');

      failWrites = true;
      postSpy.mockClear();
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'https://sandbox.test',
            source: iframe.contentWindow,
            data: {
              bridgeKey,
              type: 'cindy:sandbox-rpc',
              message: {
                jsonrpc: '2.0',
                method: 'cindy/plugin-bridge',
                params: { pageId, type: 'draft:set', id: 'local:2', key: 'note', value: 'fail' },
              },
            },
          }),
        );
      });
      const reply = postSpy.mock.calls.find(
        (call) =>
          (call[0] as { message?: { params?: { type?: string; id?: string } } })?.message?.params
            ?.type === 'draft:reply' &&
          (call[0] as { message?: { params?: { id?: string } } })?.message?.params?.id === 'local:2',
      );
      expect(
        (reply?.[0] as { message?: { params?: { error?: boolean } } })?.message?.params?.error,
      ).toBe(true);
    } finally {
      if (origDesc) {
        Object.defineProperty(window, 'localStorage', origDesc);
      } else {
        delete (window as { localStorage?: unknown }).localStorage;
      }
    }
  });

  it('synchronizes cover state when opening covered and defers navigation intents while covered', async () => {
    const onOpenTask = vi.fn();
    const postSpy = vi.fn();

    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-github"
            surface="mainView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            covered
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={onOpenTask}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();

    const iframe = container.querySelector<HTMLIFrameElement>(
      '[data-testid="nara-plugin-page-view"] iframe',
    )!;
    const bridgeKey = new URLSearchParams(new URL(iframe.src).hash.slice(1)).get('bridgeKey')!;
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      value: { postMessage: postSpy },
    });

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://sandbox.test',
          source: iframe.contentWindow,
          data: { bridgeKey, type: 'cindy:sandbox-proxy-ready' },
        }),
      );
    });
    const renderMsg = postSpy.mock.calls.find(
      (call) => (call[0] as { type?: string })?.type === 'cindy:sandbox-render',
    );
    const html = String((renderMsg?.[0] as { html?: string })?.html ?? '');
    const pageId = /"pageId":"([^"]+)"/.exec(html)?.[1] ?? '';
    expect(pageId).toBeTruthy();

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://sandbox.test',
          source: iframe.contentWindow,
          data: {
            bridgeKey,
            type: 'cindy:sandbox-rpc',
            message: {
              jsonrpc: '2.0',
              method: 'cindy/plugin-bridge',
              params: { pageId, type: 'ready' },
            },
          },
        }),
      );
    });
    await settle();

    expect(
      invokeSpy.mock.calls.some(
        (call) =>
          (call[1] as { actionId?: string; input?: { hidden?: boolean } })?.actionId === 'cover' &&
          (call[1] as { input?: { hidden?: boolean } })?.input?.hidden === true,
      ),
    ).toBe(true);

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://sandbox.test',
          source: iframe.contentWindow,
          data: {
            bridgeKey,
            type: 'cindy:sandbox-rpc',
            message: {
              jsonrpc: '2.0',
              method: 'cindy/plugin-bridge',
              params: { pageId, type: 'link', url: 'cindy://sessions/sess-late-42' },
            },
          },
        }),
      );
    });
    await settle();
    expect(onOpenTask).not.toHaveBeenCalled();

    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-github"
            surface="mainView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            covered={false}
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={onOpenTask}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();
    expect(onOpenTask).toHaveBeenCalledWith('runner-studio::sess-late-42');
  });

  it('preserves device and message targets in canonical cindy://session links', async () => {
    const navigateInternal = vi.fn();
    const postSpy = vi.fn();

    act(() => {
      root.render(
        <I18nProvider>
          <NaraLinkNavigationProvider onNavigate={navigateInternal}>
            <PluginPageView
              runnerId="runner-studio"
              pluginId="cindy-github"
              surface="mainView"
              runners={RUNNERS}
              authScopeKey="global:demo-user-01"
              onOpenPluginSettings={vi.fn()}
              onSwitchSurface={vi.fn()}
              onOpenTask={vi.fn()}
              onBackToPlugins={vi.fn()}
            />
          </NaraLinkNavigationProvider>
        </I18nProvider>,
      );
    });
    await settle();

    const iframe = container.querySelector<HTMLIFrameElement>(
      '[data-testid="nara-plugin-page-view"] iframe',
    )!;
    const bridgeKey = new URLSearchParams(new URL(iframe.src).hash.slice(1)).get('bridgeKey')!;
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      value: { postMessage: postSpy },
    });

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://sandbox.test',
          source: iframe.contentWindow,
          data: { bridgeKey, type: 'cindy:sandbox-proxy-ready' },
        }),
      );
    });
    const renderMsg = postSpy.mock.calls.find(
      (call) => (call[0] as { type?: string })?.type === 'cindy:sandbox-render',
    );
    const html = String((renderMsg?.[0] as { html?: string })?.html ?? '');
    const pageId = /"pageId":"([^"]+)"/.exec(html)?.[1] ?? '';

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://sandbox.test',
          source: iframe.contentWindow,
          data: {
            bridgeKey,
            type: 'cindy:sandbox-rpc',
            message: {
              jsonrpc: '2.0',
              method: 'cindy/plugin-bridge',
              params: { pageId, type: 'ready' },
            },
          },
        }),
      );
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://sandbox.test',
          source: iframe.contentWindow,
          data: {
            bridgeKey,
            type: 'cindy:sandbox-rpc',
            message: {
              jsonrpc: '2.0',
              method: 'cindy/plugin-bridge',
              params: {
                pageId,
                type: 'link',
                url: 'cindy://session/s1?device=runner-linux&message=m9',
              },
            },
          },
        }),
      );
    });
    await settle();

    expect(navigateInternal).toHaveBeenCalledWith(
      expect.objectContaining({
        href: '/threads/runner-linux/s1#msg=m9',
      }),
    );
  });

  it('restores a pending preview intent dialog after covering and uncovering the page', async () => {
    const onOpenTask = vi.fn();
    const ackedIntents: string[] = [];
    let pollStep = 0;
    invokeOverrideRef.current = (_deviceId, req) => {
      if (req.actionId === 'poll') {
        pollStep += 1;
        return Promise.resolve({
          effects: [],
          result: {
            events: [],
            confirms: [],
            notifications: [],
            intents: [
              ...(ackedIntents.includes('intent-preview-1')
                ? []
                : [{ id: 'intent-preview-1', kind: 'preview', url: 'https://example.com/pr/418' }]),
              ...(pollStep >= 2 && !ackedIntents.includes('intent-task-2')
                ? [{ id: 'intent-task-2', kind: 'task', taskId: 'sess-after-preview' }]
                : []),
            ],
          },
        });
      }
      if (req.actionId === 'intent:ack') {
        ackedIntents.push(String(req.input?.intentId ?? ''));
        return Promise.resolve({ effects: [], result: {} });
      }
      return undefined;
    };

    const postSpy = vi.fn();
    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-github"
            surface="mainView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            covered={false}
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={onOpenTask}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();

    const iframe = container.querySelector<HTMLIFrameElement>(
      '[data-testid="nara-plugin-page-view"] iframe',
    )!;
    const bridgeKey = new URLSearchParams(new URL(iframe.src).hash.slice(1)).get('bridgeKey')!;
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      value: { postMessage: postSpy },
    });

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://sandbox.test',
          source: iframe.contentWindow,
          data: { bridgeKey, type: 'cindy:sandbox-proxy-ready' },
        }),
      );
    });
    const renderMsg = postSpy.mock.calls.find(
      (call) => (call[0] as { type?: string })?.type === 'cindy:sandbox-render',
    );
    const html = String((renderMsg?.[0] as { html?: string })?.html ?? '');
    const pageId = /"pageId":"([^"]+)"/.exec(html)?.[1] ?? '';

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://sandbox.test',
          source: iframe.contentWindow,
          data: {
            bridgeKey,
            type: 'cindy:sandbox-rpc',
            message: {
              jsonrpc: '2.0',
              method: 'cindy/plugin-bridge',
              params: { pageId, type: 'ready' },
            },
          },
        }),
      );
    });
    await settle();

    expect(container.textContent).toContain('https://example.com/pr/418');

    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-github"
            surface="mainView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            covered={true}
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={onOpenTask}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();
    expect(container.textContent).not.toContain('https://example.com/pr/418');

    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-github"
            surface="mainView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            covered={false}
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={onOpenTask}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();
    expect(container.textContent).toContain('https://example.com/pr/418');

    const cancelBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Cancel',
    );
    expect(cancelBtn).toBeTruthy();
    act(() => cancelBtn!.click());
    await settle();

    expect(ackedIntents).toContain('intent-preview-1');
    expect(ackedIntents).toContain('intent-task-2');
    expect(onOpenTask).toHaveBeenCalledWith('runner-studio::sess-after-preview');
  });

  it('reopens an unavailable plugin page after enabling the plugin and uncovering, and recreates the iframe on surface switch', async () => {
    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-linear"
            surface="mainView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            covered={false}
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={vi.fn()}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();
    expect(container.querySelector('[data-testid="nara-plugin-page-view"] iframe')).toBeNull();

    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-linear"
            surface="mainView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            covered={true}
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={vi.fn()}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();

    demoHostRef.current!.handleInvoke('runner-studio', {
      client: { protocolVersion: 1, primitives: [] },
      collectionId: 'plugins',
      actionId: 'enable',
      resourceRef: { collectionId: 'plugins', kind: 'plugin', id: 'cindy-linear' },
    });

    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-linear"
            surface="mainView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            covered={false}
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={vi.fn()}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();
    const firstIframe = container.querySelector<HTMLIFrameElement>(
      '[data-testid="nara-plugin-page-view"] iframe',
    );
    expect(firstIframe).not.toBeNull();

    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-github"
            surface="mainView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            covered={false}
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={vi.fn()}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();
    const mainIframe = container.querySelector<HTMLIFrameElement>(
      '[data-testid="nara-plugin-page-view"] iframe',
    );
    expect(mainIframe).not.toBeNull();
    expect(mainIframe).not.toBe(firstIframe);

    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-github"
            surface="panel"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            covered={false}
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={vi.fn()}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();
    const panelIframe = container.querySelector<HTMLIFrameElement>(
      '[data-testid="nara-plugin-page-view"] iframe',
    );
    expect(panelIframe).not.toBeNull();
    expect(panelIframe).not.toBe(mainIframe);
  });

  it('queues notifications from a poll that finishes while covered and delivers them on uncover', async () => {
    const onToast = vi.fn();
    let resolvePoll: ((value: unknown) => void) | null = null;
    let pollCount = 0;
    invokeOverrideRef.current = (_deviceId, req) => {
      if (req.actionId === 'poll') {
        pollCount += 1;
        if (pollCount === 1) {
          return new Promise((resolve) => {
            resolvePoll = resolve;
          });
        }
        return Promise.resolve({
          effects: [],
          result: { events: [], confirms: [], notifications: [] },
        });
      }
      return undefined;
    };

    const postSpy = vi.fn();
    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-github"
            surface="mainView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            covered={false}
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={vi.fn()}
            onBackToPlugins={vi.fn()}
            onToast={onToast}
          />
        </I18nProvider>,
      );
    });
    await settle();

    const iframe = container.querySelector<HTMLIFrameElement>(
      '[data-testid="nara-plugin-page-view"] iframe',
    )!;
    const bridgeKey = new URLSearchParams(new URL(iframe.src).hash.slice(1)).get('bridgeKey')!;
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      value: { postMessage: postSpy },
    });

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://sandbox.test',
          source: iframe.contentWindow,
          data: { bridgeKey, type: 'cindy:sandbox-proxy-ready' },
        }),
      );
    });
    const renderMsg = postSpy.mock.calls.find(
      (call) => (call[0] as { type?: string })?.type === 'cindy:sandbox-render',
    );
    const html = String((renderMsg?.[0] as { html?: string })?.html ?? '');
    const pageId = /"pageId":"([^"]+)"/.exec(html)?.[1] ?? '';

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://sandbox.test',
          source: iframe.contentWindow,
          data: {
            bridgeKey,
            type: 'cindy:sandbox-rpc',
            message: {
              jsonrpc: '2.0',
              method: 'cindy/plugin-bridge',
              params: { pageId, type: 'ready' },
            },
          },
        }),
      );
    });
    await settle();
    expect(resolvePoll).not.toBeNull();

    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-github"
            surface="mainView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            covered={true}
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={vi.fn()}
            onBackToPlugins={vi.fn()}
            onToast={onToast}
          />
        </I18nProvider>,
      );
    });
    await settle();

    act(() => {
      resolvePoll!({
        effects: [],
        result: {
          events: [],
          confirms: [],
          notifications: [{ id: 'notice-covered-1', text: 'PR #418 checks passed' }],
        },
      });
    });
    await settle();
    expect(onToast).not.toHaveBeenCalled();

    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-github"
            surface="mainView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            covered={false}
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={vi.fn()}
            onBackToPlugins={vi.fn()}
            onToast={onToast}
          />
        </I18nProvider>,
      );
    });
    await settle();
    expect(onToast).toHaveBeenCalledWith('PR #418 checks passed', 'info');
  });

  it('guards active plugin forms from auto updates, closes remote page on sandbox startup error, and recreates iframe on locale change', async () => {
    let switchLocale: ((pref: 'en' | 'zh-CN') => void) | null = null;
    function LocaleBridge() {
      const { setLocalePref } = useI18n();
      switchLocale = setLocalePref;
      return null;
    }

    act(() => {
      root.render(
        <I18nProvider>
          <LocaleBridge />
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-github"
            surface="mainView"
            runners={RUNNERS}
            authScopeKey="global:demo-user-01"
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={vi.fn()}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();

    expect(container.querySelector('[data-plugin-sandbox-active="true"]')).not.toBeNull();
    const firstIframe = container.querySelector<HTMLIFrameElement>(
      '[data-testid="nara-plugin-page-view"] iframe',
    )!;
    expect(firstIframe).not.toBeNull();
    firstIframe.tabIndex = 0;
    firstIframe.focus();
    expect(isEditableElementFocused()).toBe(true);

    await loadLocaleCatalog('zh-CN');
    act(() => {
      switchLocale?.('zh-CN');
    });
    await settle();

    const secondIframe = container.querySelector<HTMLIFrameElement>(
      '[data-testid="nara-plugin-page-view"] iframe',
    )!;
    expect(secondIframe).not.toBeNull();
    expect(secondIframe).not.toBe(firstIframe);

    const bridgeKey = new URLSearchParams(new URL(secondIframe.src).hash.slice(1)).get('bridgeKey')!;
    Object.defineProperty(secondIframe, 'contentWindow', {
      configurable: true,
      value: { postMessage: vi.fn() },
    });
    invokeSpy.mockClear();

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://sandbox.test',
          source: secondIframe.contentWindow,
          data: { bridgeKey, type: 'cindy:sandbox-error', code: 'PLUGIN_SANDBOX_BOOT_TIMEOUT' },
        }),
      );
    });
    await settle();

    expect(
      invokeSpy.mock.calls.some(
        (call) => (call[1] as { actionId?: string })?.actionId === 'close',
      ),
    ).toBe(true);
    expect(container.querySelector('[data-plugin-sandbox-active="true"]')).toBeNull();

    act(() => {
      switchLocale?.('en');
    });
    await settle();
  });

  it('clears previous plugin title and surface buttons when navigating to a different plugin on an offline runner', async () => {
    const runnersWithOffline: RunnerDevice[] = [
      ...RUNNERS,
      {
        deviceId: 'runner-offline',
        name: 'Offline Mac',
        platform: 'darwin',
        online: false,
        remoteControlEnabled: true,
        capabilities: { projects: true, threads: true, remoteControl: true },
        lastSeenAt: 0,
      },
    ];

    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-studio"
            pluginId="cindy-github"
            surface="mainView"
            runners={runnersWithOffline}
            authScopeKey="global:demo-user-01"
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={vi.fn()}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();

    expect(container.querySelector('.nara-plugin-page-title')?.textContent).toBe('GitHub');
    expect(container.querySelector('button[aria-label="Panel"]')).not.toBeNull();

    act(() => {
      root.render(
        <I18nProvider>
          <PluginPageView
            runnerId="runner-offline"
            pluginId="cindy-other"
            surface="mainView"
            runners={runnersWithOffline}
            authScopeKey="global:demo-user-01"
            onOpenPluginSettings={vi.fn()}
            onSwitchSurface={vi.fn()}
            onOpenTask={vi.fn()}
            onBackToPlugins={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();

    expect(container.querySelector('.nara-plugin-page-title')?.textContent).toBe('cindy-other');
    expect(container.querySelector('button[aria-label="Panel"]')).toBeNull();
    expect(container.textContent).toContain('offline');
  });
});
