// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { PluginPageDocument } from '@cindy/device-link';
import { mountPluginSandbox, normalizePluginExternalUrl } from './pluginSandboxFrame';
import {
  PLUGIN_PAGE_SANDBOX_CSP,
  PLUGIN_SANDBOX_CSP,
  preparePluginPageSrcdoc,
  preparePluginSettingsSrcdoc,
} from './pluginSandboxHtml';
import type { PluginSettingsDocument } from './pluginSettingsClient';
import { readPluginSandboxTheme } from './pluginTheme';

describe('pluginSandboxHtml & URL guard', () => {
  it('prepares plugin page srcdoc with strict CSP, stripped head directives, and normalized cindy-ghost assets', () => {
    const encoder = new TextEncoder();
    const doc: PluginPageDocument = {
      pageId: 'page-1',
      pluginId: 'cindy-github',
      title: 'GitHub',
      surface: 'mainView',
      entry: 'pages/index.html',
      channels: ['updates'],
      files: [
        { path: 'pages/index.html', mime: 'text/html', size: 10 },
        { path: 'pages/app.css', mime: 'text/css', size: 10 },
        { path: 'pages/app.js', mime: 'text/javascript', size: 10 },
      ],
    };
    const rawHtml = [
      '<!doctype html><html><head>',
      '<base href="https://evil.example.com/">',
      '<meta http-equiv="Content-Security-Policy" content="default-src *">',
      '<link rel="stylesheet" href="cindy-ghost://cindy-github/pages/app.css">',
      '</head><body>',
      '<script type="module" src="cindy-ghost://cindy-github/pages/app.js"></script>',
      '</body></html>',
    ].join('');

    const html = preparePluginPageSrcdoc(
      doc,
      {
        entryHtml: rawHtml,
        files: new Map<string, Uint8Array>([
          ['pages/index.html', encoder.encode(rawHtml)],
          ['pages/app.css', encoder.encode('.gh{color:var(--text-primary)}')],
          ['pages/app.js', encoder.encode('window.cindyMobile.setNavigation(false, "GitHub");')],
        ]),
        mimeByFile: new Map<string, string>([
          ['pages/index.html', 'text/html'],
          ['pages/app.css', 'text/css'],
          ['pages/app.js', 'text/javascript'],
        ]),
        base64ByPath: {
          'pages/app.css': { mime: 'text/css', base64: 'Lmdoe2NvbG9yOnZhcigtLXRleHQtcHJpbWFyeSl9' },
          'pages/app.js': { mime: 'text/javascript', base64: 'Y29uc29sZS5sb2coMSk=' },
        },
      },
      readPluginSandboxTheme(),
    );

    expect(html.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(html).toContain(PLUGIN_PAGE_SANDBOX_CSP);
    expect(html).toContain('media-src data: blob:');
    expect(html).toContain('img[src],video[src],audio[src],source[src]');
    expect(html).toContain('"pages/app.css"');
    expect(html).toContain('"pages/app.js"');
    expect(html).not.toContain('evil.example.com');
    expect(html).not.toContain("default-src *");
    expect(html).toContain('<style>.gh{color:var(--text-primary)}</style>');
    expect(html).toContain('<script type="importmap">');
    expect(html).toContain('data-cindy-plugin-page');
    const pageBoot = /<script data-cindy-plugin-page>([\s\S]*?)<\/script>/.exec(html);
    expect(pageBoot?.[1]).toBeTruthy();
    expect(pageBoot?.[1]).toContain('let active=false;');
    expect(pageBoot?.[1]).toContain("document.documentElement.dataset.mobile='true';");
    expect(pageBoot?.[1]).toContain('flushRenderedUnread');
    expect(() => new Function(pageBoot![1]!)).not.toThrow();

    const namespacedHtml = preparePluginPageSrcdoc(
      { ...doc, pluginId: '_ns__acme__canvas' },
      {
        entryHtml:
          '<!doctype html><html><head><link rel="stylesheet" href="cindy-ghost://canvas/pages/app.css"></head><body></body></html>',
        files: new Map<string, Uint8Array>([
          [
            'pages/index.html',
            encoder.encode(
              '<!doctype html><html><head><link rel="stylesheet" href="cindy-ghost://canvas/pages/app.css"></head><body></body></html>',
            ),
          ],
          ['pages/app.css', encoder.encode('.canvas{display:block}')],
        ]),
        mimeByFile: new Map<string, string>([
          ['pages/index.html', 'text/html'],
          ['pages/app.css', 'text/css'],
        ]),
        base64ByPath: {},
      },
      readPluginSandboxTheme(),
      { manifestId: 'canvas' },
    );
    expect(namespacedHtml).toContain('<style>.canvas{display:block}</style>');
    expect(namespacedHtml).toContain('"allowedHosts":["_ns__acme__canvas","canvas"]');
  });

  it('prepares plugin settings srcdoc with strict CSP, stripped directives, and hardened bootstrap', () => {
    const encoder = new TextEncoder();
    const doc: PluginSettingsDocument = {
      pageId: 'set-1',
      pluginId: 'cindy-feishu',
      manifestId: 'cindy-feishu',
      name: 'Feishu',
      entry: 'settings/index.html',
      files: [{ path: 'settings/index.html', mime: 'text/html', size: 10 }],
    };
    const rawHtml =
      '<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://evil.example"></head><body><form><input type="password" name="token"></form></body></html>';

    const html = preparePluginSettingsSrcdoc(
      doc,
      {
        entryHtml: rawHtml,
        files: new Map<string, Uint8Array>([['settings/index.html', encoder.encode(rawHtml)]]),
        mimeByFile: new Map<string, string>([['settings/index.html', 'text/html']]),
        base64ByPath: {},
      },
      readPluginSandboxTheme(),
    );

    expect(html.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(html).toContain(PLUGIN_SANDBOX_CSP);
    expect(html).not.toContain('http-equiv="refresh"');
    expect(html).toContain('data-cindy-plugin-settings');
    expect(html).toContain('Credential values cannot use BroadcastChannel');
    const settingsBoot = /<script data-cindy-plugin-settings>([\s\S]*?)<\/script>/.exec(html);
    expect(settingsBoot?.[1]).toBeTruthy();
    expect(() => new Function(settingsBoot![1]!)).not.toThrow();
  });

  it('inlines main.js and nested ui/main.js plugin scripts for both pages and settings', () => {
    const encoder = new TextEncoder();
    const pageHtml = [
      '<!doctype html><html><head></head><body>',
      '<script src="./main.js"></script>',
      '<script type="module" src="./ui/main.js"></script>',
      '</body></html>',
    ].join('');
    const pageDoc: PluginPageDocument = {
      pageId: 'page-main-js',
      pluginId: 'cindy-mainjs',
      title: 'MainJS',
      surface: 'mainView',
      entry: 'index.html',
      channels: [],
      files: [
        { path: 'index.html', mime: 'text/html', size: pageHtml.length },
        { path: 'main.js', mime: 'text/javascript', size: 17 },
        { path: 'ui/main.js', mime: 'text/javascript', size: 18 },
      ],
    };
    const outPage = preparePluginPageSrcdoc(
      pageDoc,
      {
        entryHtml: pageHtml,
        files: new Map<string, Uint8Array>([
          ['index.html', encoder.encode(pageHtml)],
          ['main.js', encoder.encode('window.__m1 = 1;\n')],
          ['ui/main.js', encoder.encode('export const m = 2;')],
        ]),
        mimeByFile: new Map<string, string>([
          ['index.html', 'text/html'],
          ['main.js', 'text/javascript'],
          ['ui/main.js', 'text/javascript'],
        ]),
        base64ByPath: {},
      },
      readPluginSandboxTheme(),
    );
    expect(outPage).not.toContain('src="./main.js"');
    expect(outPage).toContain('src="data:text/javascript;base64,');
    expect(outPage).not.toContain('src="./ui/main.js"');
    expect(outPage).toContain('/ui/main.js');

    const settingsHtml = '<!doctype html><html><body><script src="./main.js"></script></body></html>';
    const settingsDoc: PluginSettingsDocument = {
      pageId: 'settings-main-js',
      pluginId: 'cindy-mainjs',
      manifestId: 'cindy-mainjs',
      entry: 'settings/index.html',
      files: [
        { path: 'settings/index.html', mime: 'text/html', size: settingsHtml.length },
        { path: 'settings/main.js', mime: 'text/javascript', size: 17 },
      ],
    };
    const outSettings = preparePluginSettingsSrcdoc(
      settingsDoc,
      {
        entryHtml: settingsHtml,
        files: new Map<string, Uint8Array>([
          ['settings/index.html', encoder.encode(settingsHtml)],
          ['settings/main.js', encoder.encode('window.__s1 = 1;\n')],
        ]),
        mimeByFile: new Map<string, string>([
          ['settings/index.html', 'text/html'],
          ['settings/main.js', 'text/javascript'],
        ]),
        base64ByPath: {},
      },
      readPluginSandboxTheme(),
    );
    expect(outSettings).not.toContain('src="./main.js"');
    expect(outSettings).toContain('src="data:text/javascript;base64,');
  });

  it('isolates throwing BroadcastChannel handlers and still advances events-ack', () => {
    const encoder = new TextEncoder();
    const rawHtml = '<!doctype html><html><head></head><body></body></html>';
    const doc: PluginPageDocument = {
      pageId: 'page-ev-1',
      pluginId: 'cindy-github',
      title: 'GitHub',
      surface: 'panel',
      entry: 'index.html',
      channels: ['updates'],
      files: [{ path: 'index.html', mime: 'text/html', size: rawHtml.length }],
    };
    const html = preparePluginPageSrcdoc(
      doc,
      {
        entryHtml: rawHtml,
        files: new Map<string, Uint8Array>([['index.html', encoder.encode(rawHtml)]]),
        mimeByFile: new Map<string, string>([['index.html', 'text/html']]),
        base64ByPath: {},
      },
      readPluginSandboxTheme(),
    );
    const bootMatch = /<script data-cindy-plugin-page>([\s\S]*?)<\/script>/.exec(html);
    expect(bootMatch?.[1]).toBeTruthy();

    const posted: unknown[] = [];
    const messageListeners: Array<(ev: MessageEvent) => void> = [];
    const fakeParent = {
      postMessage: (data: unknown) => {
        posted.push(data);
      },
    };
    const fakeWindow: Record<string, unknown> = {
      parent: fakeParent,
      addEventListener: (type: string, fn: (ev: MessageEvent) => void) => {
        if (type === 'message') messageListeners.push(fn);
      },
      dispatchEvent: () => true,
      fetch: globalThis.fetch,
      open: () => null,
      scrollTo: () => undefined,
    };
    const fakeDoc = {
      readyState: 'complete',
      documentElement: {
        classList: { toggle: () => undefined },
        dataset: {} as Record<string, string>,
        style: { setProperty: () => undefined, colorScheme: '' },
      },
      addEventListener: () => undefined,
      querySelectorAll: () => [],
    };
    const runBoot = new Function(
      'window',
      'document',
      'MutationObserver',
      bootMatch![1]!,
    );
    runBoot(fakeWindow, fakeDoc, undefined);

    const BC = fakeWindow.BroadcastChannel as new (name: string) => {
      onmessage: ((ev: MessageEvent) => void) | null;
      addEventListener: (type: string, listener: (ev: MessageEvent) => void) => void;
    };
    const seen: unknown[] = [];
    const ch1 = new BC('updates');
    ch1.onmessage = (ev) => {
      seen.push(['ch1', ev.data]);
      if (ev.data === 'boom') throw new Error('listener exploded');
    };
    const ch2 = new BC('updates');
    ch2.onmessage = (ev) => {
      seen.push(['ch2', ev.data]);
    };

    const handler = messageListeners[0]!;
    expect(() =>
      handler({
        source: fakeParent,
        data: {
          jsonrpc: '2.0',
          method: 'cindy/plugin-bridge',
          params: {
            type: 'events',
            deliveryId: 1,
            events: [
              { sequence: 1, channel: 'updates', data: 'boom' },
              { sequence: 2, channel: 'updates', data: 'after' },
            ],
          },
        },
      } as unknown as MessageEvent),
    ).not.toThrow();

    expect(seen).toEqual([
      ['ch1', 'boom'],
      ['ch2', 'boom'],
      ['ch1', 'after'],
      ['ch2', 'after'],
    ]);
    expect(posted).toContainEqual({
      jsonrpc: '2.0',
      method: 'cindy/plugin-bridge',
      params: { pageId: 'page-ev-1', type: 'events-ack', sequence: 2 },
    });
  });

  it('validates external URLs and blocks loopback, credentials, and unsafe schemes', () => {
    expect(normalizePluginExternalUrl('https://github.com/settings/apps')).toBe(
      'https://github.com/settings/apps',
    );
    expect(normalizePluginExternalUrl('http://example.com', { allowHttp: false })).toBeNull();
    expect(normalizePluginExternalUrl('http://example.com', { allowHttp: true })).toBe(
      'http://example.com/',
    );
    expect(normalizePluginExternalUrl('https://localhost:3000/cb')).toBeNull();
    expect(normalizePluginExternalUrl('http://localhost.:8080/', { allowHttp: true })).toBeNull();
    expect(normalizePluginExternalUrl('http://sub.localhost.:8080/', { allowHttp: true })).toBeNull();
    expect(normalizePluginExternalUrl('https://127.0.0.1:8080/cb')).toBeNull();
    expect(normalizePluginExternalUrl('http://127.0.0.2:3000/', { allowHttp: true })).toBeNull();
    expect(normalizePluginExternalUrl('http://127.255.255.254/', { allowHttp: true })).toBeNull();
    expect(normalizePluginExternalUrl('http://2130706433/', { allowHttp: true })).toBeNull();
    expect(normalizePluginExternalUrl('http://0x7f000001/', { allowHttp: true })).toBeNull();
    expect(normalizePluginExternalUrl('http://0.0.0.0:8080/', { allowHttp: true })).toBeNull();
    expect(normalizePluginExternalUrl('https://[::1]/cb')).toBeNull();
    expect(normalizePluginExternalUrl('http://[::1]:8080/', { allowHttp: true })).toBeNull();
    expect(normalizePluginExternalUrl('http://[::]:8080/', { allowHttp: true })).toBeNull();
    expect(normalizePluginExternalUrl('http://[::ffff:127.0.0.1]:8080/', { allowHttp: true })).toBeNull();
    expect(normalizePluginExternalUrl('http://[::ffff:7f00:1]:8080/', { allowHttp: true })).toBeNull();
    expect(normalizePluginExternalUrl('http://[::ffff:7fff:ffff]:8080/', { allowHttp: true })).toBeNull();
    expect(normalizePluginExternalUrl('http://[::ffff:0:0]:8080/', { allowHttp: true })).toBeNull();
    expect(normalizePluginExternalUrl('http://[::ffff:8000:1]:8080/', { allowHttp: true })).toBe(
      'http://[::ffff:8000:1]:8080/',
    );
    expect(normalizePluginExternalUrl('https://user:pass@github.com')).toBeNull();
    expect(normalizePluginExternalUrl('javascript:alert(1)')).toBeNull();
    expect(normalizePluginExternalUrl('data:text/html,<script>1</script>')).toBeNull();
  });

  it('reports boot and guest-readiness timeouts from mountPluginSandbox and cleans up timers on dispose', () => {
    vi.useFakeTimers();
    (globalThis as { __NARA_SANDBOX_ORIGIN__?: string }).__NARA_SANDBOX_ORIGIN__ =
      'https://sandbox.test';
    try {
      const iframe = document.createElement('iframe');
      document.body.appendChild(iframe);
      const onError = vi.fn();
      const ctrl = mountPluginSandbox({
        iframe,
        html: '<!doctype html><html></html>',
        colorScheme: 'light',
        bootTimeoutMs: 50,
        guestReadyTimeoutMs: 50,
        onMessage: vi.fn(),
        onError,
      });
      vi.advanceTimersByTime(60);
      expect(onError).toHaveBeenCalledWith('PLUGIN_SANDBOX_BOOT_TIMEOUT');
      const srcBeforeDispose = iframe.src;
      ctrl.dispose();
      expect(iframe.src).toBe(srcBeforeDispose);
      expect(iframe.src).not.toBe('about:blank');

      const onError2 = vi.fn();
      const ctrl2 = mountPluginSandbox({
        iframe,
        html: '<!doctype html><html></html>',
        colorScheme: 'light',
        bootTimeoutMs: 100,
        guestReadyTimeoutMs: 60,
        onMessage: vi.fn(),
        onError: onError2,
      });
      const fragment = new URL(iframe.src).hash.slice(1);
      const bridgeKey = new URLSearchParams(fragment).get('bridgeKey')!;
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://sandbox.test',
          source: iframe.contentWindow,
          data: { bridgeKey, type: 'cindy:sandbox-proxy-ready' },
        }),
      );
      vi.advanceTimersByTime(70);
      expect(onError2).toHaveBeenCalledWith('PLUGIN_SANDBOX_READY_TIMEOUT');
      ctrl2.dispose();

      const visDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState');
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      });
      const onError3 = vi.fn();
      const ctrl3 = mountPluginSandbox({
        iframe,
        html: '<!doctype html><html></html>',
        colorScheme: 'light',
        bootTimeoutMs: 50,
        guestReadyTimeoutMs: 50,
        onMessage: vi.fn(),
        onError: onError3,
      });
      vi.advanceTimersByTime(200);
      expect(onError3).not.toHaveBeenCalled();
      ctrl3.dispose();
      if (visDesc) {
        Object.defineProperty(document, 'visibilityState', visDesc);
      } else {
        delete (document as { visibilityState?: unknown }).visibilityState;
      }
      iframe.remove();
    } finally {
      delete (globalThis as { __NARA_SANDBOX_ORIGIN__?: unknown }).__NARA_SANDBOX_ORIGIN__;
      vi.useRealTimers();
    }
  });

  it('maps paired --nara-cta-bg/--nara-cta-fg and --nara-background into plugin sandbox themes', () => {
    const hostEl = document.createElement('div');
    hostEl.style.setProperty('--nara-background', '#fbfafe');
    hostEl.style.setProperty('--nara-accent', '#edc12d');
    hostEl.style.setProperty('--nara-cta-bg', '#1c1917');
    hostEl.style.setProperty('--nara-cta-fg', '#fafaf9');
    document.body.appendChild(hostEl);
    try {
      const theme = readPluginSandboxTheme(hostEl);
      expect(theme.colors.bg).toBe('#fbfafe');
      expect(theme.colors['panel-bg']).toBe('#fbfafe');
      expect(theme.colors.accent).toBe('#edc12d');
      expect(theme.colors['accent-cta-bg']).toBe('#1c1917');
      expect(theme.colors['accent-pure-cta-fg']).toBe('#fafaf9');
    } finally {
      hostEl.remove();
    }
  });

  it('preserves relative and cindy-ghost Request URLs in both plugin page and settings fetch shims', async () => {
    const encoder = new TextEncoder();
    const rawHtml = '<!doctype html><html><head></head><body></body></html>';
    const dataJson = '{"bundled":true}';
    const dataB64 = Buffer.from(dataJson, 'utf8').toString('base64');

    const pageDoc: PluginPageDocument = {
      pageId: 'page-req-1',
      pluginId: 'cindy-github',
      title: 'GitHub',
      surface: 'mainView',
      entry: 'pages/dashboard.html',
      channels: [],
      files: [
        { path: 'pages/dashboard.html', mime: 'text/html', size: rawHtml.length },
        { path: 'pages/data.json', mime: 'application/json', size: dataJson.length },
      ],
    };
    const pageHtml = preparePluginPageSrcdoc(
      pageDoc,
      {
        entryHtml: rawHtml,
        files: new Map<string, Uint8Array>([
          ['pages/dashboard.html', encoder.encode(rawHtml)],
          ['pages/data.json', encoder.encode(dataJson)],
        ]),
        mimeByFile: new Map<string, string>([
          ['pages/dashboard.html', 'text/html'],
          ['pages/data.json', 'application/json'],
        ]),
        base64ByPath: {
          'pages/data.json': { mime: 'application/json', base64: dataB64 },
        },
      },
      readPluginSandboxTheme(),
    );
    const pageBoot = /<script data-cindy-plugin-page>([\s\S]*?)<\/script>/.exec(pageHtml)?.[1];
    expect(pageBoot).toBeTruthy();

    const pagePosted: Array<Record<string, unknown>> = [];
    const pageListeners: Array<(ev: MessageEvent) => void> = [];
    const pageParent = {
      postMessage: (data: { params?: Record<string, unknown> }) => {
        const params = data.params ?? {};
        pagePosted.push(params);
        if (params.type === 'fetch') {
          queueMicrotask(() => {
            pageListeners[0]?.({
              source: pageParent,
              data: {
                jsonrpc: '2.0',
                method: 'cindy/plugin-bridge',
                params: {
                  type: 'reply',
                  id: params.id,
                  result: {
                    status: 200,
                    mime: 'application/json',
                    base64: Buffer.from(JSON.stringify({ ok: true, path: params.path }), 'utf8').toString(
                      'base64',
                    ),
                  },
                },
              },
            } as unknown as MessageEvent);
          });
        }
      },
    };
    const pageWin: Record<string, unknown> = {
      parent: pageParent,
      Request: globalThis.Request,
      addEventListener: (type: string, fn: (ev: MessageEvent) => void) => {
        if (type === 'message') pageListeners.push(fn);
      },
      dispatchEvent: () => true,
      fetch: globalThis.fetch,
      open: () => null,
    };
    const fakeDoc = {
      readyState: 'complete',
      documentElement: {
        classList: { toggle: () => undefined },
        dataset: {} as Record<string, string>,
        style: { setProperty: () => undefined, colorScheme: '' },
      },
      addEventListener: () => undefined,
      querySelectorAll: () => [],
    };
    new Function('window', 'document', 'MutationObserver', pageBoot!)(pageWin, fakeDoc, undefined);

    const PageReq = pageWin.Request as typeof Request;
    const pageFetch = pageWin.fetch as typeof fetch;

    const pageKvRes = await pageFetch(new PageReq('/kv?scope=1'));
    expect(await pageKvRes.json()).toEqual({ ok: true, path: '/kv?scope=1' });

    const pageAssetRes = await pageFetch(new PageReq('./data.json'));
    expect(await pageAssetRes.json()).toEqual({ bundled: true });

    const pagePostRes = await pageFetch(
      new PageReq('cindy-ghost://cindy-github/kv', { method: 'POST', body: '{"saved":1}' }),
    );
    expect(pagePostRes.status).toBe(200);
    expect(pagePosted).toContainEqual(
      expect.objectContaining({
        type: 'fetch',
        path: '/kv',
        method: 'POST',
        body: '{"saved":1}',
      }),
    );

    await pageFetch(new PageReq('/kv', { method: 'DELETE' }));
    const deleteCall = pagePosted.find((p) => p.type === 'fetch' && p.method === 'DELETE');
    expect(deleteCall).toBeDefined();
    expect('body' in (deleteCall ?? {})).toBe(false);

    await expect(pageFetch(new PageReq('https://evil.example/kv'))).rejects.toThrow(
      'PLUGIN_ORIGIN_DENIED',
    );

    const settingsDoc: PluginSettingsDocument = {
      pageId: 'settings-req-1',
      pluginId: 'cindy-github',
      manifestId: 'cindy-github',
      name: 'GitHub',
      entry: 'settings/index.html',
      files: [
        { path: 'settings/index.html', mime: 'text/html', size: rawHtml.length },
        { path: 'settings/data.json', mime: 'application/json', size: dataJson.length },
      ],
    };
    const settingsHtml = preparePluginSettingsSrcdoc(
      settingsDoc,
      {
        entryHtml: rawHtml,
        files: new Map<string, Uint8Array>([
          ['settings/index.html', encoder.encode(rawHtml)],
          ['settings/data.json', encoder.encode(dataJson)],
        ]),
        mimeByFile: new Map<string, string>([
          ['settings/index.html', 'text/html'],
          ['settings/data.json', 'application/json'],
        ]),
        base64ByPath: {
          'settings/data.json': { mime: 'application/json', base64: dataB64 },
        },
      },
      readPluginSandboxTheme(),
    );
    const settingsBoot = /<script data-cindy-plugin-settings>([\s\S]*?)<\/script>/.exec(
      settingsHtml,
    )?.[1];
    expect(settingsBoot).toBeTruthy();

    const settingsCommands: Array<Record<string, unknown>> = [];
    const settingsListeners: Array<(ev: MessageEvent) => void> = [];
    const settingsParent = {
      postMessage: (data: { params?: { id?: number; command?: Record<string, unknown> } }) => {
        const params = data.params;
        if (params?.command?.kind === 'fetch') {
          settingsCommands.push(params.command);
          queueMicrotask(() => {
            settingsListeners[0]?.({
              source: settingsParent,
              data: {
                jsonrpc: '2.0',
                method: 'cindy/plugin-bridge',
                params: {
                  kind: 'reply',
                  id: params.id,
                  ok: true,
                  value: {
                    status: 200,
                    mime: 'application/json',
                    base64: Buffer.from(
                      JSON.stringify({ ok: true, path: params.command!.path }),
                      'utf8',
                    ).toString('base64'),
                  },
                },
              },
            } as unknown as MessageEvent);
          });
        }
      },
    };
    const settingsWin: Record<string, unknown> = {
      parent: settingsParent,
      Request: globalThis.Request,
      addEventListener: (type: string, fn: (ev: MessageEvent) => void) => {
        if (type === 'message') settingsListeners.push(fn);
      },
      dispatchEvent: () => true,
      fetch: globalThis.fetch,
      open: () => null,
      scrollY: 0,
    };
    new Function('window', 'document', 'navigator', 'ResizeObserver', 'MutationObserver', settingsBoot!)(
      settingsWin,
      fakeDoc,
      {},
      undefined,
      undefined,
    );

    const SettingsReq = settingsWin.Request as typeof Request;
    const settingsFetch = settingsWin.fetch as typeof fetch;

    const settingsKvRes = await settingsFetch(new SettingsReq('/kv'));
    expect(await settingsKvRes.json()).toEqual({ ok: true, path: '/kv' });

    const settingsAssetRes = await settingsFetch(new SettingsReq('./data.json'));
    expect(await settingsAssetRes.json()).toEqual({ bundled: true });

    const settingsPutRes = await settingsFetch(
      new SettingsReq('cindy-ghost://cindy-github/kv', { method: 'PUT', body: '{"mode":"strict"}' }),
    );
    expect(settingsPutRes.status).toBe(200);
    expect(settingsCommands).toContainEqual({
      kind: 'fetch',
      path: '/kv',
      method: 'PUT',
      body: '{"mode":"strict"}',
    });

    await settingsFetch(new SettingsReq('/kv', { method: 'DELETE' }));
    const settingsDeleteCall = settingsCommands.find((cmd) => cmd.method === 'DELETE');
    expect(settingsDeleteCall).toBeDefined();
    expect('body' in (settingsDeleteCall ?? {})).toBe(false);

    await expect(settingsFetch(new SettingsReq('https://evil.example/kv'))).rejects.toThrow(
      'PLUGIN_SETTINGS_NETWORK_BLOCKED',
    );
  });

  it('revokes dynamic media object URLs when src is replaced, elements are detached, or page hides', async () => {
    const encoder = new TextEncoder();
    const rawHtml = '<!doctype html><html><head></head><body></body></html>';
    const doc: PluginPageDocument = {
      pageId: 'page-media-1',
      pluginId: 'cindy-media',
      title: 'Media',
      surface: 'mainView',
      entry: 'index.html',
      channels: [],
      files: [{ path: 'index.html', mime: 'text/html', size: rawHtml.length }],
    };
    const html = preparePluginPageSrcdoc(
      doc,
      {
        entryHtml: rawHtml,
        files: new Map<string, Uint8Array>([['index.html', encoder.encode(rawHtml)]]),
        mimeByFile: new Map<string, string>([['index.html', 'text/html']]),
        base64ByPath: {},
      },
      readPluginSandboxTheme(),
    );
    const boot = /<script data-cindy-plugin-page>([\s\S]*?)<\/script>/.exec(html)?.[1];
    expect(boot).toBeTruthy();

    let nextBlobSeq = 0;
    const revoked: string[] = [];
    class FakeURL extends URL {
      static createObjectURL = vi.fn(() => `blob:test-${++nextBlobSeq}`);
      static revokeObjectURL = vi.fn((url: string) => {
        revoked.push(url);
      });
    }
    const flushAsync = async () => {
      for (let i = 0; i < 4; i += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };

    const listeners: Record<string, Array<(ev: unknown) => void>> = {};
    const fakeParent = {
      postMessage: (data: { params?: { type?: string; id?: string } }) => {
        if (data.params?.type === 'fetch') {
          const id = data.params.id;
          queueMicrotask(() => {
            for (const fn of listeners.message ?? []) {
              fn({
                source: fakeParent,
                data: {
                  jsonrpc: '2.0',
                  method: 'cindy/plugin-bridge',
                  params: {
                    type: 'reply',
                    id,
                    result: {
                      status: 200,
                      mime: 'video/mp4',
                      base64: Buffer.from('mp4-bytes', 'utf8').toString('base64'),
                    },
                  },
                },
              });
            }
          });
        }
      },
    };

    const hostRoot = document.createElement('div');
    document.body.appendChild(hostRoot);
    const video = document.createElement('video');
    video.setAttribute('src', '/clip-1.mp4');
    hostRoot.appendChild(video);

    let observerCallback: (() => void) | null = null;
    class FakeMutationObserver {
      constructor(cb: () => void) {
        observerCallback = cb;
      }
      observe() {}
      disconnect() {}
    }

    const fakeWin: Record<string, unknown> = {
      parent: fakeParent,
      Request: globalThis.Request,
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        listeners[type] ??= [];
        listeners[type]!.push(fn);
      },
      dispatchEvent: () => true,
      fetch: globalThis.fetch,
      open: () => null,
    };

    try {
      new Function('window', 'document', 'URL', 'MutationObserver', boot!)(
        fakeWin,
        document,
        FakeURL,
        FakeMutationObserver,
      );

      await flushAsync();
      expect(video.getAttribute('src')).toBe('blob:test-1');
      expect(revoked).toEqual([]);

      video.setAttribute('src', '/clip-2.mp4');
      observerCallback?.();
      expect(revoked).toEqual(['blob:test-1']);

      await flushAsync();
      expect(video.getAttribute('src')).toBe('blob:test-2');

      video.remove();
      observerCallback?.();
      expect(revoked).toEqual(['blob:test-1', 'blob:test-2']);
      expect(video.getAttribute('src')).toBe('/clip-2.mp4');

      hostRoot.appendChild(video);
      observerCallback?.();
      await flushAsync();
      expect(video.getAttribute('src')).toBe('blob:test-3');

      const audio = document.createElement('audio');
      audio.setAttribute('src', '/track-3.mp3');
      hostRoot.appendChild(audio);
      observerCallback?.();
      await flushAsync();
      expect(audio.getAttribute('src')).toBe('blob:test-4');

      for (const fn of listeners.pagehide ?? []) {
        fn({});
      }
      expect(revoked).toEqual(['blob:test-1', 'blob:test-2', 'blob:test-3', 'blob:test-4']);
    } finally {
      hostRoot.remove();
    }
  });
});
