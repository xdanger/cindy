// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthState, RunnerDevice } from '../types';
import { createDemoPluginsHost } from '../dev/demoPlugins';
import { I18nProvider } from '../i18n';
import { invalidateAccountStores, invalidateAllAccountStores } from '../scopedStorage';
import { PluginsSettings } from './PluginsSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const demoHostRef = vi.hoisted(() => ({
  current: null as ReturnType<typeof createDemoPluginsHost> | null,
}));

const oauthSpy = vi.hoisted(() => vi.fn());
const oauthOverrideRef = vi.hoisted(() => ({
  current: null as null | ((deviceId: string, req: { op?: string }) => Promise<unknown> | undefined),
}));
const listOverrideRef = vi.hoisted(() => ({
  current: null as null | ((deviceId: string) => unknown),
}));
const invokeOverrideRef = vi.hoisted(() => ({
  current: null as null | ((deviceId: string, req: { actionId?: string }) => Promise<unknown> | undefined),
}));

vi.mock('../api', () => ({
  api: {
    remoteResourceList: vi.fn(async (deviceId: string) => {
      if (listOverrideRef.current) return listOverrideRef.current(deviceId);
      return demoHostRef.current!.handleList(deviceId);
    }),
    remoteResourceGet: vi.fn(async (deviceId: string, req: never) =>
      demoHostRef.current!.handleGet(deviceId, req),
    ),
    remoteResourceInvoke: vi.fn(async (deviceId: string, req: never) => {
      const override = invokeOverrideRef.current?.(deviceId, req);
      if (override !== undefined) return override;
      return demoHostRef.current!.handleInvoke(deviceId, req);
    }),
    pluginOauthRequest: vi.fn(async (deviceId: string, req: unknown) => {
      oauthSpy(deviceId, req);
      const override = oauthOverrideRef.current?.(deviceId, (req ?? {}) as { op?: string });
      if (override !== undefined) return override;
      return demoHostRef.current!.handlePluginOauth(deviceId, req);
    }),
    subscribeEvents: vi.fn(() => () => undefined),
  },
}));

const AUTH: AuthState = {
  authenticated: true,
  region: 'global',
  deviceId: 'demo-web-device-01',
  deviceName: 'Cindy Web',
  user: {
    id: 'demo-user-01',
    displayName: 'Alex Chen',
    avatarUrl: null,
    email: 'alex@example.com',
    kind: 'personal',
    orgId: null,
    orgName: null,
    role: 'owner',
  },
  error: null,
};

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
      if (vi.isFakeTimers()) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      } else {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    });
  }
}

describe('PluginsSettings', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    oauthSpy.mockClear();
    oauthOverrideRef.current = null;
    listOverrideRef.current = null;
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

  it('lists installed plugins across desktop and headless runners and toggles enabled state', async () => {
    const onSelectPlugin = vi.fn();
    const onOpenSurface = vi.fn();

    act(() => {
      root.render(
        <I18nProvider>
          <PluginsSettings
            runners={RUNNERS}
            auth={AUTH}
            onSelectPlugin={onSelectPlugin}
            onClearSelection={vi.fn()}
            onOpenPluginSurface={onOpenSurface}
          />
        </I18nProvider>,
      );
    });
    await settle();

    expect(container.textContent).toContain('GitHub');
    expect(container.textContent).toContain('Feishu');
    expect(container.textContent).toContain('Linear');
    expect(container.textContent).toContain('Deploy CLI');

    const githubMainBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="nara-plugin-row-cindy-github"] .nara-plugin-row-main',
    );
    expect(githubMainBtn).not.toBeNull();
    act(() => githubMainBtn!.click());
    expect(onSelectPlugin).toHaveBeenCalledWith('runner-studio', 'cindy-github');

    const linearToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="nara-plugin-row-cindy-linear"] [role="switch"]',
    );
    expect(linearToggle?.getAttribute('aria-checked')).toBe('false');
    act(() => linearToggle!.click());
    await settle();

    const updatedToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="nara-plugin-row-cindy-linear"] [role="switch"]',
    );
    expect(updatedToggle?.getAttribute('aria-checked')).toBe('true');
  });

  it('renders embedded settings sandbox for desktop plugins, headless notice for Linux, and handles offline transition', async () => {
    const renderDetail = (
      runners: RunnerDevice[],
      selectedRunnerId: string,
      selectedPluginId: string,
    ) => {
      act(() => {
        root.render(
          <I18nProvider>
            <PluginsSettings
              runners={runners}
              auth={AUTH}
              selectedRunnerId={selectedRunnerId}
              selectedPluginId={selectedPluginId}
              onSelectPlugin={vi.fn()}
              onClearSelection={vi.fn()}
              onOpenPluginSurface={vi.fn()}
            />
          </I18nProvider>,
        );
      });
    };

    renderDetail(RUNNERS, 'runner-studio', 'cindy-github');
    await settle();

    const pane = container.querySelector('[data-testid="nara-plugin-settings-pane"]');
    const iframe = pane?.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-forms');

    renderDetail(
      RUNNERS.map((r) => (r.deviceId === 'runner-studio' ? { ...r, online: false } : r)),
      'runner-studio',
      'cindy-github',
    );
    await settle();
    expect(container.textContent).toContain('Device is offline');

    renderDetail(RUNNERS, 'runner-linux', 'cindy-deploy');
    await settle();
    expect(container.textContent).toContain('Settings UI isn’t supported on headless devices');
  });

  it('closes settings sessions on unmount, falls back to advertised mobile settings page, and omits literal enabled badges', async () => {
    const onOpenSurface = vi.fn();

    act(() => {
      root.render(
        <I18nProvider>
          <PluginsSettings
            runners={RUNNERS}
            auth={AUTH}
            selectedRunnerId="runner-studio"
            selectedPluginId="cindy-github"
            onSelectPlugin={vi.fn()}
            onClearSelection={vi.fn()}
            onOpenPluginSurface={onOpenSurface}
          />
        </I18nProvider>,
      );
    });
    await settle();
    const exchangesBeforeUnmount = oauthSpy.mock.calls.filter(
      (call) => (call[1] as { op?: string })?.op === 'exchange',
    ).length;

    act(() => root.unmount());
    await settle();
    const exchangesAfterUnmount = oauthSpy.mock.calls.filter(
      (call) => (call[1] as { op?: string })?.op === 'exchange',
    ).length;
    expect(exchangesAfterUnmount).toBeGreaterThan(exchangesBeforeUnmount);

    root = createRoot(container);
    listOverrideRef.current = () => ({
      collectionId: 'plugins',
      revision: 'rev-1',
      items: [
        {
          ref: { collectionId: 'plugins', kind: 'plugin', id: 'cindy-mobile-only' },
          display: {
            title: 'Mobile Only',
            subtitle: 'Uses mobile settings surface',
            status: { label: 'enabled', tone: 'positive' },
          },
          links: [],
          actions: [
            { id: 'disable', label: 'Disable' },
            { id: 'open:settings', label: 'Settings' },
          ],
          revision: 'r1',
        },
      ],
    });
    invokeOverrideRef.current = (_deviceId, req) => {
      if (req.actionId === 'management:snapshot') {
        return Promise.reject(new Error('SNAPSHOT_UNAVAILABLE'));
      }
      return undefined;
    };

    act(() => {
      root.render(
        <I18nProvider>
          <PluginsSettings
            runners={RUNNERS}
            auth={AUTH}
            selectedRunnerId="runner-studio"
            selectedPluginId="cindy-mobile-only"
            onSelectPlugin={vi.fn()}
            onClearSelection={vi.fn()}
            onOpenPluginSurface={onOpenSurface}
          />
        </I18nProvider>,
      );
    });
    await settle();

    expect(container.textContent).not.toContain('Needs approval');
    expect(container.textContent).not.toContain('enabled');
    const openPageBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Open settings page'),
    );
    expect(openPageBtn).toBeTruthy();
    act(() => openPageBtn!.click());
    expect(onOpenSurface).toHaveBeenCalledWith('runner-studio', 'cindy-mobile-only', 'settings');
  });

  it('preserves active settings pane across transient silent focus refresh failures and hides unknown approval pills in list view', async () => {
    act(() => {
      root.render(
        <I18nProvider>
          <PluginsSettings
            runners={RUNNERS}
            auth={AUTH}
            selectedRunnerId="runner-studio"
            selectedPluginId="cindy-github"
            onSelectPlugin={vi.fn()}
            onClearSelection={vi.fn()}
            onOpenPluginSurface={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();
    expect(container.querySelector('[data-testid="nara-plugin-settings-pane"] iframe')).not.toBeNull();

    invokeOverrideRef.current = (_deviceId, req) => {
      if (req.actionId === 'management:snapshot') {
        return Promise.reject(new Error('TRANSIENT_FAILURE'));
      }
      return undefined;
    };
    listOverrideRef.current = () => ({
      collectionId: 'plugins',
      revision: 'rev-locked',
      items: [
        {
          ref: { collectionId: 'plugins', kind: 'plugin', id: 'cindy-github' },
          display: { title: 'GitHub', subtitle: 'PR tools' },
          links: [],
          actions: [{ id: 'disable', label: 'Disable', disabled: true }],
          revision: 'r2',
        },
      ],
    });
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await settle();

    expect(container.querySelector('[data-testid="nara-plugin-settings-pane"] iframe')).not.toBeNull();
    expect(container.querySelector('[role="switch"]')).toBeNull();

    listOverrideRef.current = () => ({
      collectionId: 'plugins',
      revision: 'rev-partial',
      items: [
        {
          ref: { collectionId: 'plugins', kind: 'plugin', id: 'cindy-partial' },
          display: { title: 'Partial Plugin', subtitle: 'No snapshot' },
          links: [],
          actions: [{ id: 'disable', label: 'Disable' }],
          revision: 'r1',
        },
      ],
    });
    act(() => root.unmount());
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider>
          <PluginsSettings
            runners={RUNNERS}
            auth={AUTH}
            onSelectPlugin={vi.fn()}
            onClearSelection={vi.fn()}
            onOpenPluginSurface={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();
    expect(container.textContent).toContain('Partial Plugin');
    expect(container.textContent).not.toContain('Needs approval');
  });

  it('disables toggle during source conflict and reconciles via silent refresh', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let listCalls = 0;
      listOverrideRef.current = () => {
        listCalls += 1;
        if (listCalls === 1) {
          return {
            collectionId: 'plugins',
            revision: 'rev-stale',
            items: [
              {
                ref: { collectionId: 'plugins', kind: 'plugin', id: 'cindy-github' },
                display: { title: 'GitHub', subtitle: 'PR tools' },
                links: [],
                actions: [{ id: 'disable', label: 'Disable' }],
                revision: 'r1',
              },
            ],
          };
        }
        return {
          collectionId: 'plugins',
          revision: 'rev-fresh',
          items: [
            {
              ref: { collectionId: 'plugins', kind: 'plugin', id: 'cindy-github' },
              display: { title: 'GitHub', subtitle: 'PR tools' },
              links: [],
              actions: [{ id: 'enable', label: 'Enable' }],
              revision: 'r2',
            },
          ],
        };
      };
      invokeOverrideRef.current = (_deviceId, req) => {
        if (req.actionId === 'management:snapshot') {
          return Promise.resolve({
            effects: [],
            result: {
              version: 1,
              settingsPage: true,
              ghosts: [
                {
                  instanceKey: 'cindy-github',
                  manifest: {
                    schemaVersion: 3,
                    id: 'cindy-github',
                    name: 'GitHub',
                    version: '2.4.0',
                    settingsHtml: 'settings/index.html',
                  },
                  enabled: false,
                  approval: { state: 'approved', revision: 'rev-1' },
                },
              ],
              market: {
                items: [],
                unavailableReason: null,
                customSourceNames: [],
                unavailableCustomSourceNames: [],
              },
            },
          });
        }
        return undefined;
      };

      act(() => {
        root.render(
          <I18nProvider>
            <PluginsSettings
              runners={[RUNNERS[0]!]}
              auth={AUTH}
              onSelectPlugin={vi.fn()}
              onClearSelection={vi.fn()}
              onOpenPluginSurface={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await settle();
      expect(container.querySelector('[role="switch"]')).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      await settle();
      expect(listCalls).toBeGreaterThanOrEqual(2);
      const reconciledSwitch = container.querySelector<HTMLButtonElement>('[role="switch"]');
      expect(reconciledSwitch).not.toBeNull();
      expect(reconciledSwitch?.getAttribute('aria-checked')).toBe('false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards Escape from embedded plugin settings to parent overlay listeners only when no nested dialog is open', async () => {
    const onParentEscape = vi.fn();
    act(() => {
      root.render(
        <I18nProvider>
          <div
            onKeyDown={(e) => {
              if (e.key === 'Escape') onParentEscape();
            }}
          >
            <PluginsSettings
              runners={[RUNNERS[0]!]}
              auth={AUTH}
              selectedRunnerId="runner-studio"
              selectedPluginId="cindy-github"
              onSelectPlugin={vi.fn()}
              onClearSelection={vi.fn()}
              onOpenPluginSurface={vi.fn()}
            />
          </div>
        </I18nProvider>,
      );
    });
    await settle();

    const iframe = container.querySelector<HTMLIFrameElement>(
      '[data-testid="nara-plugin-settings-pane"] iframe',
    )!;
    expect(iframe).not.toBeNull();
    const bridgeKey = new URLSearchParams(new URL(iframe.src).hash.slice(1)).get('bridgeKey')!;
    const postSpy = vi.fn();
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
              params: { settings: pageId, kind: 'link', url: 'https://example.com/docs' },
            },
          },
        }),
      );
    });
    await settle();
    expect(container.textContent).toContain('https://example.com/docs');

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
              method: 'ui/notifications/sandbox-escape',
            },
          },
        }),
      );
    });
    expect(onParentEscape).not.toHaveBeenCalled();

    const cancelBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Cancel',
    );
    expect(cancelBtn).toBeTruthy();
    act(() => cancelBtn!.click());
    await settle();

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
              method: 'ui/notifications/sandbox-escape',
            },
          },
        }),
      );
    });
    expect(onParentEscape).toHaveBeenCalledTimes(1);
  });

  it('clears plugin catalog on auth scope switch with same runner ID and reconciles partial or failed toggle readbacks across background refreshes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      act(() => {
        root.render(
          <I18nProvider>
            <PluginsSettings
              runners={[RUNNERS[0]!]}
              auth={AUTH}
              selectedRunnerId="runner-studio"
              selectedPluginId="cindy-github"
              onSelectPlugin={vi.fn()}
              onClearSelection={vi.fn()}
              onOpenPluginSurface={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await settle();
      expect(container.textContent).toContain('Pull requests, checks');

      let resolveStaleFirstAccount: ((v: unknown) => void) | null = null;
      listOverrideRef.current = () =>
        new Promise((resolve) => {
          resolveStaleFirstAccount = resolve;
        });
      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await settle();
      expect(resolveStaleFirstAccount).not.toBeNull();

      let resolveSecondAccount: ((v: unknown) => void) | null = null;
      listOverrideRef.current = () =>
        new Promise((resolve) => {
          resolveSecondAccount = resolve;
        });
      invokeOverrideRef.current = (_deviceId, req) => {
        if (req.actionId === 'management:snapshot') {
          return new Promise(() => undefined);
        }
        return undefined;
      };

      const otherAuth: AuthState = {
        ...AUTH,
        user: {
          ...AUTH.user!,
          id: 'other-user-02',
          displayName: 'Other User',
        },
      };
      act(() => {
        root.render(
          <I18nProvider>
            <PluginsSettings
              runners={[RUNNERS[0]!]}
              auth={otherAuth}
              selectedRunnerId="runner-studio"
              selectedPluginId="cindy-github"
              onSelectPlugin={vi.fn()}
              onClearSelection={vi.fn()}
              onOpenPluginSurface={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await settle();
      expect(container.textContent).not.toContain('Pull requests, checks');
      expect(resolveSecondAccount).not.toBeNull();

      act(() => {
        resolveStaleFirstAccount!(demoHostRef.current!.handleList('runner-studio'));
      });
      await settle();
      expect(container.textContent).not.toContain('Pull requests, checks');

      listOverrideRef.current = null;
      invokeOverrideRef.current = null;
      act(() => root.unmount());
      root = createRoot(container);
      let readbackAttempt = 0;
      act(() => {
        root.render(
          <I18nProvider>
            <PluginsSettings
              runners={[RUNNERS[0]!]}
              auth={AUTH}
              onSelectPlugin={vi.fn()}
              onClearSelection={vi.fn()}
              onOpenPluginSurface={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await settle();

      const switches = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
      const githubSwitch = switches[0]!;
      expect(githubSwitch.getAttribute('aria-checked')).toBe('true');

      listOverrideRef.current = () => {
        readbackAttempt += 1;
        if (readbackAttempt <= 3) {
          return Promise.reject(new Error('TRANSIENT_LIST_ERROR'));
        }
        return demoHostRef.current!.handleList('runner-studio');
      };
      invokeOverrideRef.current = (_deviceId, req) => {
        if (req.actionId === 'management:snapshot' && readbackAttempt === 1) {
          return Promise.reject(new Error('TRANSIENT_SNAPSHOT_ERROR'));
        }
        return undefined;
      };

      act(() => githubSwitch.click());
      await settle();

      const switchesAfterFullError = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="switch"]'),
      );
      expect(switchesAfterFullError.length).toBeLessThan(switches.length);

      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await settle();

      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await settle();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      await settle();

      expect(readbackAttempt).toBe(4);
      const reconciledSwitches = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="switch"]'),
      );
      expect(reconciledSwitches[0]?.getAttribute('aria-checked')).toBe('false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases remote settings session when sandbox startup reports an error', async () => {
    act(() => {
      root.render(
        <I18nProvider>
          <PluginsSettings
            runners={[RUNNERS[0]!]}
            auth={AUTH}
            selectedRunnerId="runner-studio"
            selectedPluginId="cindy-github"
            onSelectPlugin={vi.fn()}
            onClearSelection={vi.fn()}
            onOpenPluginSurface={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await settle();

    const iframe = container.querySelector<HTMLIFrameElement>(
      '[data-testid="nara-plugin-settings-pane"] iframe',
    )!;
    expect(iframe).not.toBeNull();
    const bridgeKey = new URLSearchParams(new URL(iframe.src).hash.slice(1)).get('bridgeKey')!;
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      value: { postMessage: vi.fn() },
    });
    oauthSpy.mockClear();

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://sandbox.test',
          source: iframe.contentWindow,
          data: { bridgeKey, type: 'cindy:sandbox-error', code: 'PLUGIN_SANDBOX_READY_TIMEOUT' },
        }),
      );
    });
    await settle();

    expect(oauthSpy).toHaveBeenCalledWith(
      'runner-studio',
      expect.objectContaining({ op: 'exchange' }),
    );
    expect(container.querySelector('[data-plugin-sandbox-active="true"]')).toBeNull();
  });

  it('silently retries transient initial management:snapshot failures to recover desktop plugin settings', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let snapshotCalls = 0;
      invokeOverrideRef.current = (_deviceId, req) => {
        if (req.actionId === 'management:snapshot') {
          snapshotCalls += 1;
          if (snapshotCalls === 1) {
            return Promise.reject(new Error('SNAPSHOT_TIMEOUT'));
          }
        }
        return undefined;
      };

      act(() => {
        root.render(
          <I18nProvider>
            <PluginsSettings
              runners={[RUNNERS[0]!]}
              auth={AUTH}
              selectedRunnerId="runner-studio"
              selectedPluginId="cindy-github"
              onSelectPlugin={vi.fn()}
              onClearSelection={vi.fn()}
              onOpenPluginSurface={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await settle();

      expect(snapshotCalls).toBe(1);
      expect(container.querySelector('[data-testid="nara-plugin-settings-pane"]')).toBeNull();
      expect(container.textContent).not.toContain('no settings');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      await settle();

      expect(snapshotCalls).toBe(2);
      expect(container.querySelector('[data-testid="nara-plugin-settings-pane"]')).not.toBeNull();

      act(() => root.unmount());
      root = createRoot(container);
      let unsupportedCalls = 0;
      invokeOverrideRef.current = (_deviceId, req) => {
        if (req.actionId === 'management:snapshot') {
          unsupportedCalls += 1;
          return Promise.reject(
            Object.assign(new Error('Update Cindy on the target computer'), {
              code: 'UNSUPPORTED_CAPABILITY',
            }),
          );
        }
        return undefined;
      };

      act(() => {
        root.render(
          <I18nProvider>
            <PluginsSettings
              runners={[RUNNERS[0]!]}
              auth={AUTH}
              selectedRunnerId="runner-studio"
              selectedPluginId="cindy-github"
              onSelectPlugin={vi.fn()}
              onClearSelection={vi.fn()}
              onOpenPluginSurface={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await settle();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      await settle();

      expect(unsupportedCalls).toBe(1);
      expect(container.querySelector('[data-testid="nara-plugin-settings-pane"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips stale settings cleanup when the runner disconnects or logs out, while still closing during normal navigation', async () => {
    let resolvePendingIdentity: ((value: unknown) => void) | null = null;
    const seenOauthOps: string[] = [];
    oauthOverrideRef.current = (deviceId, req) => {
      seenOauthOps.push(String(req?.op ?? ''));
      if (req?.op === 'identity' && !resolvePendingIdentity) {
        return new Promise((resolve) => {
          resolvePendingIdentity = resolve;
        });
      }
      return demoHostRef.current!.handlePluginOauth(deviceId, req);
    };
    try {
      const identityPayload = await demoHostRef.current!.handlePluginOauth('runner-studio', {
        op: 'identity',
        version: 3,
      });

      act(() => {
        root.render(
          <I18nProvider>
            <PluginsSettings
              runners={[RUNNERS[0]!]}
              auth={AUTH}
              selectedRunnerId="runner-studio"
              selectedPluginId="cindy-github"
              onSelectPlugin={vi.fn()}
              onClearSelection={vi.fn()}
              onOpenPluginSurface={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await settle();
      expect(resolvePendingIdentity).not.toBeNull();
      expect(seenOauthOps).toEqual(['identity']);

      const offlineRunner: RunnerDevice = { ...RUNNERS[0]!, online: false };
      act(() => {
        root.render(
          <I18nProvider>
            <PluginsSettings
              runners={[offlineRunner]}
              auth={AUTH}
              selectedRunnerId="runner-studio"
              selectedPluginId="cindy-github"
              onSelectPlugin={vi.fn()}
              onClearSelection={vi.fn()}
              onOpenPluginSurface={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await settle();

      act(() => {
        resolvePendingIdentity!(identityPayload);
      });
      await settle();
      expect(seenOauthOps).toEqual(['identity']);

      resolvePendingIdentity = null;
      seenOauthOps.length = 0;
      act(() => {
        root.render(
          <I18nProvider>
            <PluginsSettings
              runners={[RUNNERS[0]!]}
              auth={AUTH}
              selectedRunnerId="runner-studio"
              selectedPluginId="cindy-github"
              onSelectPlugin={vi.fn()}
              onClearSelection={vi.fn()}
              onOpenPluginSurface={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await settle();
      expect(resolvePendingIdentity).not.toBeNull();

      invalidateAllAccountStores();
      act(() => root.unmount());
      root = createRoot(container);
      act(() => {
        resolvePendingIdentity!(identityPayload);
      });
      await settle();
      expect(seenOauthOps).toEqual(['identity']);

      resolvePendingIdentity = null;
      seenOauthOps.length = 0;
      act(() => {
        root.render(
          <I18nProvider>
            <PluginsSettings
              runners={[RUNNERS[0]!]}
              auth={AUTH}
              selectedRunnerId="runner-studio"
              selectedPluginId="cindy-github"
              onSelectPlugin={vi.fn()}
              onClearSelection={vi.fn()}
              onOpenPluginSurface={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await settle();
      expect(resolvePendingIdentity).not.toBeNull();
      const staleCrossTabResolve = resolvePendingIdentity!;

      invalidateAccountStores('global:demo-user-01', { onlyIfStale: true });
      act(() => {
        root.render(
          <I18nProvider>
            <PluginsSettings
              runners={[RUNNERS[0]!]}
              auth={AUTH}
              onSelectPlugin={vi.fn()}
              onClearSelection={vi.fn()}
              onOpenPluginSurface={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await settle();
      act(() => {
        staleCrossTabResolve(identityPayload);
      });
      await settle();
      expect(seenOauthOps).toEqual(['identity']);

      resolvePendingIdentity = null;
      seenOauthOps.length = 0;
      act(() => {
        root.render(
          <I18nProvider>
            <PluginsSettings
              runners={[RUNNERS[0]!]}
              auth={AUTH}
              selectedRunnerId="runner-studio"
              selectedPluginId="cindy-github"
              onSelectPlugin={vi.fn()}
              onClearSelection={vi.fn()}
              onOpenPluginSurface={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await settle();
      expect(resolvePendingIdentity).not.toBeNull();

      act(() => {
        root.render(
          <I18nProvider>
            <PluginsSettings
              runners={[RUNNERS[0]!]}
              auth={AUTH}
              onSelectPlugin={vi.fn()}
              onClearSelection={vi.fn()}
              onOpenPluginSurface={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await settle();
      act(() => {
        resolvePendingIdentity!(identityPayload);
      });
      await settle();
      expect(seenOauthOps).toEqual(['identity', 'identity', 'hello', 'exchange']);
    } finally {
      oauthOverrideRef.current = null;
    }
  });
});
