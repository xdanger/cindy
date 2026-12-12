// @vitest-environment jsdom
import { act } from 'react';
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

vi.mock('@google/model-viewer', () => {
  if (typeof customElements !== 'undefined' && !customElements.get('model-viewer')) {
    class MockModelViewer extends HTMLElement {
      static modelCacheSize = 5;
      zoom = vi.fn();
    }
    customElements.define('model-viewer', MockModelViewer);
  }
  return {};
});

import pako from 'pako';
import { api } from '../api';
import { resolveScopedRelativeMediaUrl, type DesktopMediaContext } from '../desktopMedia';
import { demoFileBinary } from '../dev/demoFiles';
import {
  DEMO_DRAWIO_XML,
  buildDemoGlbBytes,
  buildDemoWavBytes,
  buildDemoXlsxBytes,
  buildZipArchive,
} from '../dev/demoRichMediaFixtures';
import * as xlsxParser from '../xlsxParser';
import { resolveFilePreviewTarget, type FilePreviewTarget } from '../filePreview';
import { I18nProvider } from '../i18n';
import { FilePreviewModal } from './FilePreviewModal';
import { FilePreviewPane } from './FilePreviewPane';
import { ToolMediaStrip } from './desktopMedia/ToolMediaStrip';
import DrawioPreviewPane, {
  buildDrawioPreviewSrcDoc,
  resetDrawioRuntimeCacheForTests,
} from './previews/DrawioPreviewPane';
import ModelPreviewPane from './previews/ModelPreviewPane';
import XlsxPreviewPane from './previews/XlsxPreviewPane';

const CTX: DesktopMediaContext = {
  executorId: 'dev-mac',
  executorOnline: true,
  workingDir: '/Users/alice/demo',
  projectDir: '/Users/alice/demo',
  sessionId: 'sess-1',
};

async function waitFor(assertion: () => void, timeoutMs = 3000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  let lastError: unknown;
  while (performance.now() < deadline) {
    try {
      assertion();
      return;
    } catch (err) {
      lastError = err;
    }
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  assertion();
  if (lastError) throw lastError;
}

describe('Rich FilePreviewPane and ToolMediaStrip previews', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('nara_locale', 'en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  function serveBytes(bytes: Uint8Array, mimeType = 'application/octet-stream') {
    const revoke = vi.fn();
    const fetchMedia = vi
      .spyOn(api, 'fetchRemoteMedia')
      .mockResolvedValue({ url: 'blob:demo-file', mimeType, size: bytes.byteLength, revoke });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('drawio')) {
        const gz = pako.gzip('window.GraphViewer={createViewerForElement:function(_el,cb){if(cb)cb({});}};');
        return new Response(gz);
      }
      return new Response(bytes as BodyInit);
    });
    return { fetchMedia, revoke };
  }

  async function openFile(filePath: string, onClose: () => void = () => undefined, line?: number) {
    const base = resolveFilePreviewTarget(filePath, CTX)!;
    const target: FilePreviewTarget = line !== undefined ? { ...base, line } : base;
    await act(async () => {
      root.render(
        <I18nProvider>
          <FilePreviewModal key={`${target.fetchUrl}:${target.line ?? ''}`} target={target} mediaContext={CTX} onClose={onClose} />
        </I18nProvider>,
      );
    });
    return target;
  }

  it('renders multi-sheet XLSX preview, switches sheets, and falls back cleanly on corrupt files', async () => {
    serveBytes(buildDemoXlsxBytes(), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    await openFile('data/metrics-q4.xlsx');

    await waitFor(() => {
      expect(container.querySelectorAll('[role="tab"]')).toHaveLength(2);
      expect(container.querySelector('.nara-fp-table')?.textContent).toContain('us-west');
    });
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Latency', 'Regions']);
    expect(container.querySelector('.nara-fp-table')?.textContent).toContain('99.94%');

    act(() => tabs[1]!.click());
    await waitFor(() => {
      expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
      expect(container.querySelector('.nara-fp-table')?.textContent).toContain('SJC');
    });

    serveBytes(new Uint8Array([0, 1, 2, 3]), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    await openFile('data/broken.xlsx');
    await waitFor(() => {
      expect(container.querySelector('.nara-file-preview-status')?.textContent).toContain(
        'Could not read this spreadsheet',
      );
    });

    const partialBadWorkbook = buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Broken" sheetId="1" r:id="rId1" /><sheet name="Healthy" sheetId="2" r:id="rId2" /></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" /><Relationship Id="rId2" Target="worksheets/sheet2.xml" /></Relationships>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: '<!DOCTYPE boom><worksheet />',
      },
      {
        name: 'xl/worksheets/sheet2.xml',
        content:
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Recovered</t></is></c></row></sheetData></worksheet>',
      },
    ]);
    serveBytes(partialBadWorkbook, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    await openFile('data/partial.xlsx');
    await waitFor(() => {
      expect(container.querySelectorAll('[role="tab"]')).toHaveLength(2);
      expect(container.querySelector('.nara-file-preview-status')?.textContent).toContain(
        'Could not read this spreadsheet',
      );
    });
    const partialTabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    act(() => partialTabs[1]!.click());
    await waitFor(() => {
      expect(container.querySelector('.nara-fp-table')?.textContent).toContain('Recovered');
    });
  });

  it('shows legacy .xls hint without fetching', async () => {
    const fetchMedia = vi.spyOn(api, 'fetchRemoteMedia');
    await openFile('data/legacy.xls');
    expect(fetchMedia).not.toHaveBeenCalled();
    expect(container.querySelector('.nara-file-preview-status')?.textContent).toContain(
      'Legacy .xls files cannot be previewed',
    );
  });

  it('renders Draw.io inside a strict sandboxed iframe with source toggle and Escape bridge', async () => {
    serveBytes(new TextEncoder().encode(DEMO_DRAWIO_XML), 'application/xml');
    const onClose = vi.fn();
    await openFile('diagrams/relay-topology.drawio', onClose);

    await waitFor(() => {
      expect(container.querySelector('iframe.nara-fp-drawio-frame')).not.toBeNull();
    });
    const iframe = container.querySelector<HTMLIFrameElement>('iframe.nara-fp-drawio-frame')!;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    const srcdoc = iframe.getAttribute('srcdoc') ?? '';
    expect(srcdoc).toContain("frame-src 'none'");
    expect(srcdoc).toContain("default-src 'none'");
    expect(srcdoc).toContain("connect-src 'none'");
    expect(srcdoc).toMatch(/script-src 'nonce-[a-z0-9-]+'/i);
    expect(srcdoc).toContain('"dark-mode":"light"');
    expect(srcdoc).toContain('"layers":"Layers"');

    const tokenMatch = /var T="([^"]+)"/.exec(srcdoc);
    expect(tokenMatch).not.toBeNull();
    const token = tokenMatch![1]!;

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: { __naraDrawioPreview: token, kind: 'ready', page: 0, pageCount: 3 },
        }),
      );
    });
    expect(container.querySelector('[data-drawio-page-counter]')?.textContent).toBe('1 / 3');
    const postSpy = vi.spyOn(iframe.contentWindow!, 'postMessage');
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')!.click());
    expect(postSpy).toHaveBeenCalledWith({ __naraDrawioCommand: token, cmd: 'nextPage' }, '*');
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!.click());
    expect(postSpy).toHaveBeenCalledWith({ __naraDrawioCommand: token, cmd: 'zoomIn' }, '*');

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: { __naraDrawioPreview: token, kind: 'tab', shiftKey: false },
        }),
      );
    });
    expect(document.activeElement).toBe(container.querySelector<HTMLButtonElement>('button[aria-label="Next page"]'));

    const twoPageXml =
      '<mxfile><diagram id="p1" name="Page 1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram><diagram id="p2" name="Page 2"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>';
    const realDoc = new DOMParser().parseFromString(twoPageXml, 'application/xml');
    const htmlCollectionDiagrams = realDoc.getElementsByTagName('diagram');
    expect(Array.isArray(htmlCollectionDiagrams)).toBe(false);
    expect(htmlCollectionDiagrams.length).toBe(2);
    const twoPageSrcDoc = buildDrawioPreviewSrcDoc(twoPageXml, '', false, 'tok-pages', 'nonce-pages');
    const scriptBlocks = Array.from(twoPageSrcDoc.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)).map((m) => m[1]!);
    const bridgeScript = scriptBlocks[scriptBlocks.length - 1]!;
    const posted: unknown[] = [];
    const fakeEl = document.createElement('div');
    const runner = new Function(
      'window',
      'document',
      bridgeScript,
    );
    const fakeWin = {
      parent: { postMessage: (msg: unknown) => posted.push(msg) },
      addEventListener: () => undefined,
      mxResources: { resources: {} },
      GraphViewer: {
        createViewerForElement: (_el: unknown, cb: (v: unknown) => void) => {
          cb({ currentPage: 0, diagrams: htmlCollectionDiagrams, addListener: () => undefined });
        },
      },
    };
    const fakeDoc = {
      addEventListener: () => undefined,
      getElementById: () => fakeEl,
      querySelectorAll: () => [],
      body: {},
      documentElement: {},
      activeElement: null,
    };
    runner(fakeWin, fakeDoc);
    expect(posted).toContainEqual({ __naraDrawioPreview: 'tok-pages', kind: 'ready', page: 0, pageCount: 2 });

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: { __naraDrawioPreview: 'wrong', kind: 'escape' },
        }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: { __naraDrawioPreview: token, kind: 'escape' },
        }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="View source"]')!.click());
    expect(container.querySelector('iframe.nara-fp-drawio-frame')).toBeNull();
    expect(container.querySelector('.nara-file-preview-source')?.textContent).toContain('<mxfile');
  });

  it('renders 3D GLB model viewer and falls back when WebGL is unavailable', async () => {
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:model-glb');
    URL.revokeObjectURL = vi.fn();
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as never);

    try {
      serveBytes(buildDemoGlbBytes(), 'model/gltf-binary');
      await openFile('assets/prism-crystal.glb');

      await waitFor(() => {
        expect(container.querySelector('model-viewer')).not.toBeNull();
      });
      const viewer = container.querySelector('model-viewer')!;
      expect(viewer.getAttribute('src')).toBe('blob:model-glb');

      const rotateBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Auto-rotate"]')!;
      expect(rotateBtn.getAttribute('aria-pressed')).toBe('false');
      act(() => rotateBtn.click());
      expect(rotateBtn.getAttribute('aria-pressed')).toBe('true');

      getContextSpy.mockImplementation((kind: string) => (kind === 'webgl' ? ({} as never) : null));
      serveBytes(buildDemoGlbBytes(), 'model/gltf-binary');
      await openFile('assets/no-webgl2.glb');
      await waitFor(() => {
        expect(container.querySelector('.nara-file-preview-status')?.textContent).toContain(
          'WebGL is unavailable in this browser',
        );
      });

      getContextSpy.mockImplementation((kind: string) => (kind === 'webgl2' ? ({} as never) : null));
      const multiGltf = new TextEncoder().encode(
        JSON.stringify({
          asset: { version: '2.0' },
          buffers: [{ uri: 'mesh.bin', byteLength: 4 }, { uri: 'buffer0', byteLength: 4 }],
        }),
      );
      const revokes: Array<ReturnType<typeof vi.fn>> = [];
      const createdBlobs: Blob[] = [];
      URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
        createdBlobs.push(blob as Blob);
        return `blob:rewritten-${createdBlobs.length}`;
      });
      const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async (_execId, fetchUrl) => {
        const revoke = vi.fn();
        revokes.push(revoke);
        if (fetchUrl.includes('mesh.bin')) {
          return { url: 'blob:sibling-bin', mimeType: 'application/octet-stream', size: 4, revoke };
        }
        if (fetchUrl.includes('buffer0')) {
          return { url: 'blob:sibling-extless', mimeType: 'application/octet-stream', size: 4, revoke };
        }
        return { url: 'blob:gltf-main', mimeType: 'model/gltf+json', size: multiGltf.byteLength, revoke };
      });
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(multiGltf as BodyInit));
      await openFile('assets/scene.gltf');
      await waitFor(() => {
        expect(container.querySelector('model-viewer')?.getAttribute('src')).toBe('blob:rewritten-1');
      });
      const siblingUrls = fetchSpy.mock.calls
        .map((call) => new URL(call[1]))
        .filter((u) => u.searchParams.get('path')?.endsWith('mesh.bin') || u.searchParams.get('path')?.endsWith('buffer0'));
      expect(siblingUrls).toHaveLength(2);
      for (const u of siblingUrls) {
        expect(u.searchParams.get('baseDir')).toBe('/Users/alice/demo/assets');
      }
      const rewrittenText = await createdBlobs[0]!.text();
      expect(rewrittenText).toContain('blob:sibling-bin');
      expect(rewrittenText).toContain('blob:sibling-extless');

      act(() => container.querySelector<HTMLButtonElement>('button[aria-label="View source"]')!.click());
      expect(container.querySelector('.nara-file-preview-source')?.textContent).toContain('mesh.bin');
      const fetchCallsBeforeReturn = vi.mocked(api.fetchRemoteMedia).mock.calls.length;
      act(() => container.querySelector<HTMLButtonElement>('button[aria-label="View rendered"]')!.click());
      expect(container.querySelector('model-viewer')?.getAttribute('src')).toBe('blob:rewritten-1');
      expect(vi.mocked(api.fetchRemoteMedia).mock.calls.length).toBe(fetchCallsBeforeReturn);

      const gltfTarget = resolveFilePreviewTarget('assets/revalidate.gltf', CTX)!;
      const simpleGltfBytes = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' } }));
      const fetchRevalidate = vi
        .spyOn(api, 'fetchRemoteMedia')
        .mockResolvedValue({ url: 'blob:gltf-reval', mimeType: 'model/gltf+json', size: simpleGltfBytes.byteLength });
      fetchRevalidate.mockClear();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(simpleGltfBytes.slice() as BodyInit));
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      try {
        act(() => {
          root.render(
            <I18nProvider>
              <FilePreviewPane target={gltfTarget} mediaContext={CTX} active={true} />
            </I18nProvider>,
          );
        });
        await waitFor(() => {
          expect(fetchRevalidate).toHaveBeenCalledTimes(1);
          expect(container.querySelector('model-viewer')?.getAttribute('src')).toBeTruthy();
        });
        act(() => {
          root.render(
            <I18nProvider>
              <FilePreviewPane target={gltfTarget} mediaContext={CTX} active={false} />
            </I18nProvider>,
          );
        });
        nowSpy.mockReturnValue(1_030_000);
        act(() => {
          root.render(
            <I18nProvider>
              <FilePreviewPane target={gltfTarget} mediaContext={CTX} active={true} />
            </I18nProvider>,
          );
        });
        await waitFor(() => {
          expect(fetchRevalidate).toHaveBeenCalledTimes(2);
        });

        const extGlbTarget = resolveFilePreviewTarget('assets/ext-reval.glb', CTX)!;
        const extJson = JSON.stringify({ asset: { version: '2.0' }, images: [{ uri: 'tex.png' }] });
        const extJsonBytes = new TextEncoder().encode(extJson);
        const extPaddedLen = (extJsonBytes.byteLength + 3) & ~3;
        const extGlbBytes = new Uint8Array(20 + extPaddedLen);
        const extGlbView = new DataView(extGlbBytes.buffer);
        extGlbView.setUint32(0, 0x46546c67, true);
        extGlbView.setUint32(4, 2, true);
        extGlbView.setUint32(8, extGlbBytes.byteLength, true);
        extGlbView.setUint32(12, extPaddedLen, true);
        extGlbView.setUint32(16, 0x4e4f534a, true);
        extGlbBytes.set(extJsonBytes, 20);
        for (let i = extJsonBytes.byteLength; i < extPaddedLen; i += 1) extGlbBytes[20 + i] = 0x20;
        let texFetches = 0;
        vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async (_execId, fetchUrl) => {
          if (fetchUrl.includes('tex.png')) {
            texFetches += 1;
            return { url: `blob:tex-${texFetches}`, mimeType: 'image/png', size: 4, revoke: vi.fn() };
          }
          return { url: 'blob:ext-glb-main', mimeType: 'model/gltf-binary', size: extGlbBytes.byteLength, revoke: vi.fn() };
        });
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.startsWith('blob:tex-')) return new Response(new Uint8Array([1, 2, 3, 4]) as BodyInit);
          return new Response(extGlbBytes.slice() as BodyInit);
        });
        nowSpy.mockReturnValue(2_000_000);
        act(() => {
          root.render(
            <I18nProvider>
              <FilePreviewPane key={extGlbTarget.fetchUrl} target={extGlbTarget} mediaContext={CTX} active={true} />
            </I18nProvider>,
          );
        });
        await waitFor(() => {
          expect(texFetches).toBe(1);
          expect(container.querySelector('model-viewer')?.getAttribute('src')).toBeTruthy();
        });
        act(() => {
          root.render(
            <I18nProvider>
              <FilePreviewPane key={extGlbTarget.fetchUrl} target={extGlbTarget} mediaContext={CTX} active={false} />
            </I18nProvider>,
          );
        });
        nowSpy.mockReturnValue(2_030_000);
        act(() => {
          root.render(
            <I18nProvider>
              <FilePreviewPane key={extGlbTarget.fetchUrl} target={extGlbTarget} mediaContext={CTX} active={true} />
            </I18nProvider>,
          );
        });
        await waitFor(() => {
          expect(texFetches).toBe(2);
        });
      } finally {
        nowSpy.mockRestore();
      }

      const largeGltfJson = JSON.stringify({
        asset: { version: '2.0', extras: { pad: 'x'.repeat(2_150_000) } },
      });
      const largeGltfBytes = new TextEncoder().encode(largeGltfJson);
      createdBlobs.length = 0;
      serveBytes(largeGltfBytes, 'model/gltf+json');
      await openFile('assets/huge.gltf', () => undefined, 12);
      await waitFor(() => {
        expect(container.querySelector('.nara-file-preview-status')?.textContent).toContain('View rendered');
      });
      const viewRenderedBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => btn.textContent?.trim() === 'View rendered',
      )!;
      expect(viewRenderedBtn).toBeDefined();
      act(() => viewRenderedBtn.click());
      await waitFor(() => {
        expect(container.querySelector('model-viewer')?.getAttribute('src')).toBe('blob:rewritten-1');
      });

      const glbJson = JSON.stringify({
        asset: { version: '2.0' },
        images: [{ uri: 'albedo.png' }],
      });
      const jsonBytes = new TextEncoder().encode(glbJson);
      const paddedLen = (jsonBytes.byteLength + 3) & ~3;
      const extGlb = new Uint8Array(20 + paddedLen);
      const extView = new DataView(extGlb.buffer);
      extView.setUint32(0, 0x46546c67, true);
      extView.setUint32(4, 2, true);
      extView.setUint32(8, extGlb.byteLength, true);
      extView.setUint32(12, paddedLen, true);
      extView.setUint32(16, 0x4e4f534a, true);
      extGlb.set(jsonBytes, 20);
      for (let i = jsonBytes.byteLength; i < paddedLen; i += 1) extGlb[20 + i] = 0x20;

      createdBlobs.length = 0;
      vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async (_execId, fetchUrl) => {
        if (fetchUrl.includes('albedo.png')) {
          return { url: 'blob:glb-albedo', mimeType: 'image/png', size: 16, revoke: vi.fn() };
        }
        return { url: 'blob:glb-main', mimeType: 'model/gltf-binary', size: extGlb.byteLength, revoke: vi.fn() };
      });
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(extGlb as BodyInit));
      await openFile('assets/textured.glb');
      await waitFor(() => {
        expect(container.querySelector('model-viewer')?.getAttribute('src')).toBe('blob:rewritten-1');
      });
      const rebuiltBytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer());
      const rebuiltView = new DataView(rebuiltBytes.buffer);
      const rebuiltJsonLen = rebuiltView.getUint32(12, true);
      const rebuiltJson = new TextDecoder('utf-8').decode(rebuiltBytes.subarray(20, 20 + rebuiltJsonLen));
      expect(rebuiltJson).toContain('blob:glb-albedo');
      act(() => root.render(null));
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('renders DesktopAudioCard and previewable .glb chips inside ToolMediaStrip', async () => {
    const wavBytes = buildDemoWavBytes(1);
    const revoke = vi.fn();
    const fetchMedia = vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({
      url: 'blob:demo-audio',
      mimeType: 'audio/wav',
      size: wavBytes.byteLength,
      revoke,
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const onPreviewFile = vi.fn();

    act(() => {
      root.render(
        <I18nProvider>
          <ToolMediaStrip
            media={[
              {
                kind: 'audio',
                url: 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Fbriefing.wav',
                name: 'briefing.wav',
              },
              {
                kind: 'file',
                url: 'cindy-media://blobs/deadbeef1234.glb',
                name: 'prism.glb',
              },
            ]}
            mediaContext={CTX}
            visible={true}
            onPreviewImage={vi.fn()}
            onPreviewFile={onPreviewFile}
          />
        </I18nProvider>,
      );
    });

    const audioCard = container.querySelector<HTMLElement>('[data-audio-card]')!;
    expect(audioCard).not.toBeNull();
    expect(audioCard.querySelector('.nara-audio-name')?.textContent).toBe('briefing.wav');

    const playBtn = audioCard.querySelector<HTMLButtonElement>('button[aria-label="Play"]')!;
    act(() => playBtn.click());
    await waitFor(() => {
      expect(fetchMedia).toHaveBeenCalledTimes(1);
      expect(audioCard.querySelector('audio')?.getAttribute('src')).toBe('blob:demo-audio');
    });

    const glbChip = container.querySelector<HTMLButtonElement>('button[title="prism.glb"]')!;
    expect(glbChip).not.toBeNull();
    act(() => glbChip.click());
    expect(onPreviewFile).toHaveBeenCalledWith(
      expect.objectContaining<Partial<FilePreviewTarget>>({
        kind: 'model',
        fileName: 'prism.glb',
      }),
    );

    act(() => root.unmount());
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('handles offline state, visibility abort, stale superseding, and error retry in DesktopAudioCard', async () => {
    let resolveFirst!: (value: { url: string; mimeType: string; size: number; revoke: () => void }) => void;
    let firstSignal: AbortSignal | undefined;
    const revokeFirst = vi.fn();
    const fetchMedia = vi.spyOn(api, 'fetchRemoteMedia').mockImplementationOnce(
      (_id, _url, opts) =>
        new Promise((resolve) => {
          firstSignal = opts?.signal;
          resolveFirst = resolve;
        }),
    );
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    const renderStrip = (online: boolean, visible: boolean, url = 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Fclip.wav') => {
      act(() => {
        root.render(
          <I18nProvider>
            <ToolMediaStrip
              media={[{ kind: 'audio', url, name: 'clip.wav' }]}
              mediaContext={{ ...CTX, executorOnline: online }}
              visible={visible}
              onPreviewImage={vi.fn()}
            />
          </I18nProvider>,
        );
      });
    };

    renderStrip(false, true);
    expect(container.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.disabled).toBe(true);

    renderStrip(true, true);
    act(() => container.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
    expect(fetchMedia).toHaveBeenCalledTimes(1);

    renderStrip(true, false);
    expect(firstSignal?.aborted).toBe(true);
    resolveFirst({ url: 'blob:stale', mimeType: 'audio/wav', size: 100, revoke: revokeFirst });
    await act(async () => {
      await Promise.resolve();
    });
    expect(revokeFirst).toHaveBeenCalledTimes(1);

    fetchMedia.mockRejectedValueOnce(new Error('network blip'));
    renderStrip(true, true);
    act(() => container.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
    await waitFor(() => {
      expect(container.querySelector('.nara-audio-time')?.textContent).toBe('Load failed');
    });

    const revokeOk = vi.fn();
    fetchMedia.mockResolvedValueOnce({ url: 'blob:ok-audio', mimeType: 'audio/wav', size: 120, revoke: revokeOk });
    act(() => container.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
    await waitFor(() => {
      expect(container.querySelector('audio')?.getAttribute('src')).toBe('blob:ok-audio');
    });

    renderStrip(false, true);
    expect(container.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.disabled).toBe(false);
    expect(container.querySelector<HTMLButtonElement>('.nara-audio-dl-btn')!.disabled).toBe(false);
  });

  it('cancels superseded and backgrounded pending autoplay requests across DesktopAudioCard tracks', async () => {
    let resolveA!: (value: { url: string; mimeType: string; size: number; revoke: () => void }) => void;
    let resolveB!: (value: { url: string; mimeType: string; size: number; revoke: () => void }) => void;
    const playedSrcs: string[] = [];
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      playedSrcs.push(this.getAttribute('src') ?? '');
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(api, 'fetchRemoteMedia')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveB = resolve;
          }),
      );

    act(() => {
      root.render(
        <I18nProvider>
          <ToolMediaStrip
            media={[
              { kind: 'audio', url: 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Fa.wav', name: 'a.wav' },
              { kind: 'audio', url: 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Fb.wav', name: 'b.wav' },
            ]}
            mediaContext={CTX}
            visible={true}
            onPreviewImage={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('.nara-audio-play-btn'));
    expect(buttons).toHaveLength(2);
    act(() => buttons[0]!.click());
    act(() => buttons[1]!.click());

    await act(async () => {
      resolveB({ url: 'blob:track-b', mimeType: 'audio/wav', size: 64, revoke: vi.fn() });
      await Promise.resolve();
    });
    await act(async () => {
      resolveA({ url: 'blob:track-a', mimeType: 'audio/wav', size: 64, revoke: vi.fn() });
      await Promise.resolve();
    });
    expect(playedSrcs).toEqual(['blob:track-b']);

    let resolveHidden!: (value: { url: string; mimeType: string; size: number; revoke: () => void }) => void;
    vi.spyOn(api, 'fetchRemoteMedia').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHidden = resolve;
        }),
    );
    act(() => {
      root.render(
        <I18nProvider>
          <ToolMediaStrip
            media={[{ kind: 'audio', url: 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Fc.wav', name: 'c.wav' }]}
            mediaContext={CTX}
            visible={true}
            onPreviewImage={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    act(() => container.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    try {
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => {
        resolveHidden({ url: 'blob:track-c', mimeType: 'audio/wav', size: 64, revoke: vi.fn() });
        await Promise.resolve();
      });
      expect(playedSrcs).toEqual(['blob:track-b']);
    } finally {
      if (origHidden) Object.defineProperty(document, 'hidden', origHidden);
      else delete (document as unknown as Record<string, unknown>).hidden;
    }

    const demoWav = demoFileBinary('xdt-audio://open?path=%2Fworkspace%2Fruncindy-docs%2Faudio%2Fbriefing-summary.wav');
    expect(demoWav?.mimeType).toBe('audio/wav');
    expect(demoWav?.bytes.byteLength).toBeGreaterThan(44);
  });

  it('renews expired HTTPS audio URLs before replaying or downloading', async () => {
    const fetchMedia = vi
      .spyOn(api, 'fetchRemoteMedia')
      .mockResolvedValueOnce({
        url: 'https://oss.example.test/expired.wav',
        mimeType: 'audio/wav',
        size: 120,
        expiresAt: Date.now() - 1000,
      })
      .mockResolvedValueOnce({
        url: 'https://oss.example.test/fresh.wav',
        mimeType: 'audio/wav',
        size: 120,
        expiresAt: Date.now() + 60_000,
      });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    act(() => {
      root.render(
        <I18nProvider>
          <ToolMediaStrip
            media={[{ kind: 'audio', url: 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Foss.wav', name: 'oss.wav' }]}
            mediaContext={CTX}
            visible={true}
            onPreviewImage={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    act(() => container.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
    await waitFor(() => {
      expect(container.querySelector('audio')?.getAttribute('src')).toBe('https://oss.example.test/expired.wav');
    });

    const audioEl = container.querySelector<HTMLAudioElement>('audio')!;
    Object.defineProperty(audioEl, 'duration', { value: 60, configurable: true });
    audioEl.currentTime = 24;
    act(() => {
      audioEl.dispatchEvent(new Event('loadedmetadata'));
      audioEl.dispatchEvent(new Event('timeupdate'));
    });

    act(() => container.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
    await waitFor(() => {
      expect(fetchMedia).toHaveBeenCalledTimes(2);
      expect(container.querySelector('audio')?.getAttribute('src')).toBe('https://oss.example.test/fresh.wav');
    });

    audioEl.currentTime = 0;
    Object.defineProperty(audioEl, 'duration', { value: Number.NaN, configurable: true });
    act(() => {
      audioEl.dispatchEvent(new Event('durationchange'));
    });
    expect(audioEl.currentTime).toBe(0);

    Object.defineProperty(audioEl, 'duration', { value: 60, configurable: true });
    act(() => {
      audioEl.dispatchEvent(new Event('loadedmetadata'));
    });
    expect(audioEl.currentTime).toBe(24);

    const pauseSpy = vi.spyOn(audioEl, 'pause');
    Object.defineProperty(audioEl, 'paused', { value: false, configurable: true });
    act(() => {
      audioEl.dispatchEvent(new Event('play'));
    });
    act(() => {
      root.render(
        <I18nProvider>
          <ToolMediaStrip
            media={[{ kind: 'audio', url: 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Foss.wav', name: 'oss.wav' }]}
            mediaContext={{ ...CTX, executorOnline: false }}
            visible={true}
            onPreviewImage={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    const pauseBtn = container.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!;
    expect(pauseBtn.disabled).toBe(false);
    act(() => pauseBtn.click());
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(fetchMedia).toHaveBeenCalledTimes(2);
  });

  it('reloads and restarts audio playback when a retry after error returns the same data URL', async () => {
    const dataUrl = 'data:audio/wav;base64,UklGRg==';
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const loadSpy = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({
      url: dataUrl,
      mimeType: 'audio/wav',
      size: 64,
    });

    act(() => {
      root.render(
        <I18nProvider>
          <ToolMediaStrip
            media={[{ kind: 'audio', url: 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Finline.wav', name: 'inline.wav' }]}
            mediaContext={CTX}
            visible={true}
            onPreviewImage={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    act(() => container.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
    await waitFor(() => {
      expect(playSpy).toHaveBeenCalledTimes(1);
    });

    const audioEl = container.querySelector<HTMLAudioElement>('audio')!;
    act(() => {
      audioEl.dispatchEvent(new Event('error'));
    });
    expect(container.querySelector('.nara-audio-time')?.textContent).toBe('Load failed');

    act(() => container.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
    await waitFor(() => {
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(playSpy).toHaveBeenCalledTimes(2);
    });

    const origReadyState = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'readyState');
    const origDuration = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'duration');
    Object.defineProperty(HTMLMediaElement.prototype, 'readyState', { value: 2, configurable: true });
    Object.defineProperty(HTMLMediaElement.prototype, 'duration', { value: 45, configurable: true });
    try {
      act(() => {
        root.render(
          <I18nProvider>
            <ToolMediaStrip
              media={[{ kind: 'audio', url: 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Ffast.wav', name: 'fast.wav' }]}
              mediaContext={CTX}
              visible={true}
              onPreviewImage={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      act(() => container.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
      await waitFor(() => {
        expect(container.querySelector('.nara-audio-time')?.textContent).toBe('0:00 / 0:45');
        expect(container.querySelector<HTMLInputElement>('.nara-audio-scrubber')!.disabled).toBe(false);
      });
    } finally {
      if (origReadyState) Object.defineProperty(HTMLMediaElement.prototype, 'readyState', origReadyState);
      else delete (HTMLMediaElement.prototype as unknown as Record<string, unknown>).readyState;
      if (origDuration) Object.defineProperty(HTMLMediaElement.prototype, 'duration', origDuration);
      else delete (HTMLMediaElement.prototype as unknown as Record<string, unknown>).duration;
    }
  });

  it('bounds retained audio blobs across playback cards and restores playback position after eviction', async () => {
    const revokes = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
    let callIdx = 0;
    vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async () => {
      const idx = callIdx;
      callIdx += 1;
      return {
        url: `blob:track-${idx + 1}`,
        mimeType: 'audio/wav',
        size: 128,
        revoke: revokes[idx]!,
      };
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    const media = [
      { kind: 'audio' as const, url: 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Ft1.wav', name: 't1.wav' },
      { kind: 'audio' as const, url: 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Ft2.wav', name: 't2.wav' },
      { kind: 'audio' as const, url: 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Ft3.wav', name: 't3.wav' },
    ];
    act(() => {
      root.render(
        <I18nProvider>
          <ToolMediaStrip media={media} mediaContext={CTX} visible={true} onPreviewImage={vi.fn()} />
        </I18nProvider>,
      );
    });

    const cards = Array.from(container.querySelectorAll<HTMLElement>('[data-audio-card]'));
    expect(cards).toHaveLength(3);

    act(() => cards[0]!.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
    await waitFor(() => {
      expect(cards[0]!.querySelector('audio')?.getAttribute('src')).toBe('blob:track-1');
    });
    const audio1 = cards[0]!.querySelector<HTMLAudioElement>('audio')!;
    Object.defineProperty(audio1, 'duration', { value: 60, configurable: true });
    audio1.currentTime = 19;
    act(() => {
      audio1.dispatchEvent(new Event('loadedmetadata'));
      audio1.dispatchEvent(new Event('timeupdate'));
    });

    act(() => cards[1]!.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
    await waitFor(() => {
      expect(cards[1]!.querySelector('audio')?.getAttribute('src')).toBe('blob:track-2');
    });
    expect(revokes[0]).not.toHaveBeenCalled();

    act(() => cards[2]!.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
    await waitFor(() => {
      expect(cards[2]!.querySelector('audio')?.getAttribute('src')).toBe('blob:track-3');
    });
    expect(revokes[0]).toHaveBeenCalledTimes(1);
    expect(cards[0]!.querySelector('audio')).toBeNull();
    expect(cards[0]!.querySelector('.nara-audio-time')?.textContent).toBe('0:19 / 1:00');

    act(() => cards[0]!.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
    await waitFor(() => {
      expect(cards[0]!.querySelector('audio')?.getAttribute('src')).toBe('blob:track-4');
    });
    const restoredAudio1 = cards[0]!.querySelector<HTMLAudioElement>('audio')!;
    Object.defineProperty(restoredAudio1, 'duration', { value: 60, configurable: true });
    act(() => {
      restoredAudio1.dispatchEvent(new Event('loadedmetadata'));
    });
    expect(restoredAudio1.currentTime).toBe(19);
  });

  it('aborts superseded audio fetches without evicting the latest track and surfaces autoplay rejections', async () => {
    const resolvers: Array<(v: { url: string; mimeType: string; size: number; revoke: () => void }) => void> = [];
    const signals: Array<AbortSignal | undefined> = [];
    const revokes = [vi.fn(), vi.fn(), vi.fn()];
    vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(
      (_id, _url, opts) =>
        new Promise((resolve) => {
          signals.push(opts?.signal);
          resolvers.push(resolve);
        }),
    );
    const notAllowed = new Error('Autoplay blocked');
    notAllowed.name = 'NotAllowedError';
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockRejectedValueOnce(notAllowed)
      .mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    const media = [
      { kind: 'audio' as const, url: 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Fs1.wav', name: 's1.wav' },
      { kind: 'audio' as const, url: 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Fs2.wav', name: 's2.wav' },
      { kind: 'audio' as const, url: 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Fs3.wav', name: 's3.wav' },
    ];
    act(() => {
      root.render(
        <I18nProvider>
          <ToolMediaStrip media={media} mediaContext={CTX} visible={true} onPreviewImage={vi.fn()} />
        </I18nProvider>,
      );
    });
    const cards = Array.from(container.querySelectorAll<HTMLElement>('[data-audio-card]'));
    act(() => cards[0]!.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
    act(() => cards[1]!.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
    act(() => cards[2]!.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());

    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(true);
    expect(signals[2]?.aborted).toBe(false);
    expect(cards[0]!.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.getAttribute('aria-busy')).toBeNull();
    expect(cards[1]!.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.getAttribute('aria-busy')).toBeNull();

    await act(async () => {
      resolvers[2]!({ url: 'blob:s3', mimeType: 'audio/wav', size: 64, revoke: revokes[2]! });
      await Promise.resolve();
    });
    await act(async () => {
      resolvers[0]!({ url: 'blob:s1', mimeType: 'audio/wav', size: 64, revoke: revokes[0]! });
      resolvers[1]!({ url: 'blob:s2', mimeType: 'audio/wav', size: 64, revoke: revokes[1]! });
      await Promise.resolve();
    });

    expect(revokes[0]).toHaveBeenCalledTimes(1);
    expect(revokes[1]).toHaveBeenCalledTimes(1);
    expect(revokes[2]).not.toHaveBeenCalled();
    expect(cards[2]!.querySelector('audio')?.getAttribute('src')).toBe('blob:s3');
    await waitFor(() => {
      expect(cards[2]!.querySelector('.nara-audio-time')?.textContent).toBe('Tap to play');
    });

    act(() => cards[2]!.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
    await waitFor(() => {
      expect(playSpy).toHaveBeenCalledTimes(2);
      expect(cards[2]!.querySelector('.nara-audio-time')?.textContent).toBe('0:00 / 0:00');
    });

    const demoXls = demoFileBinary('xdt-file://open?path=%2Fworkspace%2Fruncindy-docs%2Fdata%2Flegacy-ledger.xls');
    expect(demoXls?.mimeType).toBe('application/vnd.ms-excel');
    expect(demoXls?.bytes.byteLength).toBe(512);
  });

  it('defers XLSX worksheet parsing while inactive and parses once activated', async () => {
    const bytes = buildDemoXlsxBytes();
    act(() => {
      root.render(
        <I18nProvider>
          <XlsxPreviewPane
            active={false}
            bytes={bytes}
            fileName="metrics.xlsx"
            onDownload={() => undefined}
            downloadDisabled={false}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(container.querySelector('.nara-fp-table')).toBeNull();
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(0);

    act(() => {
      root.render(
        <I18nProvider>
          <XlsxPreviewPane
            active={true}
            bytes={bytes}
            fileName="metrics.xlsx"
            onDownload={() => undefined}
            downloadDisabled={false}
          />
        </I18nProvider>,
      );
    });
    await waitFor(() => {
      expect(container.querySelector('.nara-fp-table')?.textContent).toContain('us-west');
    });

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs).toHaveLength(2);
    act(() => tabs[1]!.click());
    act(() => tabs[0]!.click());
    await waitFor(() => {
      expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
      expect(container.querySelector('.nara-fp-table')?.textContent).toContain('us-west');
    });
  });

  it('keeps the active model-viewer src intact across rotating signed HTTPS URLs, configures zero model cache, and uses viewer.zoom()', async () => {
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as never);
    let urlCounter = 0;
    URL.createObjectURL = vi.fn(() => {
      urlCounter += 1;
      return `blob:created-${urlCounter}`;
    });
    URL.revokeObjectURL = vi.fn();

    try {
      const gltfBytes = new TextEncoder().encode(
        JSON.stringify({
          asset: { version: '2.0' },
          buffers: [{ uri: 'mesh.bin', byteLength: 4 }],
        }),
      );
      let depPayload = new Uint8Array([1, 2, 3, 4]);
      let failHttp = false;
      let sigVersion = 0;
      vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async () => {
        sigVersion += 1;
        return {
          url: `https://oss.example.test/mesh.bin?sig=${sigVersion}`,
          mimeType: 'application/octet-stream',
          size: depPayload.byteLength,
        };
      });
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        failHttp ? new Response(null, { status: 500 }) : new Response(depPayload.slice() as BodyInit),
      );

      const renderModel = (mediaRevision: number) => {
        act(() => {
          root.render(
            <I18nProvider>
              <ModelPreviewPane
                active={true}
                visible={true}
                bytes={gltfBytes}
                fingerprint="fp-gltf"
                fileName="scene.gltf"
                absDir="/Users/alice/demo/assets"
                mediaContext={CTX}
                mediaRevision={mediaRevision}
                onDownload={() => undefined}
                downloadDisabled={false}
              />
            </I18nProvider>,
          );
        });
      };

      renderModel(0);
      let initialSrc = '';
      await waitFor(() => {
        initialSrc = container.querySelector('model-viewer')?.getAttribute('src') ?? '';
        expect(initialSrc).toMatch(/^blob:created-/);
      });
      const viewerCtor = customElements.get('model-viewer') as unknown as { modelCacheSize: number };
      expect(viewerCtor.modelCacheSize).toBe(0);

      const viewerEl = container.querySelector('model-viewer') as unknown as { zoom: ReturnType<typeof vi.fn> };
      act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!.click());
      act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Zoom out"]')!.click());
      expect(viewerEl.zoom).toHaveBeenNthCalledWith(1, 3);
      expect(viewerEl.zoom).toHaveBeenNthCalledWith(2, -3);

      renderModel(1);
      await waitFor(() => {
        expect(sigVersion).toBe(2);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(container.querySelector('model-viewer')?.getAttribute('src')).toBe(initialSrc);

      failHttp = true;
      renderModel(2);
      await waitFor(() => {
        expect(sigVersion).toBe(3);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(container.querySelector('model-viewer')?.getAttribute('src')).toBe(initialSrc);

      failHttp = false;
      depPayload = new Uint8Array([9, 8, 7, 6]);
      renderModel(3);
      await waitFor(() => {
        const updatedSrc = container.querySelector('model-viewer')?.getAttribute('src') ?? '';
        expect(updatedSrc).not.toBe(initialSrc);
        expect(updatedSrc).toMatch(/^blob:created-/);
      });
      act(() => root.render(null));
    } finally {
      getContextSpy.mockRestore();
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('rejects escaping or absolute model external resource URIs without fetching and scopes valid siblings with baseDir', async () => {
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    let blobSeq = 0;
    URL.createObjectURL = vi.fn(() => `blob:scoped-${++blobSeq}`);
    URL.revokeObjectURL = vi.fn();
    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockImplementation((kind: string) => (kind === 'webgl2' ? ({} as never) : null));

    try {
      const rejectedUris = [
        '../../private/report.csv',
        '../assets/mesh.bin',
        'sub/../../private/report.csv',
        '/etc/passwd',
        'C:\\secret.bin',
        'C:/secret.bin',
        'C:secret.bin',
        '~/secret.bin',
        '~\\secret.bin',
        '\\\\server\\share\\secret.bin',
        '//server/share/secret.bin',
        '%2e%2e/%2e%2e/private/report.csv',
        '%2fetc%2fpasswd',
        '%5c%5cserver%5cshare%5csecret.bin',
        'file:///etc/passwd',
        'file%3a///etc/passwd',
        'mesh.bin%00.png',
        '.',
        'textures/',
      ];

      const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({
        url: 'blob:unexpected',
        mimeType: 'application/octet-stream',
        size: 4,
        revoke: vi.fn(),
      });

      let caseIdx = 0;
      for (const badUri of rejectedUris) {
        fetchSpy.mockClear();
        const bytes = new TextEncoder().encode(
          JSON.stringify({
            asset: { version: '2.0' },
            buffers: [{ uri: badUri, byteLength: 4 }],
          }),
        );
        caseIdx += 1;
        act(() => {
          root.render(
            <I18nProvider>
              <ModelPreviewPane
                key={`bad-${caseIdx}`}
                active={true}
                visible={true}
                bytes={bytes}
                fingerprint={`fp-bad-${caseIdx}`}
                fileName="untrusted.gltf"
                absDir="/Users/alice/demo/assets"
                mediaContext={CTX}
                onDownload={() => undefined}
                downloadDisabled={false}
              />
            </I18nProvider>,
          );
        });
        await waitFor(() => {
          expect(container.querySelector('.nara-file-preview-status')?.textContent).toContain(
            'Could not load this 3D model',
          );
        });
        expect(fetchSpy).not.toHaveBeenCalled();
      }

      fetchSpy.mockClear();
      const mixedBytes = new TextEncoder().encode(
        JSON.stringify({
          asset: { version: '2.0' },
          buffers: [{ uri: 'a-mesh.bin', byteLength: 4 }, { uri: 'textures/../../private/report.csv', byteLength: 4 }],
        }),
      );
      act(() => {
        root.render(
          <I18nProvider>
            <ModelPreviewPane
              key="mixed-escape"
              active={true}
              visible={true}
              bytes={mixedBytes}
              fingerprint="fp-mixed"
              fileName="mixed.gltf"
              absDir="/Users/alice/demo/assets"
              mediaContext={CTX}
              onDownload={() => undefined}
              downloadDisabled={false}
            />
          </I18nProvider>,
        );
      });
      await waitFor(() => {
        expect(container.querySelector('.nara-file-preview-status')?.textContent).toContain(
          'Could not load this 3D model',
        );
      });
      expect(fetchSpy).not.toHaveBeenCalled();

      for (const missingDir of [undefined, '', '   ', 'relative/assets']) {
        fetchSpy.mockClear();
        const bytes = new TextEncoder().encode(
          JSON.stringify({
            asset: { version: '2.0' },
            buffers: [{ uri: 'mesh.bin', byteLength: 4 }],
          }),
        );
        caseIdx += 1;
        act(() => {
          root.render(
            <I18nProvider>
              <ModelPreviewPane
                key={`nodir-${caseIdx}`}
                active={true}
                visible={true}
                bytes={bytes}
                fingerprint={`fp-nodir-${caseIdx}`}
                fileName="orphan.gltf"
                absDir={missingDir}
                mediaContext={CTX}
                onDownload={() => undefined}
                downloadDisabled={false}
              />
            </I18nProvider>,
          );
        });
        await waitFor(() => {
          expect(container.querySelector('.nara-file-preview-status')?.textContent).toContain(
            'Could not load this 3D model',
          );
        });
        expect(fetchSpy).not.toHaveBeenCalled();
      }

      const validGltfBytes = new TextEncoder().encode(
        JSON.stringify({
          asset: { version: '2.0' },
          buffers: [
            { uri: 'mesh.bin', byteLength: 4 },
            { uri: './sub/../mesh.bin', byteLength: 4 },
          ],
          images: [{ uri: 'textures/albedo.png' }],
        }),
      );
      const seenFetchUrls: URL[] = [];
      fetchSpy.mockReset();
      fetchSpy.mockImplementation(async (_execId, fetchUrl) => {
        seenFetchUrls.push(new URL(fetchUrl));
        return {
          url: `blob:ok-${seenFetchUrls.length}`,
          mimeType: 'application/octet-stream',
          size: 4,
          revoke: vi.fn(),
        };
      });
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () => new Response(new Uint8Array([1, 2, 3, 4]) as BodyInit),
      );

      act(() => {
        root.render(
          <I18nProvider>
            <ModelPreviewPane
              key="valid-posix"
              active={true}
              visible={true}
              bytes={validGltfBytes}
              fingerprint="fp-valid-posix"
              fileName="scene.gltf"
              absDir="/Users/alice/demo/assets"
              mediaContext={CTX}
              onDownload={() => undefined}
              downloadDisabled={false}
            />
          </I18nProvider>,
        );
      });
      await waitFor(() => {
        expect(container.querySelector('model-viewer')?.getAttribute('src')).toMatch(/^blob:scoped-/);
      });
      expect(seenFetchUrls).toHaveLength(3);
      expect(seenFetchUrls.map((u) => u.searchParams.get('path')).sort()).toEqual([
        '/Users/alice/demo/assets/mesh.bin',
        '/Users/alice/demo/assets/mesh.bin',
        '/Users/alice/demo/assets/textures/albedo.png',
      ]);
      for (const u of seenFetchUrls) {
        expect(u.protocol).toBe('xdt-file:');
        expect(u.searchParams.get('baseDir')).toBe('/Users/alice/demo/assets');
        expect(Number(u.searchParams.get('maxBytes'))).toBeGreaterThan(0);
      }

      const winCtx: DesktopMediaContext = {
        executorId: 'dev-win',
        executorOnline: true,
        workingDir: 'C:\\Users\\alice',
        projectDir: 'C:\\Users\\alice',
        sessionId: 'sess-win',
      };
      const winAbsDir = 'C:\\Users\\alice\\models';
      for (const badWinUri of [
        '..\\secret.bin',
        'sub\\..\\..\\secret.bin',
        'D:\\other\\mesh.bin',
        'C:secret.bin',
        '/etc/passwd',
        'mesh.bin:stream',
        'mesh.bin ',
      ]) {
        expect(resolveScopedRelativeMediaUrl(badWinUri, winAbsDir, winCtx, 4096)).toBeNull();
      }
      const winSibling = new URL(resolveScopedRelativeMediaUrl('mesh.bin', winAbsDir, winCtx, 4096)!);
      expect(winSibling.searchParams.get('path')).toBe('C:\\Users\\alice\\models\\mesh.bin');
      expect(winSibling.searchParams.get('baseDir')).toBe('C:\\Users\\alice\\models');
      expect(winSibling.searchParams.get('maxBytes')).toBe('4096');

      const winNested = new URL(resolveScopedRelativeMediaUrl('textures\\albedo.png', winAbsDir, winCtx, 4096)!);
      expect(winNested.searchParams.get('path')).toBe('C:\\Users\\alice\\models\\textures\\albedo.png');
      expect(winNested.searchParams.get('baseDir')).toBe('C:\\Users\\alice\\models');

      const winSubBack = new URL(resolveScopedRelativeMediaUrl('./sub/../textures/normal.png', winAbsDir, winCtx, 4096)!);
      expect(winSubBack.searchParams.get('path')).toBe('C:\\Users\\alice\\models\\textures\\normal.png');
      expect(winSubBack.searchParams.get('baseDir')).toBe('C:\\Users\\alice\\models');

      const winRootTarget = resolveFilePreviewTarget('C:\\scene.gltf', winCtx)!;
      expect(winRootTarget.absDir).toBe('C:\\');
      const winRootSibling = new URL(resolveScopedRelativeMediaUrl('mesh.bin', winRootTarget.absDir, winCtx, 1024)!);
      expect(winRootSibling.searchParams.get('path')).toBe('C:\\mesh.bin');
      expect(winRootSibling.searchParams.get('baseDir')).toBe('C:\\');
      expect(winRootSibling.searchParams.get('maxBytes')).toBe('1024');

      const sshCtx: DesktopMediaContext = {
        executorId: 'dev-mac',
        executorOnline: true,
        workingDir: '/home/alice/proj',
        sessionId: 'sess-ssh',
        remoteHostId: 'host-1',
      };
      const sshSibling = new URL(resolveScopedRelativeMediaUrl('textures/albedo.png', '/home/alice/proj/assets', sshCtx, 2048)!);
      expect(sshSibling.searchParams.get('path')).toBe('/home/alice/proj/assets/textures/albedo.png');
      expect(sshSibling.searchParams.get('baseDir')).toBe('/home/alice/proj/assets');
      expect(sshSibling.searchParams.get('remoteHostId')).toBe('host-1');
      expect(resolveScopedRelativeMediaUrl('mesh.bin', '/etc', sshCtx, 2048)).toBeNull();
      expect(resolveScopedRelativeMediaUrl('mesh.bin', winAbsDir, sshCtx, 2048)).toBeNull();
      expect(resolveScopedRelativeMediaUrl('mesh.bin', '/Users/alice/demo/assets', CTX, 0)).toBeNull();
      expect(resolveScopedRelativeMediaUrl('mesh.bin', '/Users/alice/demo/assets', CTX, -1)).toBeNull();

      act(() => root.render(null));
    } finally {
      getContextSpy.mockRestore();
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('aborts in-flight fetch, releases blob lease, and preserves playback position when browser tab hides in DesktopAudioCard', async () => {
    const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    const setDocHidden = (hidden: boolean) => {
      Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
    };

    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    let inflightSignal: AbortSignal | undefined;
    let resolveInflight!: (value: { url: string; mimeType: string; size: number; revoke: () => void }) => void;
    const revokeInflight = vi.fn();
    const revokeFirst = vi.fn();
    const revokeSecond = vi.fn();
    const fetchSpy = vi
      .spyOn(api, 'fetchRemoteMedia')
      .mockImplementationOnce(
        (_id, _url, opts) =>
          new Promise((resolve) => {
            inflightSignal = opts?.signal;
            resolveInflight = resolve;
          }),
      )
      .mockResolvedValueOnce({ url: 'blob:audio-pos-1', mimeType: 'audio/wav', size: 64, revoke: revokeFirst })
      .mockResolvedValueOnce({ url: 'blob:audio-pos-2', mimeType: 'audio/wav', size: 64, revoke: revokeSecond });

    try {
      Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      act(() => {
        root.render(
          <I18nProvider>
            <ToolMediaStrip
              media={[{ kind: 'audio', url: 'xdt-audio://open?path=%2FUsers%2Falice%2Fdemo%2Fpos.wav', name: 'pos.wav' }]}
              mediaContext={CTX}
              visible={true}
              onPreviewImage={vi.fn()}
            />
          </I18nProvider>,
        );
      });

      act(() => container.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      setDocHidden(true);
      expect(inflightSignal?.aborted).toBe(true);
      await act(async () => {
        resolveInflight({ url: 'blob:aborted', mimeType: 'audio/wav', size: 64, revoke: revokeInflight });
        await Promise.resolve();
      });
      expect(revokeInflight).toHaveBeenCalledTimes(1);
      expect(container.querySelector('audio')).toBeNull();

      setDocHidden(false);
      act(() => container.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
      await waitFor(() => {
        expect(container.querySelector('audio')?.getAttribute('src')).toBe('blob:audio-pos-1');
      });

      const firstAudio = container.querySelector<HTMLAudioElement>('audio')!;
      Object.defineProperty(firstAudio, 'duration', { value: 60, configurable: true });
      firstAudio.currentTime = 12.5;
      act(() => {
        firstAudio.dispatchEvent(new Event('loadedmetadata'));
        firstAudio.dispatchEvent(new Event('timeupdate'));
      });
      expect(container.querySelector('.nara-audio-time')?.textContent).toBe('0:12 / 1:00');

      setDocHidden(true);
      expect(revokeFirst).toHaveBeenCalledTimes(1);
      expect(container.querySelector('audio')).toBeNull();
      expect(container.querySelector('.nara-audio-time')?.textContent).toBe('0:12 / 1:00');

      setDocHidden(false);
      act(() => container.querySelector<HTMLButtonElement>('.nara-audio-play-btn')!.click());
      await waitFor(() => {
        expect(container.querySelector('audio')?.getAttribute('src')).toBe('blob:audio-pos-2');
      });

      const secondAudio = container.querySelector<HTMLAudioElement>('audio')!;
      Object.defineProperty(secondAudio, 'duration', { value: 60, configurable: true });
      act(() => {
        secondAudio.dispatchEvent(new Event('loadedmetadata'));
      });
      expect(secondAudio.currentTime).toBe(12.5);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    } finally {
      if (origHidden) Object.defineProperty(document, 'hidden', origHidden);
      else delete (document as unknown as Record<string, unknown>).hidden;
    }
  });

  it('preserves compound .drawio.xml preview classification in ToolMediaStrip when display name only shares .xml', () => {
    const onPreviewFile = vi.fn();
    act(() => {
      root.render(
        <I18nProvider>
          <ToolMediaStrip
            media={[
              { kind: 'file', url: '/Users/alice/demo/arch.drawio.xml', name: '架构.xml' },
              { kind: 'file', url: 'cindy-media://blobs/deadbeef.xml', name: 'flow.drawio.xml' },
            ]}
            mediaContext={CTX}
            visible={true}
            onPreviewImage={vi.fn()}
            onPreviewFile={onPreviewFile}
          />
        </I18nProvider>,
      );
    });

    const chips = Array.from(container.querySelectorAll<HTMLButtonElement>('button.nara-msg-attach-chip'));
    expect(chips).toHaveLength(2);
    expect(chips[0]!.textContent).toContain('架构.xml');
    expect(chips[1]!.textContent).toContain('flow.drawio.xml');

    act(() => chips[0]!.click());
    act(() => chips[1]!.click());
    expect(onPreviewFile.mock.calls.map(([target]) => [target.fileName, target.kind])).toEqual([
      ['arch.drawio.xml', 'drawio'],
      ['flow.drawio.xml', 'drawio'],
    ]);
  });

  it('defers DrawioPreviewPane runtime fetch while hidden, aborts pending init on hide, and preserves ready state across hide/show', async () => {
    resetDrawioRuntimeCacheForTests();
    const runtimeGzip = pako.gzip('window.GraphViewer={createViewerForElement:function(){}};');
    let firstSignal: AbortSignal | undefined;
    let resolveFirstFetch!: (res: Response) => void;
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(
        (_input, init) =>
          new Promise((resolve) => {
            firstSignal = init?.signal ?? undefined;
            resolveFirstFetch = resolve;
          }),
      )
      .mockResolvedValueOnce(new Response(runtimeGzip as BodyInit));

    const renderDrawio = (active: boolean) => {
      act(() => {
        root.render(
          <I18nProvider>
            <DrawioPreviewPane
              active={active}
              xml={DEMO_DRAWIO_XML}
              fileName="architecture.drawio"
              onDownload={() => undefined}
              downloadDisabled={false}
            />
          </I18nProvider>,
        );
      });
    };

    try {
      renderDrawio(false);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(container.querySelector('iframe.nara-fp-drawio-frame')).toBeNull();

      renderDrawio(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      renderDrawio(false);
      expect(firstSignal?.aborted).toBe(true);
      await act(async () => {
        resolveFirstFetch(new Response(runtimeGzip as BodyInit));
        await Promise.resolve();
      });
      expect(container.querySelector('iframe.nara-fp-drawio-frame')).toBeNull();

      renderDrawio(true);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      await waitFor(() => {
        expect(container.querySelector('iframe.nara-fp-drawio-frame')).not.toBeNull();
      });

      const iframe = container.querySelector<HTMLIFrameElement>('iframe.nara-fp-drawio-frame')!;
      const token = /var T="([^"]+)"/.exec(iframe.getAttribute('srcdoc') ?? '')![1]!;
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: { __naraDrawioPreview: token, kind: 'ready', page: 0, pageCount: 2 },
          }),
        );
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: { __naraDrawioPreview: token, kind: 'page', page: 1, pageCount: 2 },
          }),
        );
      });
      expect(container.querySelector('[data-drawio-page-counter]')?.textContent).toBe('2 / 2');

      renderDrawio(false);
      expect(container.querySelector('iframe.nara-fp-drawio-frame')).toBe(iframe);
      expect(container.querySelector('[data-drawio-page-counter]')?.textContent).toBe('2 / 2');

      renderDrawio(true);
      expect(container.querySelector('iframe.nara-fp-drawio-frame')).toBe(iframe);
      expect(container.querySelector('[data-drawio-page-counter]')?.textContent).toBe('2 / 2');
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      renderDrawio(false);
      act(() => {
        root.render(
          <I18nProvider>
            <DrawioPreviewPane
              active={false}
              xml={`${DEMO_DRAWIO_XML}\n`}
              fileName="architecture.drawio"
              onDownload={() => undefined}
              downloadDisabled={false}
            />
          </I18nProvider>,
        );
      });
      expect(container.querySelector('iframe.nara-fp-drawio-frame')).toBeNull();
      renderDrawio(false);
      expect(container.querySelector('iframe.nara-fp-drawio-frame')).toBeNull();

      resetDrawioRuntimeCacheForTests();
      fetchSpy.mockRejectedValueOnce(new DOMException('Browser aborted', 'AbortError'));
      act(() => {
        root.render(
          <I18nProvider>
            <DrawioPreviewPane
              key="browser-abort"
              active={true}
              xml={DEMO_DRAWIO_XML}
              fileName="architecture.drawio"
              onDownload={() => undefined}
              downloadDisabled={false}
            />
          </I18nProvider>,
        );
      });
      await waitFor(() => {
        expect(container.querySelector('.nara-file-preview-status')?.textContent).toContain(
          'Could not render this diagram',
        );
      });

      fetchSpy.mockResolvedValueOnce(new Response(runtimeGzip as BodyInit));
      act(() => {
        root.render(
          <I18nProvider>
            <DrawioPreviewPane
              key="browser-abort"
              active={true}
              xml={`${DEMO_DRAWIO_XML} `}
              fileName="architecture.drawio"
              onDownload={() => undefined}
              downloadDisabled={false}
            />
          </I18nProvider>,
        );
      });
      await waitFor(() => {
        expect(container.querySelector('iframe.nara-fp-drawio-frame')).not.toBeNull();
      });
    } finally {
      resetDrawioRuntimeCacheForTests();
    }
  });

  it('passes page visibility to LazyXlsxPreviewPane so hidden browser tabs abort in-flight XLSX parsing and resume on return', async () => {
    const xlsxBytes = buildDemoXlsxBytes();
    const xlsxTarget = resolveFilePreviewTarget('reports/metrics-q4.xlsx', CTX)!;
    const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const origParse = xlsxParser.parseXlsxWorkbookAsync;
    let firstParseSignal: AbortSignal | undefined;
    let parseCalls = 0;
    const parseSpy = vi.spyOn(xlsxParser, 'parseXlsxWorkbookAsync').mockImplementation((bytes, signal) => {
      parseCalls += 1;
      if (parseCalls === 1) {
        firstParseSignal = signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      return origParse(bytes, signal);
    });
    vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({
      url: 'blob:xlsx-vis',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size: xlsxBytes.byteLength,
      revoke: vi.fn(),
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(xlsxBytes.slice() as BodyInit));

    try {
      act(() => {
        root.render(
          <I18nProvider>
            <FilePreviewPane target={xlsxTarget} mediaContext={CTX} active={true} />
          </I18nProvider>,
        );
      });
      await waitFor(() => {
        expect(parseCalls).toBe(1);
      });
      expect(firstParseSignal?.aborted).toBe(false);

      visibilitySpy.mockReturnValue('hidden');
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(firstParseSignal?.aborted).toBe(true);
      expect(container.querySelector('.nara-fp-table')).toBeNull();

      visibilitySpy.mockReturnValue('visible');
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await waitFor(() => {
        expect(parseCalls).toBe(2);
        expect(container.querySelector('.nara-fp-table')).not.toBeNull();
      });
    } finally {
      parseSpy.mockRestore();
      visibilitySpy.mockRestore();
    }
  });
});
