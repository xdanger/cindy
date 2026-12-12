// @vitest-environment jsdom
import React, { act } from 'react';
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

import { sharedTaskHostPeer } from '@cindy/device-link';
import { buildDemoTarGzipPackage } from '../dev/demoMcpApps';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../i18n';
import { en } from '../i18n/en';
import {
  observeMcpAppRuntimeEvent,
  resetMcpAppRuntimeStateForTests,
  syncMcpAppAuthState,
  type McpAppTransportPort,
} from '../mcpApps/mcpAppRuntime';
import { MarkdownResizedContext } from './MarkdownProse';
import { McpAppCard, type McpAppCardProps } from './McpAppCard';

const TEST_SANDBOX_ORIGIN = 'https://sandbox.test';

function extractBridgeKey(iframe: HTMLIFrameElement): string {
  const hash = new URL(iframe.src).hash.replace(/^#/, '');
  return new URLSearchParams(hash).get('bridgeKey') ?? '';
}

function dispatchFromSandbox(iframe: HTMLIFrameElement, payload: Record<string, unknown>) {
  const bridgeKey = extractBridgeKey(iframe);
  const event = new MessageEvent('message', {
    origin: TEST_SANDBOX_ORIGIN,
    data: { bridgeKey, ...payload },
  });
  Object.defineProperty(event, 'source', { value: iframe.contentWindow });
  window.dispatchEvent(event);
}

describe('McpAppCard interactive lifecycle', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as { __NARA_SANDBOX_ORIGIN__?: string }).__NARA_SANDBOX_ORIGIN__ = TEST_SANDBOX_ORIGIN;
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    resetMcpAppRuntimeStateForTests();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete (globalThis as { __NARA_SANDBOX_ORIGIN__?: unknown }).__NARA_SANDBOX_ORIGIN__;
    resetMcpAppRuntimeStateForTests();
  });

  function renderCard(props: McpAppCardProps) {
    act(() => {
      root.render(
        <I18nProvider>
          <McpAppCard {...props} />
        </I18nProvider>,
      );
    });
  }

  it('opens an interactive MCP App in the sandbox iframe, resizes, and supports fullscreen + Escape exit', async () => {
    const ops: Array<Record<string, unknown>> = [];
    let pollEvents: Array<Record<string, unknown>> = [];
    const transport: McpAppTransportPort = {
      peerSupportsViewPackage: vi.fn(async () => false),
      subscribeEvents: vi.fn(() => () => undefined),
      mcpAppsInvoke: vi.fn(async (_device, _session, op) => {
        ops.push(op);
        if (op.op === 'open') {
          return {
            viewId: 'view-1',
            html: '<!doctype html><div>Weather</div>',
            csp: "default-src 'none'; script-src 'self' 'unsafe-inline'",
            prefersBorder: true,
          };
        }
        if (op.op === 'poll') {
          const out = pollEvents;
          pollEvents = [];
          return out;
        }
        if (op.op === 'display-mode') {
          pollEvents.push({
            seq: 3,
            message: {
              jsonrpc: '2.0',
              method: 'ui/notifications/host-context-changed',
              params: { displayMode: op.mode },
            },
          });
          return {};
        }
        return {};
      }),
    };

    renderCard({
      app: { title: 'Weather', text: 'Sunny 18°C', plugin: { name: 'Weather' } },
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-1',
      clientId: 'msg-1',
      transport,
    });

    const iframe = host.querySelector('iframe.nara-mcp-app-frame') as HTMLIFrameElement | null;
    expect(iframe).not.toBeNull();
    expect(iframe!.src.startsWith(`${TEST_SANDBOX_ORIGIN}/sandbox/host.html#`)).toBe(true);
    const postSpy = vi.fn();
    Object.defineProperty(iframe!, 'contentWindow', {
      value: { postMessage: postSpy },
      configurable: true,
    });

    pollEvents = [
      {
        seq: 1,
        message: {
          jsonrpc: '2.0',
          method: 'ui/notifications/host-context-changed',
          params: { 'cindy/host-controls': { fullscreenButton: true } },
        },
      },
      {
        seq: 2,
        message: {
          jsonrpc: '2.0',
          method: 'ui/notifications/tool-result',
          params: { content: [{ type: 'text', text: 'Sunny 18°C' }] },
        },
      },
    ];

    await act(async () => {
      dispatchFromSandbox(iframe!, { type: 'cindy:sandbox-proxy-ready', swReady: false });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ops.some((op) => op.op === 'open' && op.clientId === 'msg-1')).toBe(true);
    expect(postSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'cindy:sandbox-render', mode: 'srcdoc' }),
      TEST_SANDBOX_ORIGIN,
    );

    await act(async () => {
      dispatchFromSandbox(iframe!, {
        type: 'cindy:sandbox-rpc',
        message: { jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} },
      });
      dispatchFromSandbox(iframe!, {
        type: 'cindy:sandbox-rpc',
        message: { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 260 } },
      });
      await Promise.resolve();
    });

    const frameHost = host.querySelector('.nara-mcp-app-frame-host') as HTMLDivElement;
    expect(frameHost.style.height).toBe('260px');

    const fullscreenBtn = host.querySelector(
      `button[aria-label="${en['thread.mcpApp.fullscreen']}"]`,
    ) as HTMLButtonElement | null;
    expect(fullscreenBtn).not.toBeNull();

    await act(async () => {
      fullscreenBtn!.click();
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(ops.some((op) => op.op === 'display-mode' && op.mode === 'fullscreen')).toBe(true);
    expect(host.querySelector('dialog.is-fullscreen')).not.toBeNull();

    await act(async () => {
      dispatchFromSandbox(iframe!, {
        type: 'cindy:sandbox-rpc',
        message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-escape', params: {} },
      });
      await Promise.resolve();
    });
    expect(host.querySelector('dialog.is-fullscreen')).toBeNull();
  });

  it('enforces shared-task read-only mode and handles offline-to-online recovery', async () => {
    const transport: McpAppTransportPort = {
      peerSupportsViewPackage: vi.fn(async () => false),
      subscribeEvents: vi.fn(() => () => undefined),
      mcpAppsInvoke: vi.fn(async () => ({
        viewId: 'view-online',
        html: '<div>ok</div>',
        csp: "default-src 'none'",
        prefersBorder: true,
      })),
    };

    renderCard({
      app: { title: 'Board', text: '3 tasks' },
      executorId: sharedTaskHostPeer('task-1', 'dev-1'),
      executorOnline: true,
      sessionId: 'sess-1',
      clientId: 'msg-1',
      transport,
    });
    expect(host.querySelector('iframe')).toBeNull();
    expect(host.textContent).toContain(en['thread.mcpApp.sharedTaskReadOnly']);
    expect(host.textContent).toContain('3 tasks');

    renderCard({
      app: { title: 'Board', text: '3 tasks' },
      executorId: 'dev-1',
      executorOnline: false,
      sessionId: 'sess-1',
      clientId: 'msg-1',
      transport,
    });
    expect(host.querySelector('iframe')).toBeNull();
    expect(host.textContent).toContain(en['thread.mcpApp.sessionOffline']);
    expect(host.textContent).toContain('3 tasks');

    renderCard({
      app: { title: 'Board', text: '3 tasks' },
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-1',
      clientId: 'msg-1',
      transport,
    });
    expect(host.querySelector('iframe.nara-mcp-app-frame')).not.toBeNull();
  });

  it('recovers after link-closed on link-accept and shows localized error fallbacks with text preserved', async () => {
    let shouldFail: string | null = 'MCP_APP_FILES_LOCAL_ONLY';
    const transport: McpAppTransportPort = {
      peerSupportsViewPackage: vi.fn(async () => false),
      subscribeEvents: vi.fn(() => () => undefined),
      mcpAppsInvoke: vi.fn(async (_dev, _sid, op) => {
        if (op.op === 'open' && shouldFail) throw new Error(shouldFail);
        if (op.op === 'open') {
          return {
            viewId: 'view-2',
            html: '<div>Live</div>',
            csp: "default-src 'none'",
            prefersBorder: true,
          };
        }
        return [];
      }),
    };

    renderCard({
      app: { title: 'Files', text: 'Fallback summary' },
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-1',
      clientId: 'msg-2',
      transport,
    });
    const iframe = host.querySelector('iframe.nara-mcp-app-frame') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: vi.fn() },
      configurable: true,
    });

    await act(async () => {
      dispatchFromSandbox(iframe, { type: 'cindy:sandbox-proxy-ready', swReady: false });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      en['thread.mcpApp.filesOnExecutionComputer'],
    );
    expect(host.querySelector('.nara-mcp-app-text')?.textContent).toBe('Fallback summary');
    expect(host.querySelector(`button[aria-label="${en['thread.mcpApp.retry']}"]`)).toBeNull();

    shouldFail = null;
    renderCard({
      app: { title: 'Files', text: 'Fallback summary' },
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-1',
      clientId: 'msg-3',
      transport,
    });
    const iframe2 = host.querySelector('iframe.nara-mcp-app-frame') as HTMLIFrameElement;
    Object.defineProperty(iframe2, 'contentWindow', {
      value: { postMessage: vi.fn() },
      configurable: true,
    });
    await act(async () => {
      dispatchFromSandbox(iframe2, { type: 'cindy:sandbox-proxy-ready', swReady: false });
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      observeMcpAppRuntimeEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
      await Promise.resolve();
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(en['thread.mcpApp.loadFailed']);

    await act(async () => {
      observeMcpAppRuntimeEvent({ type: 'link-accept', data: { deviceId: 'dev-1' } });
      await Promise.resolve();
    });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('iframe.nara-mcp-app-frame')).not.toBeNull();

    const iframe3 = host.querySelector('iframe.nara-mcp-app-frame') as HTMLIFrameElement;
    Object.defineProperty(iframe3, 'contentWindow', {
      value: { postMessage: vi.fn() },
      configurable: true,
    });
    await act(async () => {
      dispatchFromSandbox(iframe3, { type: 'cindy:sandbox-proxy-ready', swReady: false });
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      observeMcpAppRuntimeEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
      observeMcpAppRuntimeEvent({ type: 'link-accept', data: { deviceId: 'dev-1' } });
      await Promise.resolve();
    });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('iframe.nara-mcp-app-frame')).not.toBeNull();
  });

  it('opens pageSession via open-session without clientId and handles MCP_APP_SESSION_UNAVAILABLE', async () => {
    const ops: Array<Record<string, unknown>> = [];
    let failUnavailable = false;
    const onPageReady = vi.fn();
    const transport: McpAppTransportPort = {
      peerSupportsViewPackage: vi.fn(async () => false),
      subscribeEvents: vi.fn(() => () => undefined),
      mcpAppsInvoke: vi.fn(async (_dev, _sid, op) => {
        ops.push(op);
        if (op.op === 'open-session') {
          if (failUnavailable) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
          return {
            viewId: 'page-1',
            html: '<div>Page</div>',
            csp: "default-src 'none'",
            prefersBorder: false,
            readyWhen: 'document-load',
          };
        }
        return [];
      }),
    };

    renderCard({
      pageSession: true,
      title: 'Release Radar',
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-page',
      clientId: 'session-page',
      onPageReady,
      transport,
    });
    const iframe = host.querySelector('iframe.nara-mcp-app-frame') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: vi.fn() },
      configurable: true,
    });

    await act(async () => {
      dispatchFromSandbox(iframe, { type: 'cindy:sandbox-proxy-ready', swReady: false });
      await Promise.resolve();
      await Promise.resolve();
    });

    const openOp = ops.find((op) => op.op === 'open-session');
    expect(openOp).toBeDefined();
    expect('clientId' in openOp!).toBe(false);

    await act(async () => {
      dispatchFromSandbox(iframe, {
        type: 'cindy:sandbox-rpc',
        message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-loaded' },
      });
      await Promise.resolve();
    });
    expect(onPageReady).toHaveBeenCalledWith(true);

    failUnavailable = true;
    renderCard({
      pageSession: true,
      title: 'Release Radar',
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-page-2',
      clientId: 'session-page',
      transport,
    });
    const iframe2 = host.querySelector('iframe.nara-mcp-app-frame') as HTMLIFrameElement;
    Object.defineProperty(iframe2, 'contentWindow', {
      value: { postMessage: vi.fn() },
      configurable: true,
    });
    await act(async () => {
      dispatchFromSandbox(iframe2, { type: 'cindy:sandbox-proxy-ready', swReady: false });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      en['thread.mcpApp.sessionUnavailable'],
    );
  });

  it('cancels superseded in-flight open on unmount without throwing', async () => {
    let resolveOpen!: (value: unknown) => void;
    const ops: Array<Record<string, unknown>> = [];
    const transport: McpAppTransportPort = {
      peerSupportsViewPackage: vi.fn(async () => false),
      subscribeEvents: vi.fn(() => () => undefined),
      mcpAppsInvoke: vi.fn(async (_dev, _sid, op) => {
        ops.push(op);
        if (op.op === 'open') {
          return new Promise((resolve) => {
            resolveOpen = resolve;
          });
        }
        return {};
      }),
    };

    renderCard({
      app: { title: 'Slow', text: 'Wait' },
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-1',
      clientId: 'msg-slow',
      transport,
    });
    const iframe = host.querySelector('iframe.nara-mcp-app-frame') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: vi.fn() },
      configurable: true,
    });
    await act(async () => {
      dispatchFromSandbox(iframe, { type: 'cindy:sandbox-proxy-ready', swReady: false });
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      root.render(<div />);
      await Promise.resolve();
    });
    expect(ops.some((op) => op.op === 'cancel-open')).toBe(true);

    await act(async () => {
      resolveOpen({
        viewId: 'late-view',
        html: '<div>late</div>',
        csp: "default-src 'none'",
        prefersBorder: true,
      });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(ops.some((op) => op.op === 'teardown' && op.viewId === 'late-view')).toBe(true);
  });

  it('keeps the live view mounted across result updates, survives same-account auth refresh, and exits fullscreen when inactive', async () => {
    const authUserA = {
      authenticated: true,
      region: 'global' as const,
      user: { id: 'user-a', name: 'Alice' },
    };
    const authUserB = {
      authenticated: true,
      region: 'global' as const,
      user: { id: 'user-b', name: 'Bob' },
    };
    syncMcpAppAuthState(authUserA);

    let openCount = 0;
    let pollEvents: Array<Record<string, unknown>> = [];
    const transport: McpAppTransportPort = {
      peerSupportsViewPackage: vi.fn(async () => false),
      subscribeEvents: vi.fn(() => () => undefined),
      mcpAppsInvoke: vi.fn(async (_dev, _sid, op) => {
        if (op.op === 'open') {
          openCount += 1;
          return {
            viewId: `view-${openCount}`,
            html: '<div>Weather</div>',
            csp: "default-src 'none'",
            prefersBorder: true,
          };
        }
        if (op.op === 'poll') {
          const out = pollEvents;
          pollEvents = [];
          return out;
        }
        if (op.op === 'display-mode') {
          pollEvents.push({
            seq: 2,
            message: {
              jsonrpc: '2.0',
              method: 'ui/notifications/host-context-changed',
              params: { displayMode: op.mode },
            },
          });
          return {};
        }
        return {};
      }),
    };

    renderCard({
      app: { title: 'Weather', text: 'Pending', plugin: { name: 'Weather' } },
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-1',
      clientId: 'msg-stable',
      visible: true,
      transport,
    });
    const iframe = host.querySelector('iframe.nara-mcp-app-frame') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: vi.fn() },
      configurable: true,
    });
    pollEvents = [
      {
        seq: 1,
        message: {
          jsonrpc: '2.0',
          method: 'ui/notifications/host-context-changed',
          params: { 'cindy/host-controls': { fullscreenButton: true } },
        },
      },
    ];
    await act(async () => {
      dispatchFromSandbox(iframe, { type: 'cindy:sandbox-proxy-ready', swReady: false });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(openCount).toBe(1);

    renderCard({
      app: { title: 'Weather Updated', text: 'Sunny 20°C', plugin: { name: 'Weather' } },
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-1',
      clientId: 'msg-stable',
      visible: true,
      transport,
    });
    expect(openCount).toBe(1);
    expect(host.querySelector('iframe.nara-mcp-app-frame')).toBe(iframe);
    expect(iframe.title).toBe('Weather');

    await act(async () => {
      observeMcpAppRuntimeEvent({ type: 'auth', data: authUserA });
      await Promise.resolve();
    });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('iframe.nara-mcp-app-frame')).toBe(iframe);

    await act(async () => {
      dispatchFromSandbox(iframe, { type: 'cindy:sandbox-guest-loaded' });
      dispatchFromSandbox(iframe, {
        type: 'cindy:sandbox-rpc',
        message: { jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} },
      });
      await new Promise((r) => setTimeout(r, 200));
    });
    const fsBtn = host.querySelector(
      `button[aria-label="${en['thread.mcpApp.fullscreen']}"]`,
    ) as HTMLButtonElement;
    await act(async () => {
      fsBtn.click();
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(host.querySelector('dialog.is-fullscreen')).not.toBeNull();

    renderCard({
      app: { title: 'Weather Updated', text: 'Sunny 20°C', plugin: { name: 'Weather' } },
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-1',
      clientId: 'msg-stable',
      visible: false,
      transport,
    });
    expect(host.querySelector('dialog.is-fullscreen')).toBeNull();

    renderCard({
      app: { title: 'Weather Updated', text: 'Sunny 20°C', plugin: { name: 'Weather' } },
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-1',
      clientId: 'msg-stable',
      visible: true,
      transport,
    });
    const iframeAfter = host.querySelector('iframe.nara-mcp-app-frame') as HTMLIFrameElement;
    Object.defineProperty(iframeAfter, 'contentWindow', {
      value: { postMessage: vi.fn() },
      configurable: true,
    });
    await act(async () => {
      dispatchFromSandbox(iframeAfter, { type: 'cindy:sandbox-proxy-ready', swReady: false });
      await Promise.resolve();
    });
    await act(async () => {
      observeMcpAppRuntimeEvent({ type: 'auth', data: authUserB });
      await Promise.resolve();
    });
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('auto-exits fullscreen on pending interaction, waits for document-load readiness, reports resize, and preserves iframe during teardown', async () => {
    let pollEvents: Array<Record<string, unknown>> = [];
    const postSpy = vi.fn();
    const ops: Array<Record<string, unknown>> = [];
    const transport: McpAppTransportPort = {
      peerSupportsViewPackage: vi.fn(async () => false),
      subscribeEvents: vi.fn(() => () => undefined),
      mcpAppsInvoke: vi.fn(async (_dev, _sid, op) => {
        ops.push(op);
        if (op.op === 'open' || op.op === 'open-session') {
          return {
            viewId: op.op === 'open-session' ? 'page-docload' : 'card-teardown',
            html: '<div>Live</div>',
            csp: "default-src 'none'",
            prefersBorder: true,
            ...(op.op === 'open-session' ? { readyWhen: 'document-load' } : {}),
          };
        }
        if (op.op === 'poll') {
          const out = pollEvents;
          pollEvents = [];
          return out;
        }
        if (op.op === 'display-mode') {
          pollEvents.push({
            seq: 2,
            message: {
              jsonrpc: '2.0',
              method: 'ui/notifications/host-context-changed',
              params: { displayMode: op.mode },
            },
          });
          return {};
        }
        return {};
      }),
    };

    const onPageReady = vi.fn();
    renderCard({
      pageSession: true,
      title: 'Docs',
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-docload',
      clientId: 'session-page',
      onPageReady,
      transport,
    });
    const pageIframe = host.querySelector('iframe.nara-mcp-app-frame') as HTMLIFrameElement;
    Object.defineProperty(pageIframe, 'contentWindow', {
      value: { postMessage: postSpy },
      configurable: true,
    });
    await act(async () => {
      dispatchFromSandbox(pageIframe, { type: 'cindy:sandbox-proxy-ready', swReady: false });
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      dispatchFromSandbox(pageIframe, {
        type: 'cindy:sandbox-rpc',
        message: { jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} },
      });
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(onPageReady).not.toHaveBeenCalledWith(true);

    await act(async () => {
      dispatchFromSandbox(pageIframe, {
        type: 'cindy:sandbox-rpc',
        message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-loaded' },
      });
      await Promise.resolve();
    });
    expect(onPageReady).toHaveBeenCalledWith(true);

    const onResized = vi.fn();
    const moveBeforeSpy = vi.fn((node: Node) => {
      document.body.appendChild(node);
    });
    Object.defineProperty(document.body, 'moveBefore', {
      value: moveBeforeSpy,
      configurable: true,
    });
    pollEvents = [
      {
        seq: 1,
        message: {
          jsonrpc: '2.0',
          method: 'ui/notifications/host-context-changed',
          params: { 'cindy/host-controls': { fullscreenButton: true } },
        },
      },
    ];
    act(() => {
      root.render(
        <I18nProvider>
          <MarkdownResizedContext.Provider value={onResized}>
            <McpAppCard
              app={{ title: 'Board', text: 'text' }}
              executorId="dev-1"
              executorOnline
              sessionId="sess-card"
              clientId="msg-card"
              hasPendingInteraction={false}
              transport={transport}
            />
          </MarkdownResizedContext.Provider>
        </I18nProvider>,
      );
    });
    const cardIframe = host.querySelector('iframe.nara-mcp-app-frame') as HTMLIFrameElement;
    const cardPostSpy = vi.fn();
    Object.defineProperty(cardIframe, 'contentWindow', {
      value: { postMessage: cardPostSpy },
      configurable: true,
    });
    const dialogEl = host.querySelector('dialog') as HTMLDialogElement;
    let fakeHeight = 320;
    Object.defineProperty(dialogEl, 'offsetHeight', {
      get: () => fakeHeight,
      configurable: true,
    });

    await act(async () => {
      dispatchFromSandbox(cardIframe, { type: 'cindy:sandbox-proxy-ready', swReady: false });
      await new Promise((r) => setTimeout(r, 20));
    });
    fakeHeight = 340;
    await act(async () => {
      dispatchFromSandbox(cardIframe, { type: 'cindy:sandbox-guest-loaded' });
      dispatchFromSandbox(cardIframe, {
        type: 'cindy:sandbox-rpc',
        message: { jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} },
      });
      dispatchFromSandbox(cardIframe, {
        type: 'cindy:sandbox-rpc',
        message: { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 340 } },
      });
      await new Promise((r) => setTimeout(r, 200));
    });
    fakeHeight = 480;
    await act(async () => {
      dispatchFromSandbox(cardIframe, {
        type: 'cindy:sandbox-rpc',
        message: { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 480 } },
      });
      await Promise.resolve();
    });
    expect(onResized).toHaveBeenLastCalledWith(dialogEl, 140);

    const fsBtn = host.querySelector(
      `button[aria-label="${en['thread.mcpApp.fullscreen']}"]`,
    ) as HTMLButtonElement;
    await act(async () => {
      fsBtn.click();
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(host.querySelector('dialog.is-fullscreen')).not.toBeNull();
    const slot = host.querySelector('.nara-mcp-app-slot') as HTMLDivElement | null;
    expect(slot?.style.minHeight).toBe('480px');

    act(() => {
      root.render(
        <I18nProvider>
          <MarkdownResizedContext.Provider value={onResized}>
            <McpAppCard
              app={{ title: 'Board', text: 'text' }}
              executorId="dev-1"
              executorOnline
              sessionId="sess-card"
              clientId="msg-card"
              hasPendingInteraction
              transport={transport}
            />
          </MarkdownResizedContext.Provider>
        </I18nProvider>,
      );
    });
    expect(host.querySelector('dialog.is-fullscreen')).toBeNull();

    act(() => {
      root.render(<div />);
    });
    expect(moveBeforeSpy).toHaveBeenCalledWith(cardIframe, null);
    expect(cardPostSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'cindy:sandbox-rpc',
        message: expect.objectContaining({ method: 'ui/resource-teardown' }),
      }),
      TEST_SANDBOX_ORIGIN,
    );
    delete (document.body as { moveBefore?: unknown }).moveBefore;
  });

  it('skips cancel-open before sandbox ready, respects surfaceCovered on page readiness, and hides reload during view-limit wait', async () => {
    const ops: Array<Record<string, unknown>> = [];
    let openCalls = 0;
    const transport: McpAppTransportPort = {
      peerSupportsViewPackage: vi.fn(async () => false),
      subscribeEvents: vi.fn(() => () => undefined),
      mcpAppsInvoke: vi.fn(async (_dev, _sid, op) => {
        ops.push(op);
        if (op.op === 'open') {
          openCalls += 1;
          if (openCalls === 1) throw new Error('MCP_APP_VIEW_LIMIT');
          return {
            viewId: 'view-after-wait',
            html: '<div>Ready</div>',
            csp: "default-src 'none'",
            prefersBorder: true,
          };
        }
        if (op.op === 'open-session') {
          return {
            viewId: 'page-covered',
            html: '<div>Page</div>',
            csp: "default-src 'none'",
            prefersBorder: false,
            readyWhen: 'document-load',
          };
        }
        return [];
      }),
    };

    renderCard({
      app: { title: 'Early Unmount', text: 'text' },
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-early',
      clientId: 'msg-early',
      transport,
    });
    act(() => {
      root.render(<div />);
    });
    expect(ops.some((op) => op.op === 'cancel-open')).toBe(false);

    const onPageReady = vi.fn();
    renderCard({
      pageSession: true,
      title: 'Covered Page',
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-cov',
      clientId: 'session-page',
      surfaceCovered: true,
      onPageReady,
      transport,
    });
    const covIframe = host.querySelector('iframe.nara-mcp-app-frame') as HTMLIFrameElement;
    Object.defineProperty(covIframe, 'contentWindow', {
      value: { postMessage: vi.fn() },
      configurable: true,
    });
    await act(async () => {
      dispatchFromSandbox(covIframe, { type: 'cindy:sandbox-proxy-ready', swReady: false });
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      dispatchFromSandbox(covIframe, {
        type: 'cindy:sandbox-rpc',
        message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-loaded' },
      });
      await Promise.resolve();
    });
    expect(onPageReady).not.toHaveBeenCalledWith(true);

    renderCard({
      pageSession: true,
      title: 'Covered Page',
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-cov',
      clientId: 'session-page',
      surfaceCovered: false,
      onPageReady,
      transport,
    });
    expect(onPageReady).toHaveBeenCalledWith(true);

    renderCard({
      app: { title: 'Waiting Card', text: 'Wait text' },
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-wait',
      clientId: 'msg-wait',
      transport,
    });
    const waitIframe = host.querySelector('iframe.nara-mcp-app-frame') as HTMLIFrameElement;
    Object.defineProperty(waitIframe, 'contentWindow', {
      value: { postMessage: vi.fn() },
      configurable: true,
    });
    await act(async () => {
      dispatchFromSandbox(waitIframe, { type: 'cindy:sandbox-proxy-ready', swReady: false });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(en['thread.mcpApp.viewLimit']);
    expect(host.querySelector(`button[aria-label="${en['thread.mcpApp.retry']}"]`)).toBeNull();
  });

  it('forwards live theme context on theme toggle and delivers ui/resource-teardown in-place without moveBefore', async () => {
    const postSpy = vi.fn();
    let teardownConnected = false;
    const transport: McpAppTransportPort = {
      peerSupportsViewPackage: vi.fn(async () => false),
      subscribeEvents: vi.fn(() => () => undefined),
      mcpAppsInvoke: vi.fn(async (_dev, _sid, op) => {
        if (op.op === 'open') {
          return {
            viewId: 'view-theme-inplace',
            html: '<div>Static</div>',
            csp: "default-src 'none'",
            prefersBorder: true,
          };
        }
        return [];
      }),
    };

    delete (document.body as { moveBefore?: unknown }).moveBefore;
    document.documentElement.dataset.theme = 'light';

    renderCard({
      app: { title: 'Theme Card', text: 'text' },
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-theme',
      clientId: 'msg-theme',
      visible: true,
      transport,
    });
    const iframe = host.querySelector('iframe.nara-mcp-app-frame') as HTMLIFrameElement;
    postSpy.mockImplementation((payload: { type?: string; message?: { method?: string } }) => {
      if (payload?.type === 'cindy:sandbox-rpc' && payload.message?.method === 'ui/resource-teardown') {
        teardownConnected = iframe.isConnected;
      }
    });
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: postSpy },
      configurable: true,
    });

    await act(async () => {
      dispatchFromSandbox(iframe, { type: 'cindy:sandbox-proxy-ready', swReady: false });
      await new Promise((r) => setTimeout(r, 240));
    });
    const frameHost = host.querySelector('.nara-mcp-app-frame-host') as HTMLDivElement;
    expect(frameHost.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      dispatchFromSandbox(iframe, { type: 'cindy:sandbox-guest-loaded' });
      await new Promise((r) => setTimeout(r, 240));
    });
    expect(frameHost.getAttribute('aria-busy')).toBeNull();

    await act(async () => {
      document.documentElement.dataset.theme = 'dark';
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(postSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'cindy:sandbox-color-scheme',
        scheme: 'dark',
        themeContext: expect.objectContaining({
          theme: 'dark',
          styles: expect.objectContaining({ variables: expect.any(Object) }),
        }),
      }),
      TEST_SANDBOX_ORIGIN,
    );

    renderCard({
      app: { title: 'Theme Card', text: 'text' },
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-theme',
      clientId: 'msg-theme',
      visible: false,
      transport,
    });
    expect(teardownConnected).toBe(true);
    delete document.documentElement.dataset.theme;
  });

  it('renders a view-package-v1 plugin-page session as opaque srcdoc without Service Worker', async () => {
    const pkg = buildDemoTarGzipPackage([
      {
        name: 'index.html',
        content:
          '<!doctype html><html><head><link rel="stylesheet" href="./s.css"></head><body><script type="module" src="./a.js"></script></body></html>',
      },
      { name: 's.css', content: 'body { margin: 0; }' },
      { name: 'a.js', content: 'console.log("packaged");' },
    ]);
    const ticket = '22222222-3333-4444-8555-666666666666';
    const postSpy = vi.fn();
    const transport: McpAppTransportPort = {
      peerSupportsViewPackage: vi.fn(async () => true),
      subscribeEvents: vi.fn(() => () => undefined),
      mcpAppsInvoke: vi.fn(async (_dev, _sid, op) => {
        if (op.op === 'open-session') {
          expect(op.viewPackage).toBe(1);
          return {
            viewId: 'pkg-page-1',
            html: '',
            csp: "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none'",
            prefersBorder: false,
            viewPackage: {
              format: 'tar+gzip',
              ticket,
              entry: 'index.html',
              size: pkg.bytes.length,
              sha256: pkg.sha256,
              installSha256: pkg.sha256,
            },
          };
        }
        if (op.op === 'package-read') {
          let bin = '';
          for (let i = 0; i < pkg.bytes.length; i += 1) bin += String.fromCharCode(pkg.bytes[i]!);
          return { offset: 0, data: btoa(bin) };
        }
        if (op.op === 'package-ready') {
          return { ok: true };
        }
        return [];
      }),
    };

    renderCard({
      pageSession: true,
      title: 'Packaged Page',
      executorId: 'dev-1',
      executorOnline: true,
      sessionId: 'sess-pkg-opaque',
      clientId: 'session-page',
      transport,
    });
    const iframe = host.querySelector('iframe.nara-mcp-app-frame') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: postSpy },
      configurable: true,
    });

    await act(async () => {
      dispatchFromSandbox(iframe, { type: 'cindy:sandbox-proxy-ready' });
      await new Promise((r) => setTimeout(r, 40));
    });

    const renderCall = postSpy.mock.calls.find(
      (call) => (call[0] as { type?: string } | undefined)?.type === 'cindy:sandbox-render',
    );
    expect(renderCall).toBeDefined();
    const payload = renderCall![0] as { mode?: string; html?: string };
    expect(payload.mode).toBe('srcdoc');
    expect(payload.html).toContain('<style>body { margin: 0; }</style>');
    expect(payload.html).toContain('<script type="importmap">');
    expect(payload.html).toContain("connect-src 'none'");
  });
});
