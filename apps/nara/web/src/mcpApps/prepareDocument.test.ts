// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HOST_APP_SDK_PATH,
  type McpAppDocument,
} from '@cindy/maker-shared/mcp-apps';
import { resolveSandboxOrigin } from '../sandbox/sandboxOrigin';
import { openMcpAppLink } from './cindyLinks';
import {
  buildPackageHttpCsp,
  buildSrcdocMetaCsp,
  prepareMcpAppSrcdocRender,
  prepareMcpAppSwPackageRender,
} from './prepareDocument';

describe('sandbox origin resolution, document preparation, and link routing', () => {
  afterEach(() => {
    delete (globalThis as { __NARA_SANDBOX_ORIGIN__?: unknown }).__NARA_SANDBOX_ORIGIN__;
  });

  it('maps production and loopback hosts to distinct cross-origin sandbox origins', () => {
    expect(resolveSandboxOrigin({ protocol: 'https:', hostname: 'runcindy.com', port: '' })).toBe(
      'https://sandbox.runcindy.com',
    );
    expect(resolveSandboxOrigin({ protocol: 'http:', hostname: 'localhost', port: '5179' })).toBe(
      'http://127.0.0.1:5179',
    );
    expect(resolveSandboxOrigin({ protocol: 'http:', hostname: '127.0.0.1', port: '5179' })).toBe(
      'http://localhost:5179',
    );
    expect(resolveSandboxOrigin({ protocol: 'https:', hostname: 'preview.example.com', port: '' })).toBeNull();

    (globalThis as { __NARA_SANDBOX_ORIGIN__?: string }).__NARA_SANDBOX_ORIGIN__ = 'https://sandbox.test';
    expect(
      resolveSandboxOrigin({ protocol: 'https:', hostname: 'preview.example.com', port: '', origin: 'https://preview.example.com' }),
    ).toBe('https://sandbox.test');
    expect(
      resolveSandboxOrigin({ protocol: 'https:', hostname: 'sandbox.test', port: '', origin: 'https://sandbox.test' }),
    ).toBeNull();
  });

  it('prepares single-HTML srcdoc with CSP meta and data: SDK importmap', () => {
    const doc: McpAppDocument = {
      viewId: 'v1',
      html: '<!doctype html><html><head><title>App</title></head><body><div id="app">hi</div></body></html>',
      csp: "default-src 'none'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
      prefersBorder: true,
      sdk: { source: 'export const x = "hello";' },
    };
    const prepared = prepareMcpAppSrcdocRender(doc, { theme: 'dark', styles: { variables: { '--color-text-primary': '#fff' } } }, true);
    expect(prepared.mode).toBe('srcdoc');
    expect(prepared.html).toContain('<meta http-equiv="Content-Security-Policy"');
    expect(prepared.html).toContain("script-src 'self' 'unsafe-inline' data:");
    expect(prepared.html).not.toContain('frame-ancestors');
    expect(prepared.html).toContain('data:text/javascript;base64,');
    expect(prepared.html).toContain('data-cindy-escape');
    expect(prepared.html).toContain('data-cindy-resource-presented');
    expect(buildSrcdocMetaCsp("default-src 'none'; script-src 'self'", false)).toBe(
      "default-src 'none'; script-src 'self'",
    );
  });

  it('prepares sw-package payload with HTTP CSP self connect-src and MIME-typed assets', () => {
    const doc: McpAppDocument = {
      viewId: 'v2',
      html: '',
      csp: "default-src 'none'; script-src 'self' 'unsafe-inline'; connect-src 'none'",
      prefersBorder: false,
      sdk: { source: 'export class App {}' },
    };
    const pkg = {
      entry: 'index.html',
      html: '<!doctype html><html><head></head><body><script type="module" src="./app.js"></script></body></html>',
      files: new Map<string, Uint8Array>([
        ['app.js', new TextEncoder().encode('console.log(1);')],
        ['styles.css', new TextEncoder().encode('body{}')],
      ]),
      size: 64,
    };
    const prepared = prepareMcpAppSwPackageRender(doc, pkg, { theme: 'light' }, false);
    expect(prepared.mode).toBe('sw-package');
    expect(prepared.entryPath).toBe('/__cindy/assets/index.html');
    expect(prepared.csp).toContain("connect-src 'self'");
    expect(prepared.sdkFiles[HOST_APP_SDK_PATH]).toBe('export class App {}');
    expect(prepared.assetFiles['app.js']?.mimeType).toBe('text/javascript');
    expect(prepared.assetFiles['styles.css']?.mimeType).toBe('text/css');
    expect(prepared.htmlTemplate).toContain(`/sandbox/views/${prepared.viewTokenPlaceholder}${HOST_APP_SDK_PATH}`);
    expect(buildPackageHttpCsp("default-src 'none'; connect-src https://api.example.com")).toBe(
      "default-src 'none'; connect-src https://api.example.com 'self'",
    );
  });

  it('inserts theme script at head end for SDK-less srcdoc and sw-package pages and applies dynamic theme updates', () => {
    const rawHtml = [
      '<!doctype html>',
      '<html>',
      '<head>',
      '<meta charset="utf-8">',
      '<meta name="color-scheme" content="light dark">',
      '<style>:root { color-scheme: light dark; }</style>',
      '</head>',
      '<body><p>Static page</p></body>',
      '</html>',
    ].join('');

    const srcdocDoc: McpAppDocument = {
      viewId: 'v-nosdk-1',
      html: rawHtml,
      csp: "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
      prefersBorder: true,
    };
    const srcdoc = prepareMcpAppSrcdocRender(srcdocDoc, {
      theme: 'dark',
      styles: { variables: { '--color-background-primary': '#111111' } },
    });
    expect(srcdoc.html.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(true);
    const metaPos = srcdoc.html.indexOf('<meta name="color-scheme" content="light dark">');
    const stylePos = srcdoc.html.indexOf('<style>:root { color-scheme: light dark; }</style>');
    const themeScriptPos = srcdoc.html.indexOf('<script data-cindy-theme>');
    const headClosePos = srcdoc.html.indexOf('</head>');
    expect(metaPos).toBeGreaterThan(-1);
    expect(themeScriptPos).toBeGreaterThan(metaPos);
    expect(themeScriptPos).toBeGreaterThan(stylePos);
    expect(themeScriptPos).toBeLessThan(headClosePos);

    const pkgDoc: McpAppDocument = {
      viewId: 'v-nosdk-2',
      html: '',
      csp: "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'",
      prefersBorder: false,
    };
    const swPkg = prepareMcpAppSwPackageRender(
      pkgDoc,
      {
        entry: 'index.html',
        html: rawHtml,
        files: new Map<string, Uint8Array>(),
        size: rawHtml.length,
      },
      { theme: 'dark', styles: { variables: { '--color-text-primary': '#eeeeee' } } },
    );
    expect(swPkg.htmlTemplate.startsWith('<!doctype html>')).toBe(true);
    const pkgMetaPos = swPkg.htmlTemplate.indexOf('<meta name="color-scheme" content="light dark">');
    const pkgThemePos = swPkg.htmlTemplate.indexOf('<script data-cindy-theme>');
    const pkgHeadClose = swPkg.htmlTemplate.indexOf('</head>');
    expect(pkgThemePos).toBeGreaterThan(pkgMetaPos);
    expect(pkgThemePos).toBeLessThan(pkgHeadClose);

    const scriptMatch = /<script data-cindy-theme>([\s\S]*?)<\/script>/.exec(srcdoc.html);
    expect(scriptMatch).not.toBeNull();
    const doc = document.implementation.createHTMLDocument('theme-test');
    const meta = doc.createElement('meta');
    meta.setAttribute('name', 'color-scheme');
    meta.setAttribute('content', 'light dark');
    doc.head.appendChild(meta);
    let messageHandler: ((event: { source: unknown; data: unknown }) => void) | null = null;
    const fakeParent = {};
    new Function(
      'document',
      'getComputedStyle',
      'parent',
      'addEventListener',
      scriptMatch![1]!,
    )(
      doc,
      (el: HTMLElement) => ({
        colorScheme: el.style.colorScheme || 'light dark',
        getPropertyValue: (prop: string) => el.style.getPropertyValue(prop),
      }),
      fakeParent,
      (type: string, fn: (event: { source: unknown; data: unknown }) => void) => {
        if (type === 'message') messageHandler = fn;
      },
    );
    expect(doc.documentElement.style.colorScheme).toBe('dark');
    expect(doc.documentElement.style.getPropertyValue('--color-background-primary')).toBe('#111111');

    messageHandler!({
      source: fakeParent,
      data: {
        jsonrpc: '2.0',
        method: 'ui/notifications/host-context-changed',
        params: {
          theme: 'light',
          styles: { variables: { '--color-background-primary': '#ffffff' } },
        },
      },
    });
    expect(doc.documentElement.style.colorScheme).toBe('light');
    expect(doc.documentElement.style.getPropertyValue('--color-background-primary')).toBe('#ffffff');
  });

  it('routes https, cindy://session, and cindy://settings links safely and respects staleness', async () => {
    const openExternal = vi.fn();
    const navigateInternal = vi.fn();
    const openSettings = vi.fn(async () => undefined);

    await openMcpAppLink('https://example.com/docs', {
      executionDeviceId: 'dev-1',
      openExternalWindow: openExternal,
      navigateInternal,
    });
    expect(openExternal).toHaveBeenCalledWith('https://example.com/docs');

    await openMcpAppLink('cindy://session/sess-42?message=m-9', {
      executionDeviceId: 'dev-1',
      navigateInternal,
    });
    expect(navigateInternal).toHaveBeenCalledWith(
      expect.objectContaining({
        href: '/threads/dev-1/sess-42#msg=m-9',
        route: expect.objectContaining({ kind: 'threads', threadId: 'dev-1::sess-42' }),
      }),
    );

    await openMcpAppLink('cindy://settings/appearance', {
      executionDeviceId: 'dev-1',
      navigateInternal,
    });
    expect(navigateInternal).toHaveBeenLastCalledWith(
      expect.objectContaining({
        href: '/settings/appearance',
        route: { kind: 'settings', section: 'appearance' },
      }),
    );

    await openMcpAppLink('cindy://settings-link/ghosts?device=dev-1', {
      executionDeviceId: 'dev-1',
      onOpenSettingsLink: openSettings,
    });
    expect(openSettings).toHaveBeenCalledWith(
      expect.objectContaining({ tab: 'ghosts', deviceId: 'dev-1' }),
    );

    await expect(
      openMcpAppLink('javascript:alert(1)', { executionDeviceId: 'dev-1', openExternalWindow: openExternal }),
    ).rejects.toThrow('MCP_APP_INVALID_LINK');

    await expect(
      openMcpAppLink(
        'https://example.com',
        { executionDeviceId: 'dev-1', openExternalWindow: openExternal },
        () => false,
      ),
    ).rejects.toThrow('MCP_APP_LINK_NOT_AUTHORIZED');

    await expect(
      openMcpAppLink('cindy://settings-link/ghosts?device=dev-1', {
        executionDeviceId: 'dev-1',
        onOpenSettingsLink: vi.fn(async () => false),
      }),
    ).rejects.toThrow('MCP_APP_LINK_FAILED');

    const onBlocked = vi.fn();
    await expect(
      openMcpAppLink('https://example.com/blocked', {
        executionDeviceId: 'dev-1',
        openExternalWindow: () => false,
        onBlockedExternalLink: onBlocked,
      }),
    ).rejects.toThrow('MCP_APP_LINK_BLOCKED');
    expect(onBlocked).toHaveBeenCalledWith('https://example.com/blocked');

    const replace = vi.fn();
    const mockPopup = {
      opener: window,
      document: document.implementation.createHTMLDocument(''),
      location: { replace },
      close: vi.fn(),
    };
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(mockPopup as unknown as Window);
    try {
      await openMcpAppLink('https://example.com/ok', { executionDeviceId: 'dev-1' });
      expect(mockPopup.opener).toBeNull();
      expect(replace).toHaveBeenCalledWith('https://example.com/ok');
      expect(mockPopup.document.head.querySelector('meta[name="referrer"]')?.getAttribute('content')).toBe(
        'no-referrer',
      );
    } finally {
      openSpy.mockRestore();
    }
  });
});
