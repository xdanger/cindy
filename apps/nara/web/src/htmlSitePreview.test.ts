// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';
import { FilePreviewPane } from './components/FilePreviewPane';
import { resolveFilePreviewTarget, type FilePreviewTarget } from './filePreview';
import {
  HTML_SITE_MAX_FILES,
  bundleHtmlSiteForPreview,
  hasHtmlLocalAssetRefs,
  resolveSiteRelativeAssetPath,
  type SiteFileFetcher,
} from './htmlSitePreview';
import { I18nProvider } from './i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const encoder = new TextEncoder();

function makeMemoryFetcher(
  files: Record<string, string | Uint8Array>,
): { fetcher: SiteFileFetcher; calls: Array<{ relPath: string; fetchUrl: string; maxBytes: number }> } {
  const calls: Array<{ relPath: string; fetchUrl: string; maxBytes: number }> = [];
  const fetcher: SiteFileFetcher = async ({ relPath, fetchUrl, maxBytes }) => {
    calls.push({ relPath, fetchUrl, maxBytes });
    const entry = files[relPath];
    if (entry === undefined) return null;
    const bytes = typeof entry === 'string' ? encoder.encode(entry) : entry;
    return bytes.byteLength <= maxBytes ? bytes : null;
  };
  return { fetcher, calls };
}

describe('htmlSitePreview', () => {
  it('detects local asset references and ignores self-contained or external-only HTML', () => {
    expect(
      hasHtmlLocalAssetRefs(
        '<!doctype html><style>body{color:red}</style><img src="https://example.com/a.png"><img src="data:image/png;base64,AA==">',
      ),
    ).toBe(false);
    expect(hasHtmlLocalAssetRefs('<link rel="stylesheet" href="./site.css">', '/workspace/site')).toBe(true);
    expect(hasHtmlLocalAssetRefs('<link rel="stylesheet" href="./site.css">', '')).toBe(false);
    expect(hasHtmlLocalAssetRefs('<script src="chart.js"></script>')).toBe(true);
    expect(hasHtmlLocalAssetRefs('<img src="assets/logo.svg">')).toBe(true);
    expect(hasHtmlLocalAssetRefs('<style>@import "./theme.css";</style>')).toBe(true);
    expect(hasHtmlLocalAssetRefs('<script type="module">import x from "./util.js";</script>')).toBe(
      true,
    );
  });

  it('rejects parent traversal, absolute paths, schemes, protocol-relative URLs, and dotfiles', () => {
    expect(resolveSiteRelativeAssetPath('', '../secret.css')).toBeNull();
    expect(resolveSiteRelativeAssetPath('sub/page.css', '../../secret.css')).toBeNull();
    expect(resolveSiteRelativeAssetPath('', '/etc/passwd.css')).toBeNull();
    expect(resolveSiteRelativeAssetPath('', '//cdn.example/app.js')).toBeNull();
    expect(resolveSiteRelativeAssetPath('', 'https://cdn.example/app.js')).toBeNull();
    expect(resolveSiteRelativeAssetPath('', 'javascript:alert(1)')).toBeNull();
    expect(resolveSiteRelativeAssetPath('', '.env.js')).toBeNull();
    expect(resolveSiteRelativeAssetPath('', 'assets/.hidden.css')).toBeNull();
    expect(resolveSiteRelativeAssetPath('', 'C:\\windows\\app.js')).toBeNull();

    expect(resolveSiteRelativeAssetPath('', './site.css?v=2#top')).toEqual({
      relPath: 'site.css',
      mimeType: 'text/css',
      fragment: '#top',
    });
    expect(resolveSiteRelativeAssetPath('css/main.css', '../img/logo.svg')).toEqual({
      relPath: 'img/logo.svg',
      mimeType: 'image/svg+xml',
      fragment: '',
    });
  });

  it('bundles sibling CSS, nested @import/url(), classic scripts, ES modules, and SVG/images with baseDir containment', async () => {
    const html = [
      '<!doctype html><html><head>',
      '<link rel="stylesheet" href="./site.css">',
      '</head><body>',
      '<img src="./logo.svg" alt="Logo">',
      '<script src="./chart.js"></script>',
      '<script type="module">import { fmt } from "./lib/fmt.js"; console.log(fmt(1));</script>',
      '</body></html>',
    ].join('\n');

    const { fetcher, calls } = makeMemoryFetcher({
      'site.css': '@import "./tokens.css"; .hero { background: url("./bg.png"); }',
      'tokens.css': ':root { --brand: #4f46e5; }',
      'bg.png': new Uint8Array([137, 80, 78, 71]),
      'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      'chart.js': 'window.__chartLoaded = true;',
      'lib/fmt.js': 'import { unit } from "./unit.js"; export const fmt = (n) => `${n}${unit}`;',
      'lib/unit.js': 'export const unit = "ms";',
    });

    const result = await bundleHtmlSiteForPreview({
      html,
      baseDir: '/workspace/site',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      fetchFile: fetcher,
    });

    expect(result.bundledCount).toBe(7);
    expect(result.failedCount).toBe(0);
    expect(result.skippedCount).toBe(0);
    const cssMatch = /<link\s+rel="stylesheet"\s+href="data:text\/css;base64,([^"]+)"/i.exec(
      result.html,
    );
    expect(cssMatch).not.toBeNull();
    const decodedCss = Buffer.from(cssMatch![1]!, 'base64').toString('utf8');
    expect(decodedCss).toContain('--brand: #4f46e5');
    expect(decodedCss).toContain('url("data:image/png;base64,iVBORw==")');
    expect(result.html).toContain('src="data:image/svg+xml;base64,');
    expect(result.html).toContain('src="data:text/javascript;base64,');
    expect(result.html).not.toContain('./site.css');
    expect(result.html).not.toContain('./lib/fmt.js');
    expect(result.html).toContain('data:text/javascript;base64,');

    for (const call of calls) {
      const parsed = new URL(call.fetchUrl);
      expect(parsed.searchParams.get('baseDir')).toBe('/workspace/site');
      expect(parsed.searchParams.get('path')?.startsWith('/workspace/site/')).toBe(true);
    }
  });

  it('enforces maxFiles and maxTotalBytes caps and records failed/missing sibling fetches gracefully', async () => {
    const imgTags = Array.from(
      { length: HTML_SITE_MAX_FILES + 5 },
      (_, i) => `<img src="./img-${i}.png">`,
    ).join('');
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < HTML_SITE_MAX_FILES + 5; i += 1) {
      if (i !== 2) files[`img-${i}.png`] = new Uint8Array([1, 2, 3, 4]);
    }
    const { fetcher } = makeMemoryFetcher(files);
    const capped = await bundleHtmlSiteForPreview({
      html: `<html><body>${imgTags}</body></html>`,
      baseDir: '/workspace/site',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      fetchFile: fetcher,
    });
    expect(capped.bundledCount).toBe(HTML_SITE_MAX_FILES - 1);
    expect(capped.failedCount).toBe(1);
    expect(capped.skippedCount).toBe(5);

    const { fetcher: bigFetcher } = makeMemoryFetcher({
      'a.png': new Uint8Array(600),
      'b.png': new Uint8Array(600),
    });
    const budgetCapped = await bundleHtmlSiteForPreview({
      html: '<img src="./a.png"><img src="./b.png">',
      baseDir: '/workspace/site',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      fetchFile: bigFetcher,
      maxTotalBytes: 800,
    });
    expect(budgetCapped.bundledCount).toBe(1);
    expect(budgetCapped.failedCount + budgetCapped.skippedCount).toBe(1);

    const repeatedHtml = Array.from({ length: 40 }, () => '<img src="./big.png">').join('');
    const { fetcher: repeatFetcher } = makeMemoryFetcher({
      'big.png': new Uint8Array(600),
    });
    const outputCapped = await bundleHtmlSiteForPreview({
      html: repeatedHtml,
      baseDir: '/workspace/site',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      fetchFile: repeatFetcher,
      maxOutputChars: 4_000,
    });
    expect(outputCapped.html.length).toBeLessThanOrEqual(4_000);
    expect(outputCapped.bundledCount).toBe(1);

    const distinctImgs = Object.fromEntries(
      Array.from({ length: 8 }, (_, idx) => [`img-${idx}.png`, new Uint8Array(600)]),
    );
    const { fetcher: distinctFetcher } = makeMemoryFetcher(distinctImgs);
    const distinctCapped = await bundleHtmlSiteForPreview({
      html: Object.keys(distinctImgs)
        .map((name) => `<img src="./${name}">`)
        .join(''),
      baseDir: '/workspace/site',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      fetchFile: distinctFetcher,
      maxOutputChars: 3_500,
    });
    expect(distinctCapped.html.length).toBeLessThanOrEqual(3_500);
    expect(distinctCapped.bundledCount).toBeGreaterThan(0);
    expect(distinctCapped.skippedCount).toBeGreaterThan(0);
    expect(distinctCapped.bundledCount + distinctCapped.skippedCount).toBe(8);
  });
});

describe('FilePreviewPane multi-file HTML site integration', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    vi.restoreAllMocks();
  });

  function mountPane(target: FilePreviewTarget, online = true) {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    act(() => {
      root!.render(
        createElement(
          I18nProvider,
          null,
          createElement(FilePreviewPane, {
            key: target.fetchUrl,
            target,
            mediaContext: {
              executorId: 'dev-1',
              executorOnline: online,
              workingDir: '/workspace',
            },
            active: true,
            onClose: () => undefined,
          }),
        ),
      );
    });
  }

  it('keeps single-file HTML fast path without sibling fetches and bundles multi-file HTML inside strict sandbox', async () => {
    const htmlMap: Record<string, { content: string; mime: string }> = {
      '/workspace/single.html': {
        content: '<!doctype html><html><body><h1>Single</h1></body></html>',
        mime: 'text/html',
      },
      '/workspace/site/index.html': {
        content:
          '<!doctype html><html><head><link rel="stylesheet" href="./site.css"></head><body><img src="./logo.svg"><script src="./chart.js"></script></body></html>',
        mime: 'text/html',
      },
      '/workspace/site/site.css': {
        content: 'body { color: #16181d; }',
        mime: 'text/css',
      },
      '/workspace/site/chart.js': {
        content: 'window.__ok = true;',
        mime: 'text/javascript',
      },
      '/workspace/site/logo.svg': {
        content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        mime: 'image/svg+xml',
      },
    };

    const blobMap = new Map<string, { content: string; mime: string }>();
    let seq = 0;
    const fetchMediaSpy = vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async (_dev, url) => {
      const path = new URL(url).searchParams.get('path') ?? '';
      const hit = htmlMap[path];
      if (!hit) throw new Error('NOT_FOUND');
      const key = `blob:test-${++seq}`;
      blobMap.set(key, hit);
      return {
        url: key,
        mimeType: hit.mime,
        size: hit.content.length,
        revoke: () => blobMap.delete(key),
      };
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const key = String(input);
      const hit = blobMap.get(key);
      if (!hit) return new Response('missing', { status: 404 });
      return new Response(hit.content, { headers: { 'content-type': hit.mime } });
    });

    const singleTarget = resolveFilePreviewTarget('single.html', {
      executorId: 'dev-1',
      executorOnline: true,
      workingDir: '/workspace',
    })!;
    mountPane(singleTarget);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMediaSpy).toHaveBeenCalledTimes(1);
    const singleIframe = container!.querySelector('iframe.nara-file-preview-html') as HTMLIFrameElement;
    expect(singleIframe).not.toBeNull();
    expect(singleIframe.getAttribute('sandbox')).toContain('allow-scripts');
    expect(singleIframe.getAttribute('sandbox')).not.toContain('allow-same-origin');

    fetchMediaSpy.mockClear();
    const siteTarget = resolveFilePreviewTarget('site/index.html', {
      executorId: 'dev-1',
      executorOnline: true,
      workingDir: '/workspace',
    })!;
    mountPane(siteTarget);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMediaSpy).toHaveBeenCalledTimes(4);
    const siteIframe = container!.querySelector('iframe.nara-file-preview-html') as HTMLIFrameElement;
    expect(siteIframe).not.toBeNull();
    expect(siteIframe.getAttribute('sandbox')).toContain('allow-scripts');
    expect(siteIframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
    const srcDoc = siteIframe.getAttribute('srcdoc') ?? '';
    expect(srcDoc).toContain("connect-src 'none'");
    const cssDataMatch = /data:text\/css;base64,([A-Za-z0-9+/=]+)/.exec(srcDoc);
    expect(cssDataMatch).not.toBeNull();
    expect(Buffer.from(cssDataMatch![1]!, 'base64').toString('utf8')).toContain('color: #16181d');
    expect(srcDoc).toContain('data:image/svg+xml;base64,');
    expect(srcDoc).toContain('data:text/javascript;base64,');
    expect(container!.querySelector('.nara-fp-meta')?.textContent).toContain('3 assets');
  });

  it('rewrites dynamic import() specifiers inside classic bundled scripts without changing script type', async () => {
    const files: Record<string, string> = {
      'app.js': "window.loadFeature = () => import('./feature.js');",
      'feature.js': 'export const answer = 42;',
    };
    const encoder = new TextEncoder();
    const html = '<!doctype html><html><head><script src="./app.js"></script></head><body></body></html>';

    const result = await bundleHtmlSiteForPreview({
      html,
      baseDir: '/workspace/classic-site',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      fetchFile: async ({ relPath }) => (relPath in files ? encoder.encode(files[relPath]!) : null),
    });

    expect(result.bundledCount).toBe(2);
    expect(result.failedCount).toBe(0);
    expect(result.html).not.toContain('type="module"');
    const srcMatch = /<script\s+src="data:text\/javascript;base64,([^"]+)"/i.exec(result.html);
    expect(srcMatch).not.toBeNull();
    const decodedApp = Buffer.from(srcMatch![1]!, 'base64').toString('utf8');
    expect(decodedApp).toContain('import("data:text/javascript;base64,');
    expect(decodedApp).not.toContain("'./feature.js'");

    const bigInlineReport = `<!doctype html><html><body><script>const DATA = [${'1,'.repeat(10_000)}0];</script></body></html>`;
    expect(hasHtmlLocalAssetRefs(bigInlineReport, '/workspace/report')).toBe(false);

    const budgetRejected = await bundleHtmlSiteForPreview({
      html: '<!doctype html><html><head><script src="./big.js"></script><script src="./big.js"></script></head><body></body></html>',
      baseDir: '/workspace/budget-site',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      maxOutputChars: 180,
      fetchFile: async () => encoder.encode(`console.log("${'a'.repeat(500)}");`),
    });
    expect(budgetRejected.bundledCount).toBe(0);
    expect(budgetRejected.skippedCount).toBe(1);
    expect(budgetRejected.failedCount).toBe(0);

    const cyclicFiles: Record<string, string> = {
      'a.js': "import { b } from './b.js'; export const a = () => b();",
      'b.js': "import { a } from './a.js'; export const b = () => a();",
    };
    const cyclic = await bundleHtmlSiteForPreview({
      html: '<!doctype html><html><head><script type="module" src="./a.js"></script></head><body></body></html>',
      baseDir: '/workspace/cycle',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      fetchFile: async ({ relPath }) =>
        relPath in cyclicFiles ? encoder.encode(cyclicFiles[relPath]!) : null,
    });
    expect(cyclic.bundledCount).toBe(0);
    expect(cyclic.skippedCount).toBe(2);

    const mediaCss = `body{color:${'a'.repeat(70)};}`;
    const mediaBudget = await bundleHtmlSiteForPreview({
      html: '<link rel="stylesheet" media="print" href="./a.css">',
      baseDir: '/workspace/media-cap',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      maxOutputChars: 100,
      fetchFile: async () => encoder.encode(mediaCss),
    });
    expect(mediaBudget.html.length).toBeLessThanOrEqual(100);
    expect(mediaBudget.bundledCount).toBe(0);
    expect(mediaBudget.skippedCount).toBe(1);
  });

  it('reserves byte budget across concurrent fetches without starving small files', async () => {
    const encoder = new TextEncoder();
    const html = [
      '<!doctype html><html><head>',
      '<link rel="stylesheet" href="./a.css">',
      '<link rel="stylesheet" href="./b.css">',
      '<link rel="stylesheet" href="./c.css">',
      '<link rel="stylesheet" href="./d.css">',
      '</head><body></body></html>',
    ].join('');

    let inFlightBudget = 0;
    let maxObservedBudget = 0;
    let completedBytes = 0;
    const requested: string[] = [];
    const resolvers: Array<() => void> = [];
    const bigCss = encoder.encode(`/*${'x'.repeat(196)}*/`);

    const bigPromise = bundleHtmlSiteForPreview({
      html,
      baseDir: '/workspace/budget-concurrency',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      maxFileBytes: 200,
      maxTotalBytes: 400,
      fetchFile: async ({ relPath, maxBytes }) => {
        requested.push(relPath);
        inFlightBudget += maxBytes;
        maxObservedBudget = Math.max(maxObservedBudget, completedBytes + inFlightBudget);
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
        inFlightBudget -= maxBytes;
        completedBytes += bigCss.byteLength;
        return bigCss;
      },
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(requested).toEqual(['a.css', 'b.css']);
    expect(maxObservedBudget).toBeLessThanOrEqual(400);

    resolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    expect(requested).toEqual(['a.css', 'b.css']);
    expect(maxObservedBudget).toBeLessThanOrEqual(400);

    resolvers.shift()!();
    const bigResult = await bigPromise;
    expect(requested).toEqual(['a.css', 'b.css']);
    expect(maxObservedBudget).toBeLessThanOrEqual(400);
    expect(bigResult.bundledCount).toBe(2);
    expect(bigResult.skippedCount).toBe(2);

    const smallResult = await bundleHtmlSiteForPreview({
      html,
      baseDir: '/workspace/budget-small',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      maxFileBytes: 200,
      maxTotalBytes: 400,
      fetchFile: async ({ relPath }) => encoder.encode(`.${relPath.replace('.', '-')}{color:red}`),
    });
    expect(smallResult.bundledCount).toBe(4);
    expect(smallResult.skippedCount).toBe(0);
    expect(smallResult.failedCount).toBe(0);
    expect(smallResult.transientFailedCount).toBe(0);

    const classified = await bundleHtmlSiteForPreview({
      html,
      baseDir: '/workspace/error-kinds',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      fetchFile: async ({ relPath }) => {
        if (relPath === 'a.css') return encoder.encode('body{color:green}');
        if (relPath === 'b.css') throw new Error('[MEDIA_SOURCE_MISSING] gone');
        if (relPath === 'c.css') throw new Error('TOO_LARGE');
        throw new Error('DEVICE_LINK_TIMEOUT');
      },
    });
    expect(classified.bundledCount).toBe(1);
    expect(classified.skippedCount).toBe(1);
    expect(classified.failedCount).toBe(2);
    expect(classified.transientFailedCount).toBe(1);

    const optionalDynamic = await bundleHtmlSiteForPreview({
      html: '<!doctype html><html><head><script src="./chart.js"></script></head><body></body></html>',
      baseDir: '/workspace/opt-dynamic',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      fetchFile: async ({ relPath }) =>
        relPath === 'chart.js'
          ? encoder.encode("window.renderChart = () => 1; window.exportCsv = () => import('./optional-export.js');")
          : null,
    });
    expect(optionalDynamic.bundledCount).toBe(1);
    expect(optionalDynamic.failedCount).toBe(1);
    expect(optionalDynamic.html).toContain('data:text/javascript;base64,');

    const manyCssUrls = `<style>${'.a{background:url(./dot.png)}'.repeat(150_000)}</style>`;
    expect(hasHtmlLocalAssetRefs(manyCssUrls, '/workspace/many')).toBe(true);
    const manyBundled = await bundleHtmlSiteForPreview({
      html: manyCssUrls,
      baseDir: '/workspace/many',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      fetchFile: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    });
    expect(manyBundled.bundledCount).toBe(1);
    expect(manyBundled.failedCount).toBe(0);
  });

  it('parses CSS @import layer/supports/media modifiers, preserves stylesheet link attributes, and enforces exact serialized output budgets', async () => {
    const encoder = new TextEncoder();
    const cssFiles: Record<string, string> = {
      'anon.css': '.anon { color: red; }',
      'tokens.css': ':root { --x: 1; }',
      'grid.css': '.grid { display: grid; }',
      'fallback.css': '.fb { display: block; }',
      'combo.css': '.combo { gap: 8px; }',
      'dark.css': 'body { background: #111; }',
    };
    const styleImportHtml = [
      '<!doctype html><html><head><style>',
      '@import "./anon.css" layer;',
      '@import "./tokens.css" layer(tokens);',
      '@import "./grid.css" supports(display: grid);',
      '@import "./fallback.css" supports(not (display: grid));',
      '@import "./combo.css" layer(theme) supports(display: grid) screen;',
      '</style>',
      '<link rel="stylesheet" id="theme" disabled media="screen" data-mode="dark" href="./dark.css">',
      '</head><body></body></html>',
    ].join('\n');

    const bundled = await bundleHtmlSiteForPreview({
      html: styleImportHtml,
      baseDir: '/workspace/css-mods',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      fetchFile: async ({ relPath }) =>
        relPath in cssFiles ? encoder.encode(cssFiles[relPath]!) : null,
    });

    expect(bundled.bundledCount).toBe(6);
    expect(bundled.failedCount).toBe(0);
    expect(bundled.html).toContain('@layer {\n.anon { color: red; }\n}');
    expect(bundled.html).toContain('@layer tokens {\n:root { --x: 1; }\n}');
    expect(bundled.html).toContain('@supports (display: grid) {\n.grid { display: grid; }\n}');
    expect(bundled.html).toContain(
      '@supports not (display: grid) {\n.fb { display: block; }\n}',
    );
    expect(bundled.html).toContain(
      '@layer theme {\n@supports (display: grid) {\n@media screen {\n.combo { gap: 8px; }\n}\n}\n}',
    );

    const parsedDoc = new DOMParser().parseFromString(bundled.html, 'text/html');
    const themeLink = parsedDoc.getElementById('theme') as HTMLLinkElement | null;
    expect(themeLink).not.toBeNull();
    expect(themeLink?.tagName).toBe('LINK');
    expect(themeLink?.hasAttribute('disabled')).toBe(true);
    expect(themeLink?.getAttribute('media')).toBe('screen');
    expect(themeLink?.getAttribute('data-mode')).toBe('dark');
    const hrefMatch = /^data:text\/css;base64,([A-Za-z0-9+/=]+)$/.exec(
      themeLink?.getAttribute('href') ?? '',
    );
    expect(hrefMatch).not.toBeNull();
    expect(Buffer.from(hrefMatch![1]!, 'base64').toString('utf8')).toContain(
      'background: #111;',
    );
    themeLink!.disabled = false;
    expect(themeLink!.disabled).toBe(false);

    const quotedTag = `<img data-json='${'"'.repeat(40)}' src="./dot.png">`;
    const quotedBudget = quotedTag.length + 120;
    const quotedResult = await bundleHtmlSiteForPreview({
      html: quotedTag,
      baseDir: '/workspace/quoted-budget',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      maxOutputChars: quotedBudget,
      fetchFile: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    });
    expect(quotedResult.html.length).toBeLessThanOrEqual(quotedBudget);
    expect(quotedResult.bundledCount).toBe(0);
    expect(quotedResult.skippedCount).toBe(1);

    const fetchOversize = vi.fn(async () => encoder.encode('body{}'));
    const oversizeHtml = `<link rel="stylesheet" href="./a.css">${'x'.repeat(200)}`;
    const oversizeResult = await bundleHtmlSiteForPreview({
      html: oversizeHtml,
      baseDir: '/workspace/oversize',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      maxOutputChars: 100,
      fetchFile: fetchOversize,
    });
    expect(oversizeResult.oversize).toBe(true);
    expect(oversizeResult.html).toBe('');
    expect(fetchOversize).not.toHaveBeenCalled();

    const dotPng = new Uint8Array(45);
    const stylesheetBudgetResult = await bundleHtmlSiteForPreview({
      html: '<link rel="stylesheet" href="./a.css">',
      baseDir: '/workspace/css-overhead',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      maxOutputChars: 180,
      fetchFile: async ({ relPath }) => {
        if (relPath === 'a.css') return encoder.encode('body{color:red;background:url(./dot.png)}');
        if (relPath === 'dot.png') return dotPng;
        return null;
      },
    });
    expect(stylesheetBudgetResult.html.length).toBeLessThanOrEqual(180);
    expect(stylesheetBudgetResult.bundledCount).toBe(1);
    expect(stylesheetBudgetResult.skippedCount).toBe(1);
    expect(stylesheetBudgetResult.html).toContain('href="data:text/css;base64,');

    const unicodeBaseCss = '@import "./u.css";body{color:red}';
    const unicodeImportCss = '.u::after{content:"你好世界测试多字节"}';
    const unicodeShellLen = '<link rel="stylesheet" href="data:text/css;base64,">'.length;
    const unicodeUtf16Len = unicodeBaseCss.length - '@import "./u.css";'.length + unicodeImportCss.length;
    const unicodeCap = unicodeShellLen + Math.ceil(unicodeUtf16Len / 3) * 4;
    const unicodeResult = await bundleHtmlSiteForPreview({
      html: '<link rel="stylesheet" href="./base.css">',
      baseDir: '/workspace/css-utf8-fallback',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      maxOutputChars: unicodeCap,
      fetchFile: async ({ relPath }) => {
        if (relPath === 'base.css') return encoder.encode(unicodeBaseCss);
        if (relPath === 'u.css') return encoder.encode(unicodeImportCss);
        return null;
      },
    });
    expect(unicodeResult.html.length).toBeLessThanOrEqual(unicodeCap);
    expect(unicodeResult.bundledCount).toBe(1);
    expect(unicodeResult.html).toContain('href="data:text/css;base64,');

    const repeatedImgHtml = '<img src="./big.png">'.repeat(500);
    const repeatedCap = repeatedImgHtml.length + 1024;
    const bigPng = new Uint8Array(64 * 1024);
    const repeatedResult = await bundleHtmlSiteForPreview({
      html: repeatedImgHtml,
      baseDir: '/workspace/repeated-oversize',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      maxOutputChars: repeatedCap,
      fetchFile: async ({ relPath }) => (relPath === 'big.png' ? bigPng : null),
    });
    expect(repeatedResult.html).toBe(repeatedImgHtml);
    expect(repeatedResult.bundledCount).toBe(0);
    expect(repeatedResult.skippedCount).toBe(1);

    const shrinkingResult = await bundleHtmlSiteForPreview({
      html: '<link rel="stylesheet" href="./a.css">',
      baseDir: '/workspace/css-shrinking',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      maxOutputChars: 94,
      fetchFile: async ({ relPath }) => {
        if (relPath === 'a.css') return encoder.encode('@import "./reset.css";body{color:red}');
        if (relPath === 'reset.css') return encoder.encode('a{color:red}');
        return null;
      },
    });
    expect(shrinkingResult.html.length).toBeLessThanOrEqual(94);
    expect(shrinkingResult.bundledCount).toBe(2);
    const shrinkHref = /href="data:text\/css;base64,([A-Za-z0-9+/=]+)"/.exec(shrinkingResult.html);
    expect(shrinkHref).not.toBeNull();
    expect(Buffer.from(shrinkHref![1]!, 'base64').toString('utf8')).toBe(
      'a{color:red}body{color:red}',
    );

    const utf8ShrinkCap = '<link rel="stylesheet" href="data:text/css;base64,">'.length + 28;
    const utf8ShrinkResult = await bundleHtmlSiteForPreview({
      html: '<link rel="stylesheet" href="./a.css">',
      baseDir: '/workspace/css-utf8-shrink',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      maxOutputChars: utf8ShrinkCap,
      fetchFile: async ({ relPath }) => {
        if (relPath === 'a.css') return encoder.encode('@import "./中文.css";');
        if (relPath === '中文.css') return encoder.encode('a { color: green; }');
        return null;
      },
    });
    expect(utf8ShrinkResult.html.length).toBeLessThanOrEqual(utf8ShrinkCap);
    expect(utf8ShrinkResult.bundledCount).toBe(2);
    const utf8ShrinkHref = /href="data:text\/css;base64,([A-Za-z0-9+/=]+)"/.exec(
      utf8ShrinkResult.html,
    );
    expect(utf8ShrinkHref).not.toBeNull();
    expect(Buffer.from(utf8ShrinkHref![1]!, 'base64').toString('utf8')).toBe('a { color: green; }');

    const repeatedCssHtml = '<link rel="stylesheet" href="./huge.css">'.repeat(500);
    const repeatedCssCap = repeatedCssHtml.length + 128;
    const hugeCss = encoder.encode(`@import "./dep.css";${'a{color:red}'.repeat(2000)}`);
    const depCss = encoder.encode('b{color:blue}'.repeat(500));
    const repeatedCssResult = await bundleHtmlSiteForPreview({
      html: repeatedCssHtml,
      baseDir: '/workspace/repeated-oversize-css',
      executorId: 'dev-1',
      signal: new AbortController().signal,
      maxOutputChars: repeatedCssCap,
      fetchFile: async ({ relPath }) => {
        if (relPath === 'huge.css') return hugeCss;
        if (relPath === 'dep.css') return depCss;
        return null;
      },
    });
    expect(repeatedCssResult.html).toBe(repeatedCssHtml);
    expect(repeatedCssResult.bundledCount).toBe(0);
  });
});
