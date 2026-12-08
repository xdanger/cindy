// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDemoMcpManagement } from '../dev/demoMcpManagement';
import { I18nProvider } from '../i18n';
import type { DeviceManageCommand, DeviceManageResult } from '../mcpSettings';
import type { RunnerDevice } from '../types';
import { McpSettings } from './McpSettings';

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
});
