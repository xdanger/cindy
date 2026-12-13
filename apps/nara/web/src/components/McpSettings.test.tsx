// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDemoMcpManagement } from '../dev/demoMcpManagement';
import { I18nProvider } from '../i18n';
import {
  MCP_CLEAR_CREDENTIALS_FIRST,
  MCP_URL_MAX_LENGTH,
  type DeviceManageCommand,
  type DeviceManageResult,
} from '../mcpSettings';
import { resolveShortcutBindings } from '../shortcuts';
import type { AuthState, RunnerDevice } from '../types';
import { McpSettings } from './McpSettings';
import { SettingsView } from './SettingsView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function runner(deviceId: string, name: string, online = true): RunnerDevice {
  return {
    deviceId,
    name,
    online,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '1.0.0',
    lastSeenAt: 0,
    transport: 'agent-net',
    path: null,
    rttMs: null,
    linked: online,
    isSelf: false,
  };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 12; turn++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe('McpSettings', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    HTMLElement.prototype.scrollTo = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const render = (runners: RunnerDevice[]) =>
    act(() => {
      root.render(
        <I18nProvider>
          <McpSettings runners={runners} manage={createDemoMcpManagement(0)} />
        </I18nProvider>,
      );
    });

  it('lists each online device with its servers and marks a device that cannot be managed', async () => {
    render([runner('runner-studio', 'Studio'), runner('runner-linux', 'Linux'), runner('runner-mini', 'Mini', false)]);
    await settle();

    const studio = container.querySelector('[data-testid="nara-mcp-device-runner-studio"]')!;
    expect([...studio.querySelectorAll('.nara-mcp-server .nara-shortcut-label')].map((node) => node.textContent)).toEqual([
      'Linear',
      'Sentry',
    ]);
    expect(container.querySelector('[data-testid="nara-mcp-device-runner-linux"]')!.textContent).toContain(
      "MCP can't be managed on this device from here",
    );
    expect(container.querySelector('[data-testid="nara-mcp-device-runner-mini"]')).toBeNull();
  });

  it('adds a server from its address and opens it for credentials', async () => {
    render([runner('runner-studio', 'Studio')]);
    await settle();

    const input = container.querySelector<HTMLInputElement>('.nara-mcp-add input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'mcp.notion.com/mcp');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      container.querySelector<HTMLFormElement>('.nara-mcp-add')!.requestSubmit();
    });
    await settle();

    const expanded = container.querySelector('.nara-mcp-server.expanded')!;
    expect(expanded.querySelector('.nara-shortcut-label')!.textContent).toBe('Notion');
    expect(expanded.querySelector('.nara-mcp-server-url')!.textContent).toBe('https://mcp.notion.com/mcp');
    expect(input.value).toBe('');
  });

  it('rejects an address that is not a web URL without calling the device', async () => {
    render([runner('runner-studio', 'Studio')]);
    await settle();

    const input = container.querySelector<HTMLInputElement>('.nara-mcp-add input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'notion');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      container.querySelector<HTMLFormElement>('.nara-mcp-add')!.requestSubmit();
    });
    await settle();

    expect(container.querySelector('[role="alert"]')!.textContent).toBe('Enter a valid http(s) URL');
    expect(container.querySelectorAll('.nara-mcp-server')).toHaveLength(2);
  });

  it('asks again before removing a saved token', async () => {
    render([runner('runner-studio', 'Studio')]);
    await settle();

    const row = container.querySelector('[data-testid="nara-mcp-server-mcp:mcp-linear"]')!;
    act(() => row.querySelector<HTMLButtonElement>('.nara-mcp-server-head')!.click());
    act(() => row.querySelector<HTMLButtonElement>('button[aria-label="Remove token"]')!.click());
    await settle();
    expect(row.querySelector('.nara-mcp-server-key')).not.toBeNull();

    act(() => row.querySelector<HTMLButtonElement>('.nara-mcp-confirm')!.click());
    await settle();
    expect(row.querySelector('.nara-mcp-server-key')).toBeNull();
  });

  it('keeps the servers on screen while a refresh cannot reach the device', async () => {
    const host = createDemoMcpManagement(0);
    let offline = false;
    act(() => {
      root.render(
        <I18nProvider>
          <McpSettings
            runners={[runner('runner-studio', 'Studio')]}
            manage={async (deviceId, command) => {
              if (offline) throw new Error('link reset');
              return host(deviceId, command);
            }}
          />
        </I18nProvider>,
      );
    });
    await settle();

    offline = true;
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await settle();

    expect(container.querySelectorAll('.nara-mcp-server')).toHaveLength(2);
    expect(container.textContent).toContain('Reconnecting…');
  });

  it('saves a token with the ticket of the server as it was when opened, even after a refresh', async () => {
    const host = createDemoMcpManagement(0);
    const pages: Array<Extract<DeviceManageResult, { kind: 'page' }>> = [];
    const runs: Array<Extract<DeviceManageCommand, { operation: 'run' }>> = [];
    act(() => {
      root.render(
        <I18nProvider>
          <McpSettings
            runners={[runner('runner-studio', 'Studio')]}
            manage={async (deviceId, command) => {
              if (command.operation === 'run') runs.push(command);
              const result = await host(deviceId, command);
              if (result.kind === 'page') pages.push(result);
              return result;
            }}
          />
        </I18nProvider>,
      );
    });
    await settle();
    const shownTicket = pages[0]!.items
      .find((item) => item.id === 'mcp:mcp-sentry')!
      .actions.find((action) => action.label === 'management.setToken')!.id;

    const row = container.querySelector('[data-testid="nara-mcp-server-mcp:mcp-sentry"]')!;
    act(() => row.querySelector<HTMLButtonElement>('.nara-mcp-server-head')!.click());
    const tokenInput = row.querySelector<HTMLInputElement>('input[aria-label="Bearer token"]')!;
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await settle();
    expect(pages.length).toBeGreaterThan(1);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(tokenInput, 'secret');
      tokenInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    act(() => tokenInput.form!.requestSubmit());
    await settle();

    expect(runs).toHaveLength(1);
    expect(runs[0]!.actionId).toBe(shownTicket);
    expect(runs[0]!.values).toEqual({ bearerToken: 'secret' });
    expect(tokenInput.value).toBe('');
  });

  it('stops refreshing while the page is hidden and catches up when it is shown again', async () => {
    vi.useFakeTimers();
    const host = createDemoMcpManagement(0);
    let lists = 0;
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    try {
      act(() => {
        root.render(
          <I18nProvider>
            <McpSettings
              runners={[runner('runner-studio', 'Studio')]}
              manage={async (deviceId, command) => {
                if (command.operation === 'list') lists += 1;
                return host(deviceId, command);
              }}
            />
          </I18nProvider>,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      const afterFirstRead = lists;
      expect(afterFirstRead).toBeGreaterThan(0);

      visibility.mockReturnValue('hidden');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20 * 60_000);
      });
      expect(lists).toBe(afterFirstRead);

      visibility.mockReturnValue('visible');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(lists).toBeGreaterThan(afterFirstRead);
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it('says so when no device is online', async () => {
    render([runner('runner-mini', 'Mini', false)]);
    await settle();
    expect(container.textContent).toBe('No device available');
  });

  it('blocks URL editing while credentials are saved, preserves draft until cleared, and requires confirmation', async () => {
    const host = createDemoMcpManagement(0);
    const runs: Array<Extract<DeviceManageCommand, { operation: 'run' }>> = [];
    act(() => {
      root.render(
        <I18nProvider>
          <McpSettings
            runners={[runner('runner-studio', 'Studio')]}
            manage={async (deviceId, command) => {
              if (command.operation === 'run') runs.push(command);
              return host(deviceId, command);
            }}
          />
        </I18nProvider>,
      );
    });
    await settle();

    const row = container.querySelector('[data-testid="nara-mcp-server-mcp:mcp-linear"]')!;
    act(() => row.querySelector<HTMLButtonElement>('.nara-mcp-server-head')!.click());

    const urlInput = row.querySelector<HTMLInputElement>('input[aria-label="URL"]')!;
    expect(urlInput.value).toBe('https://mcp.linear.app/mcp');

    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(urlInput, 'bad-url');
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => urlInput.form!.requestSubmit());
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('Enter a valid http(s) URL');
    expect(runs).toHaveLength(0);

    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        urlInput,
        `https://mcp.example.com/${'a'.repeat(MCP_URL_MAX_LENGTH)}`,
      );
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => urlInput.form!.requestSubmit());
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('Enter a valid http(s) URL');
    expect(runs).toHaveLength(0);

    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        urlInput,
        'mcp.next-linear.app/mcp',
      );
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(row.querySelector<HTMLInputElement>('input[aria-label="Bearer token"]')!.disabled).toBe(true);
    expect(row.querySelector<HTMLInputElement>('input[aria-label="Header name"]')!.disabled).toBe(true);
    expect(row.querySelector<HTMLButtonElement>('button[aria-label="Remove token"]')!.disabled).toBe(false);
    act(() => urlInput.form!.requestSubmit());
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(
      'Remove token and headers before changing URL.',
    );
    expect(runs).toHaveLength(0);
    expect(urlInput.value).toBe('mcp.next-linear.app/mcp');

    act(() => row.querySelector<HTMLButtonElement>('button[aria-label="Remove token"]')!.click());
    act(() => row.querySelector<HTMLButtonElement>('.nara-mcp-confirm')!.click());
    await settle();
    expect(row.querySelector('.nara-mcp-server-key')).toBeNull();
    expect(urlInput.value).toBe('mcp.next-linear.app/mcp');

    runs.length = 0;
    act(() => urlInput.form!.requestSubmit());
    expect(runs).toHaveLength(0);
    expect(row.querySelector('.nara-mcp-endpoint-confirm')!.textContent).toContain('Connect to the new URL?');

    act(() => row.querySelector<HTMLButtonElement>('.nara-mcp-endpoint-confirm .nara-mcp-confirm')!.click());
    await settle();

    expect(runs).toHaveLength(1);
    expect(runs[0]!.values).toEqual({
      name: 'Linear',
      transport: 'http',
      url: 'https://mcp.next-linear.app/mcp',
    });
    expect(row.querySelector('.nara-mcp-server-url')!.textContent).toBe('https://mcp.next-linear.app/mcp');
    expect(row.querySelector('.nara-mcp-endpoint-confirm')).toBeNull();
    expect(row.querySelector<HTMLInputElement>('input[aria-label="Bearer token"]')!.disabled).toBe(false);
  });

  it('clears the URL draft after saving a replacement hidden URL with query params', async () => {
    const host = createDemoMcpManagement(0);
    act(() => {
      root.render(
        <I18nProvider>
          <McpSettings runners={[runner('runner-studio', 'Studio')]} manage={host} />
        </I18nProvider>,
      );
    });
    await settle();

    const addInput = container.querySelector<HTMLInputElement>('.nara-mcp-add input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        addInput,
        'https://mcp.private.dev/mcp?key=one',
      );
      addInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => container.querySelector<HTMLFormElement>('.nara-mcp-add')!.requestSubmit());
    await settle();

    const expanded = container.querySelector('.nara-mcp-server.expanded')!;
    const urlInput = expanded.querySelector<HTMLInputElement>('input[aria-label="URL"]')!;
    expect(urlInput.value).toBe('');
    expect(expanded.querySelector('.nara-mcp-server-url')!.textContent).toBe('URL hidden');

    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        urlInput,
        'https://mcp.private.dev/mcp?key=two',
      );
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => urlInput.form!.requestSubmit());
    act(() => expanded.querySelector<HTMLButtonElement>('.nara-mcp-endpoint-confirm .nara-mcp-confirm')!.click());
    await settle();

    expect(urlInput.value).toBe('');
    expect(expanded.querySelector('.nara-mcp-endpoint-confirm')).toBeNull();
    expect(expanded.querySelector<HTMLInputElement>('input[aria-label="Bearer token"]')!.disabled).toBe(false);
  });

  it('clears unsaved token and header drafts once an endpoint URL change succeeds', async () => {
    const host = createDemoMcpManagement(0);
    act(() => {
      root.render(
        <I18nProvider>
          <McpSettings runners={[runner('runner-studio', 'Studio')]} manage={host} />
        </I18nProvider>,
      );
    });
    await settle();

    const addInput = container.querySelector<HTMLInputElement>('.nara-mcp-add input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        addInput,
        'https://mcp.fresh.dev/sse',
      );
      addInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => container.querySelector<HTMLFormElement>('.nara-mcp-add')!.requestSubmit());
    await settle();

    const row = container.querySelector('.nara-mcp-server.expanded')!;
    const tokenInput = row.querySelector<HTMLInputElement>('input[aria-label="Bearer token"]')!;
    const headerNameInput = row.querySelector<HTMLInputElement>('input[aria-label="Header name"]')!;
    const headerValueInput = row.querySelector<HTMLInputElement>('input[aria-label="Value"]')!;
    const urlInput = row.querySelector<HTMLInputElement>('input[aria-label="URL"]')!;

    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(tokenInput, 'old-endpoint-token');
      tokenInput.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(headerNameInput, 'X-Api-Key');
      headerNameInput.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(headerValueInput, 'old-key');
      headerValueInput.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(urlInput, 'https://mcp.fresh-next.dev/sse');
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(tokenInput.value).toBe('old-endpoint-token');
    expect(headerNameInput.value).toBe('X-Api-Key');
    expect(headerValueInput.value).toBe('old-key');

    act(() => urlInput.form!.requestSubmit());
    act(() => row.querySelector<HTMLButtonElement>('.nara-mcp-endpoint-confirm .nara-mcp-confirm')!.click());
    await settle();

    expect(row.querySelector('.nara-mcp-server-url')!.textContent).toBe('https://mcp.fresh-next.dev/sse');
    expect(tokenInput.value).toBe('');
    expect(headerNameInput.value).toBe('');
    expect(headerValueInput.value).toBe('');
  });

  it('closes stale URL editor when post-save refresh fails and reconciles on silent reconnect', async () => {
    const host = createDemoMcpManagement(0);
    let failNextList = false;
    act(() => {
      root.render(
        <I18nProvider>
          <McpSettings
            runners={[runner('runner-studio', 'Studio')]}
            manage={async (deviceId, command) => {
              if (command.operation === 'list' && failNextList) {
                throw new Error('temporary drop');
              }
              const result = await host(deviceId, command);
              if (command.operation === 'run' && command.values.url === 'https://mcp.reconnected.dev/sse') {
                failNextList = true;
              }
              return result;
            }}
          />
        </I18nProvider>,
      );
    });
    await settle();

    const addInput = container.querySelector<HTMLInputElement>('.nara-mcp-add input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        addInput,
        'https://mcp.drop.dev/sse',
      );
      addInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => container.querySelector<HTMLFormElement>('.nara-mcp-add')!.requestSubmit());
    await settle();

    const row = container.querySelector('.nara-mcp-server.expanded')!;
    const testId = row.getAttribute('data-testid')!;
    const urlInput = row.querySelector<HTMLInputElement>('input[aria-label="URL"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        urlInput,
        'https://mcp.reconnected.dev/sse',
      );
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => urlInput.form!.requestSubmit());
    act(() => row.querySelector<HTMLButtonElement>('.nara-mcp-endpoint-confirm .nara-mcp-confirm')!.click());
    await settle();

    expect(container.querySelector('.nara-mcp-server.expanded')).toBeNull();
    expect(container.textContent).toContain('Reconnecting…');

    const staleRow = container.querySelector(`[data-testid="${testId}"]`)!;
    act(() => staleRow.querySelector<HTMLButtonElement>('.nara-mcp-server-head')!.click());
    expect(container.querySelector('.nara-mcp-server.expanded')).not.toBeNull();

    failNextList = false;
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await settle();

    const recoveredRow = container.querySelector(`[data-testid="${testId}"]`)!;
    expect(recoveredRow.querySelector('.nara-mcp-server-url')!.textContent).toBe('https://mcp.reconnected.dev/sse');
    expect(recoveredRow.querySelector<HTMLInputElement>('input[aria-label="URL"]')!.value).toBe(
      'https://mcp.reconnected.dev/sse',
    );
    expect(container.textContent).not.toContain('Reconnecting…');
  });

  it('surfaces unconfirmed failure on phase failed and clear-credentials refusal from device', async () => {
    const baseHost = createDemoMcpManagement(0);
    await baseHost('runner-studio', {
      operation: 'run',
      actionId: (
        (await baseHost('runner-studio', { operation: 'list', section: 'mcp', offset: 0 })) as Extract<
          DeviceManageResult,
          { kind: 'page' }
        >
      ).items
        .find((item) => item.id === 'mcp:mcp-linear')!
        .actions.find((action) => action.label === 'management.removeToken')!.id,
      operationId: 'op-prep-remove-token',
      values: {},
    });

    let failureMode: 'failed' | 'clear-creds' = 'failed';
    act(() => {
      root.render(
        <I18nProvider>
          <McpSettings
            runners={[runner('runner-studio', 'Studio')]}
            manage={async (deviceId, command) => {
              if (command.operation === 'run') {
                return failureMode === 'failed'
                  ? { kind: 'operation', operationId: command.operationId, phase: 'failed' }
                  : {
                      kind: 'operation',
                      operationId: command.operationId,
                      phase: 'failed',
                      code: MCP_CLEAR_CREDENTIALS_FIRST,
                    };
              }
              return baseHost(deviceId, command);
            }}
          />
        </I18nProvider>,
      );
    });
    await settle();

    const row = container.querySelector('[data-testid="nara-mcp-server-mcp:mcp-linear"]')!;
    act(() => row.querySelector<HTMLButtonElement>('.nara-mcp-server-head')!.click());
    const urlInput = row.querySelector<HTMLInputElement>('input[aria-label="URL"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        urlInput,
        'https://mcp.retry.app/mcp',
      );
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => urlInput.form!.requestSubmit());
    act(() => row.querySelector<HTMLButtonElement>('.nara-mcp-endpoint-confirm .nara-mcp-confirm')!.click());
    await settle();

    expect(container.querySelector('[role="alert"]')!.textContent).toBe(
      "Couldn't confirm the change. Check the list before trying again.",
    );
    expect(urlInput.value).toBe('https://mcp.retry.app/mcp');
    expect(row.querySelector('.nara-mcp-endpoint-confirm')).toBeNull();

    failureMode = 'clear-creds';
    act(() => urlInput.form!.requestSubmit());
    act(() => row.querySelector<HTMLButtonElement>('.nara-mcp-endpoint-confirm .nara-mcp-confirm')!.click());
    await settle();

    expect(container.querySelector('[role="alert"]')!.textContent).toBe(
      'Remove token and headers before changing URL.',
    );
  });

  it('resets sensitive token, header, and URL drafts in SettingsView when auth scope changes', async () => {
    const manage = createDemoMcpManagement(0);
    const makeAuth = (userId: string): AuthState => ({
      authenticated: true,
      region: 'global',
      deviceId: 'web-1',
      deviceName: 'Web',
      user: {
        id: userId,
        displayName: userId,
        avatarUrl: null,
        email: `${userId}@example.com`,
        kind: 'personal',
        orgId: null,
        orgName: null,
        role: 'owner',
      },
      error: null,
    });
    const renderSettings = (auth: AuthState) => (
      <I18nProvider>
        <SettingsView
          section="mcp"
          auth={auth}
          runners={[runner('runner-studio', 'Studio')]}
          onManageDevice={manage}
          onSelectPlugin={vi.fn()}
          onClearPluginSelection={vi.fn()}
          onOpenPluginSurface={vi.fn()}
          theme="system"
          palette="ocean"
          textSize="default"
          colorBlind={false}
          bindings={resolveShortcutBindings({})}
          overrides={{}}
          allowPwaAliases={false}
          sendMode="multiline-mod-enter"
          defaultPermissionMode="auto"
          notificationsEnabled={false}
          notificationCapability="unsupported"
          autoReloadOnUpdate={false}
          diagnosticsEnabled={false}
          installHintKind="browser"
          onChangeSendMode={vi.fn()}
          onChangeDefaultPermissionMode={vi.fn()}
          onThemeChange={vi.fn()}
          onPaletteChange={vi.fn()}
          onTextSizeChange={vi.fn()}
          onColorBlindChange={vi.fn()}
          onToggleNotifications={vi.fn()}
          onTestNotification={vi.fn()}
          onToggleAutoReload={vi.fn()}
          onToggleDiagnostics={vi.fn()}
          onInstallApp={vi.fn()}
          onSectionChange={vi.fn()}
          onUpdateShortcut={vi.fn()}
          onResetShortcut={vi.fn()}
          onResetAllShortcuts={vi.fn()}
          onRecordingChange={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>
    );

    act(() => root.render(renderSettings(makeAuth('user-a'))));
    await settle();

    const row = container.querySelector('[data-testid="nara-mcp-server-mcp:mcp-sentry"]')!;
    act(() => row.querySelector<HTMLButtonElement>('.nara-mcp-server-head')!.click());

    const tokenInput = row.querySelector<HTMLInputElement>('input[aria-label="Bearer token"]')!;
    const headerValueInput = row.querySelector<HTMLInputElement>('input[aria-label="Value"]')!;
    const urlInput = row.querySelector<HTMLInputElement>('input[aria-label="URL"]')!;
    const addInput = container.querySelector<HTMLInputElement>('.nara-mcp-add input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(tokenInput, 'top-secret-token');
      tokenInput.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(headerValueInput, 'secret-hdr');
      headerValueInput.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(urlInput, 'https://other.dev/sse');
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(addInput, 'https://draft.dev/mcp');
      addInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(tokenInput.value).toBe('top-secret-token');
    expect(headerValueInput.value).toBe('secret-hdr');
    expect(urlInput.value).toBe('https://other.dev/sse');
    expect(addInput.value).toBe('https://draft.dev/mcp');

    act(() => root.render(renderSettings(makeAuth('user-b'))));
    await settle();

    expect(container.querySelector('.nara-mcp-server.expanded')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('.nara-mcp-add input')!.value).toBe('');
    const nextRow = container.querySelector('[data-testid="nara-mcp-server-mcp:mcp-sentry"]')!;
    act(() => nextRow.querySelector<HTMLButtonElement>('.nara-mcp-server-head')!.click());
    expect(nextRow.querySelector<HTMLInputElement>('input[aria-label="Bearer token"]')!.value).toBe('');
    expect(nextRow.querySelector<HTMLInputElement>('input[aria-label="Value"]')!.value).toBe('');
    expect(nextRow.querySelector<HTMLInputElement>('input[aria-label="URL"]')!.value).toBe('https://mcp.sentry.dev/sse');
  });
});
