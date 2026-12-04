// @vitest-environment jsdom
// Basis: a file a tool read or changed opens from its activity row (Desktop parity). The row keeps
// two controls side by side: the file name opens the file, the rest of the row unfolds the step.
// Coverage gap: activity rows had no interaction test, and nothing covered reading a file's text
// over the media channel or the states shown when it cannot be drawn.
// Minimal failing input: a `Read` step for `/…/notes.md`; a device that refuses the file as over the
// size limit; a `.pdf` path, which must not be fetched at all.
// Tier: unit (jsdom)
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

import { api } from './api';
import { ActivityGroup } from './components/ActivityGroup';
import { FilePreviewModal } from './components/FilePreviewModal';
import { MarkdownProse } from './components/MarkdownProse';
import { resolveDesktopMediaTarget, type DesktopMediaContext } from './desktopMedia';
import {
  FILE_PREVIEW_MAX_BYTES,
  HTML_PREVIEW_MAX_BYTES,
  prepareHtmlPreviewSrcDoc,
  resolveFilePreviewTarget,
  type FilePreviewTarget,
} from './filePreview';
import { I18nProvider } from './i18n';
import { describeToolCall } from './transcriptModel';

const CTX: DesktopMediaContext = {
  executorId: 'dev-mac',
  executorOnline: true,
  workingDir: '/Users/alice/demo',
  projectDir: '/Users/alice/demo',
  sessionId: 'sess-1',
};

describe('resolveFilePreviewTarget', () => {
  it.each([
    ['/Users/alice/demo/docs/notes.md', { kind: 'text', markdown: true, fileName: 'notes.md', dir: 'docs' }],
    ['src/app.ts', { kind: 'text', markdown: false, fileName: 'app.ts', dir: 'src' }],
    ['Makefile', { kind: 'text', markdown: false, fileName: 'Makefile', dir: '' }],
    ['/etc/hosts', { kind: 'text', fileName: 'hosts', dir: '/etc' }],
    ['shots/home.png', { kind: 'image', fileName: 'home.png' }],
    ['out/report.pdf', { kind: 'binary', markdown: false }],
    ['out/clip.mp4', { kind: 'binary' }],
  ])('opens %s in the right viewer', (filePath, expected) => {
    expect(resolveFilePreviewTarget(filePath, CTX)).toMatchObject(expected);
  });

  it('offers nothing for a path the device cannot be asked for', () => {
    expect(resolveFilePreviewTarget('notes.md', { ...CTX, workingDir: null })).toBeNull();
    // An SSH task's files come through a media-only route: images open, text does not.
    const ssh = { ...CTX, remoteHostId: 'host-1' };
    expect(resolveFilePreviewTarget('docs/notes.md', ssh)).toBeNull();
    expect(resolveFilePreviewTarget('shots/home.png', ssh)).toMatchObject({ kind: 'image' });
  });

  it('gives a file under the root the root as the folder its links resolve against', () => {
    const target = resolveFilePreviewTarget('/README.md', CTX)!;
    expect(target.absDir).toBe('/');
    const link = resolveDesktopMediaTarget('./LICENSE.md', { ...CTX, relativeBaseDir: target.absDir });
    expect(link.kind === 'desktop-file' && new URL(link.fetchUrl).searchParams.get('path')).toBe('/LICENSE.md');
  });

  it('reads a Windows device path written the POSIX way as the drive path it names', () => {
    const windows = { ...CTX, workingDir: 'E:\\AIWork', projectDir: 'E:\\AIWork' };
    const target = resolveFilePreviewTarget('/e/AIWork/docs/notes.md', windows)!;
    expect(new URL(target.fetchUrl).searchParams.get('path')).toBe('E:\\AIWork\\docs\\notes.md');
    expect(target).toMatchObject({ fileName: 'notes.md', dir: 'docs' });
    // The same text on a POSIX device is an ordinary absolute path.
    expect(new URL(resolveFilePreviewTarget('/e/a.md', CTX)!.fetchUrl).searchParams.get('path')).toBe('/e/a.md');
  });
});

describe('opening a step file', () => {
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

  const readStep = {
    ...describeToolCall({ id: 's1', toolName: 'Read', input: { file_path: 'docs/notes.md' } }),
    outputText: 'Read 3 lines.',
  };

  function renderGroup(online: boolean, open: (target: FilePreviewTarget) => void) {
    const fileLinks = { resolve: (filePath: string) => resolveFilePreviewTarget(filePath, CTX), online, open };
    act(() => {
      root.render(
        <I18nProvider>
          <ActivityGroup steps={[readStep]} running={false} fileLinks={fileLinks} />
        </I18nProvider>,
      );
    });
    act(() => container.querySelector<HTMLButtonElement>('.nara-activity-header')!.click());
  }

  it('opens the file from its name and unfolds the step from the rest of the row', () => {
    const onOpenFile = vi.fn();
    renderGroup(true, onOpenFile);

    const link = container.querySelector<HTMLButtonElement>('button.nara-activity-file')!;
    expect(link.textContent).toBe('notes.md');
    // The link is not inside the row's own button, so each answers only its own click.
    expect(link.closest('button:not(.nara-activity-file)')).toBeNull();

    act(() => link.click());
    expect(onOpenFile).toHaveBeenCalledWith(expect.objectContaining({ kind: 'text', fileName: 'notes.md' }));
    expect(container.querySelector('.nara-activity-detail')).toBeNull();

    act(() => container.querySelector<HTMLButtonElement>('.nara-activity-row-hit')!.click());
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.nara-activity-detail')?.textContent).toContain('Read 3 lines.');
  });

  it('keeps the name in place but not clickable while the device is offline', () => {
    const onOpenFile = vi.fn();
    renderGroup(false, onOpenFile);
    const link = container.querySelector<HTMLButtonElement>('button.nara-activity-file')!;
    expect(link.disabled).toBe(true);
    act(() => link.click());
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  async function openViewer(filePath: string) {
    const target = resolveFilePreviewTarget(filePath, CTX)!;
    await act(async () => {
      root.render(
        <I18nProvider>
          <FilePreviewModal target={target} mediaContext={CTX} onClose={() => undefined} />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  function serveFile(bytes: Uint8Array | string) {
    const revoke = vi.fn();
    const fetchMedia = vi
      .spyOn(api, 'fetchRemoteMedia')
      .mockResolvedValue({ url: 'blob:demo', mimeType: 'text/plain', size: bytes.length, revoke });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(bytes));
    return { fetchMedia, revoke };
  }

  it('draws Markdown as a document, shows its source on request, and reads it once within the limit', async () => {
    const { fetchMedia, revoke } = serveFile('# Notes\n\nfirst\nsecond\n');
    await openViewer('docs/notes.md');

    expect(container.querySelector('.nara-file-preview-body h1')?.textContent).toBe('Notes');
    expect(fetchMedia).toHaveBeenCalledTimes(1);
    const [device, url, opts] = fetchMedia.mock.calls[0]!;
    expect(device).toBe('dev-mac');
    expect(new URL(url).searchParams.get('maxBytes')).toBe(String(FILE_PREVIEW_MAX_BYTES));
    expect(opts?.thumbnail).toBe(false);
    expect(revoke).toHaveBeenCalledTimes(1);

    // The body can take focus, so the keyboard can scroll a long file.
    expect(container.querySelector<HTMLElement>('.nara-file-preview-body')!.tabIndex).toBe(0);

    act(() => container.querySelector<HTMLButtonElement>('[aria-label="View source"]')!.click());
    expect(container.querySelector('.nara-file-preview-source')?.textContent).toBe('# Notes\n\nfirst\nsecond\n');
    expect(container.querySelector('.nara-file-preview-gutter')?.textContent).toBe('1\n2\n3\n4');
  });

  it.each([
    ['a file over the limit', () => vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('资源超出取件大小上限(9 > 2 字节)')), 'Too large to preview'],
    ['a file that cannot be read', () => vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('媒体文件不存在或不可读')), "Couldn't open this file"],
    ['bytes that are not text', () => serveFile(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1])), 'No preview for this file type'],
  ])('says why %s is not drawn and still offers the download', async (_label, arrange, message) => {
    arrange();
    await openViewer('src/app.ts');
    const status = container.querySelector('.nara-file-preview-status')!;
    expect(status.textContent).toContain(message);
    expect(status.querySelector('button[aria-label="Download app.ts"]')).not.toBeNull();
  });

  it('resolves a link inside the document against the document folder', async () => {
    serveFile('[spec](./spec.pdf)\n');
    await openViewer('docs/notes.md');
    const fetchMedia = vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('stop'));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nara-file-preview-body .nara-md-file-link')!.click();
    });
    expect(new URL(fetchMedia.mock.calls[0]![1]).searchParams.get('path')).toBe(
      '/Users/alice/demo/docs/spec.pdf',
    );
  });

  it('scrolls to a heading for a link into the same document instead of leaving the viewer', async () => {
    // A repeated heading is numbered, and a heading already written with that number moves on.
    serveFile('[Setup](#setup-1-1)\n\n## Setup\n\n## Setup\n\n## Setup-1\n');
    await openViewer('docs/notes.md');
    const heading = container.querySelectorAll<HTMLElement>('.nara-file-preview-body h2')[2]!;
    heading.scrollIntoView = vi.fn();
    const link = container.querySelector<HTMLAnchorElement>('.nara-file-preview-body a[href="#setup-1-1"]')!;
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    act(() => void link.dispatchEvent(click));
    expect(click.defaultPrevented).toBe(true);
    expect(heading.scrollIntoView).toHaveBeenCalled();
  });

  it('scrolls to a footnote from its reference', async () => {
    serveFile('Body[^1]\n\n[^1]: The note.\n');
    await openViewer('docs/notes.md');
    const reference = container.querySelector<HTMLAnchorElement>('.nara-file-preview-body sup a')!;
    const note = Array.from(container.querySelectorAll<HTMLElement>('.nara-file-preview-body [id]')).find(
      (el) => `#${el.id}` === reference.getAttribute('href'),
    )!;
    note.scrollIntoView = vi.fn();
    act(() => void reference.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    expect(note.scrollIntoView).toHaveBeenCalled();
  });

  it('reads UTF-16 text as text', async () => {
    serveFile(new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]));
    await openViewer('src/app.ts');
    expect(container.querySelector('.nara-file-preview-source')?.textContent).toBe('hi');
  });

  it('does not fetch a format that is never text', async () => {
    const fetchMedia = vi.spyOn(api, 'fetchRemoteMedia');
    await openViewer('out/report.pdf');
    expect(container.querySelector('.nara-file-preview-status')?.textContent).toContain('No preview for this file type');
    expect(fetchMedia).not.toHaveBeenCalled();
  });

  // Basis: Clicking an `.html` link in assistant Markdown or opening an `.html` file must render it
  // interactively inside a sandboxed opaque-origin iframe (never allow-same-origin), support large
  // standalone HTML files up to HTML_PREVIEW_MAX_BYTES, and offer source toggle + download.
  // Coverage gap: prior tests did not cover HTML preview target resolution, iframe sandboxing, or Markdown .html links.
  // Minimal failing input: Markdown link `[demo.html](out/demo.html)` and opening `out/demo.html` in FilePreviewModal.
  // Tier: unit (jsdom)
  it('opens .html markdown links into a sandboxed opaque-origin iframe preview with HTML size limit', async () => {
    const onPreviewFile = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider>
          <MarkdownProse
            text="Try [烽烟魏武-3D白昼试玩版.html](out/烽烟魏武-3D白昼试玩版.html)"
            mediaContext={{ ...CTX, onPreviewFile }}
          />
        </I18nProvider>,
      );
    });
    const linkBtn = container.querySelector<HTMLButtonElement>('button.nara-md-file-link')!;
    expect(linkBtn.textContent).toContain('烽烟魏武-3D白昼试玩版.html');
    act(() => linkBtn.click());
    expect(onPreviewFile).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'text',
        html: true,
        fileName: '烽烟魏武-3D白昼试玩版.html',
      }),
    );

    const onClose = vi.fn();
    const htmlTarget = onPreviewFile.mock.calls[0]![0] as FilePreviewTarget;
    const htmlSource = '<!doctype html><html><body><h1>Playable</h1></body></html>';
    const { fetchMedia } = serveFile(htmlSource);
    await act(async () => {
      root.render(
        <I18nProvider>
          <FilePreviewModal target={htmlTarget} mediaContext={CTX} onClose={onClose} />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMedia).toHaveBeenCalledWith(
      'dev-mac',
      expect.stringContaining(`maxBytes=${HTML_PREVIEW_MAX_BYTES}`),
      expect.objectContaining({ thumbnail: false, maxBytes: HTML_PREVIEW_MAX_BYTES }),
    );
    const iframe = container.querySelector<HTMLIFrameElement>('iframe.nara-file-preview-html');
    expect(iframe).not.toBeNull();
    const srcdoc = iframe?.getAttribute('srcdoc') ?? '';
    // Outer navigation-fence frame carries frame-src 'none' so inner script cannot exfiltrate via location.href
    expect(srcdoc).toContain('http-equiv="Content-Security-Policy"');
    expect(srcdoc).toContain("frame-src 'none'");
    expect(srcdoc).toContain("connect-src 'none'");
    expect(srcdoc).toContain("form-action 'none'");
    expect(srcdoc).toContain('<iframe sandbox="allow-scripts allow-pointer-lock allow-downloads"');
    expect(srcdoc).toContain('<h1>Playable</h1>');
    const sandbox = iframe?.getAttribute('sandbox') ?? '';
    expect(sandbox).toContain('allow-scripts');
    expect(sandbox).not.toContain('allow-same-origin');
    expect(sandbox).not.toContain('allow-forms');
    expect(sandbox).not.toContain('allow-popups');

    // Escape posted from the opaque-origin iframe closes the modal only when source & token match
    const tokenMatch = /var T=&quot;([^&]+)&quot;/.exec(srcdoc);
    expect(tokenMatch).not.toBeNull();
    const bridgeToken = tokenMatch![1]!;
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe!.contentWindow,
          data: { __naraHtmlPreview: 'wrong-token', key: 'Escape' },
        }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe!.contentWindow,
          data: { __naraHtmlPreview: bridgeToken, key: 'Escape' },
        }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Focus trap includes the iframe so Tab from Close moves into the preview instead of wrapping back to the toolbar
    const closeBtn = container.querySelector<HTMLButtonElement>('button[title="Close preview"]')!;
    closeBtn.focus();
    const tabEvt = new KeyboardEvent('keydown', { key: 'Tab', cancelable: true, bubbles: true });
    window.dispatchEvent(tabEvt);
    expect(tabEvt.defaultPrevented).toBe(false);

    // Toggle to source view works for HTML files within MARKDOWN_RENDER_MAX_CHARS
    const toggleBtn = container.querySelector<HTMLButtonElement>('button[title="View source"]')!;
    act(() => toggleBtn.click());
    expect(container.querySelector('iframe.nara-file-preview-html')).toBeNull();
    expect(container.querySelector('.nara-file-preview-source')?.textContent).toBe(htmlSource);
  });

  // Basis: Fragment links inside srcdoc previews must resolve against about:srcdoc (unless the
  // document already sets <base href>), ignoring comments/scripts, and the preview Download button
  // must emit exact original bytes (e.g. UTF-16LE with BOM) instead of re-encoded UTF-8.
  // Coverage gap: prior tests did not test comment-safe HTML head injection or raw-byte download fidelity.
  // Minimal failing input: HTML with commented-out <head>/<base>, and a UTF-16LE HTML file downloaded from modal.
  // Tier: unit (jsdom)
  it('wraps HTML in a frame-src none navigation fence with shared CSP, updates location.hash on #fragment clicks, and downloads raw bytes', async () => {
    const prepared = prepareHtmlPreviewSrcDoc(
      '\uFEFF<!-- <head> --><html><head><title>R</title></head><body><a href="#s1">s1</a></body></html>',
    );
    expect(prepared.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(prepared).toContain("frame-src 'none'");
    expect(prepared).toContain('srcdoc="\uFEFF<!doctype html><meta http-equiv=&quot;Content-Security-Policy&quot;');
    expect(prepared).toContain('location.hash=href');

    // UTF-16LE BOM + "<p>ok</p>"
    const utf16Html = new Uint8Array([
      0xff, 0xfe,
      0x3c, 0x00, 0x70, 0x00, 0x3e, 0x00,
      0x6f, 0x00, 0x6b, 0x00,
      0x3c, 0x00, 0x2f, 0x00, 0x70, 0x00, 0x3e, 0x00,
    ]);
    serveFile(utf16Html);
    const capturedBlobs: Blob[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      capturedBlobs.push(blob as Blob);
      return 'blob:downloaded-raw';
    });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      await openViewer('out/utf16.html');
      const downloadBtn = container.querySelector<HTMLButtonElement>('button[title*="utf16.html"]')!;
      expect(downloadBtn).not.toBeNull();
      act(() => downloadBtn.click());
      expect(capturedBlobs).toHaveLength(1);
      const savedBytes = new Uint8Array(await capturedBlobs[0]!.arrayBuffer());
      expect(Array.from(savedBytes)).toEqual(Array.from(utf16Html));
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });
});
