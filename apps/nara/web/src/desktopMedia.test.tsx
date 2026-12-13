// @vitest-environment jsdom
// Basis: Desktop images embedded in assistant Markdown (`cindy-media://`, `xdt-image://`, `xdt-file://`, `file://`, local paths, `~/`, workspace-relative paths) previously rendered as broken alt-text boxes in Nara web, and Desktop file attachments / Markdown file links could not be downloaded.
// Coverage gap: No existing Nara test covered Desktop media target resolution (including workdir `baseDir` scoping, SSH workdir boundaries, extensionless files, and raw destination preservation), Markdown inline image proxying & linked images & file download links, downloadable user file attachment chips, or ImageLightbox in-flight download coalescing and cached sent-image downloads.
// Minimal failing input: Rendering `MarkdownProse` with `![封面：绿色 AJ11](cindy-media://blobs/a.png)` or `![cover](assets/cover%23draft.png)` previously stripped `src` to `""` or dropped the extension on `#`; out-of-workdir and non-image paths must require an explicit click; failed previews must still allow opening the uncapped original; SSH out-of-workdir attachments must fail closed without falling back to raw URLs; clicking a user file attachment chip did nothing.
// Tier: unit (jsdom)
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

import { api } from './api';
import { ImageLightbox, UserMessageAttachments } from './components/ComposerAttachments';
import {
  DesktopMarkdownImage,
  DesktopVideoPreview,
  ToolMediaStrip,
  VIDEO_AUTO_PREVIEW_MAX_BYTES,
} from './components/DesktopMediaViews';
import { RichDeviceMedia } from './components/RichAnswerParts';
import { MarkdownProse } from './components/MarkdownProse';
import {
  AUTO_PREVIEW_MAX_BYTES,
  BROWSER_DOWNLOAD_MAX_BYTES,
  desktopMediaUrlTransform,
  downloadDesktopMedia,
  downloadResolvedUrl,
  ensureDownloadFilename,
  resolveDesktopMediaTarget,
  type DesktopMediaContext,
} from './desktopMedia';
import { I18nProvider } from './i18n';
import {
  buildRemoteThumbCacheKey,
  createMediaExceedsMaxBytesError,
  createMediaPreflightUnsupportedError,
  remoteMediaCache,
  remoteVideoCache,
  sentMediaPreviewCache,
} from './net/browserMedia';

const BASE_CTX: DesktopMediaContext = {
  executorId: 'dev-mac',
  executorOnline: true,
  workingDir: '/Users/alice/projects/demo',
  projectDir: '/Users/alice/projects/demo',
  sessionId: 'sess-1',
};

const SSH_CTX: DesktopMediaContext = {
  executorId: 'dev-mac',
  executorOnline: true,
  workingDir: '/srv/work/repo',
  sessionId: 'sess-ssh-1',
  remoteHostId: 'ssh-prod-1',
};

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('resolveDesktopMediaTarget', () => {
  it('resolves managed Desktop schemes, workdir-scoped auto-previews, out-of-workdir and non-image click-only targets, and extensionless files', () => {
    expect(resolveDesktopMediaTarget('cindy-media://blobs/abc.png', BASE_CTX, { kindHint: 'image' })).toEqual({
      kind: 'desktop-image',
      fetchUrl: 'cindy-media://blobs/abc.png',
      previewFetchUrl: 'cindy-media://blobs/abc.png',
      autoPreview: true,
      fileName: 'abc.png',
      mimeType: 'image/png',
    });

    expect(resolveDesktopMediaTarget('cindy-media://blobs/clip.mp4', BASE_CTX, { kindHint: 'image' })).toEqual({
      kind: 'desktop-file',
      fetchUrl: 'cindy-media://blobs/clip.mp4',
      fileName: 'clip.mp4',
      mimeType: 'video/mp4',
      mediaKind: 'video',
    });

    expect(resolveDesktopMediaTarget('xdt-image://session-1/shot.webp', BASE_CTX, { kindHint: 'image' })).toEqual({
      kind: 'desktop-image',
      fetchUrl: 'xdt-image://session-1/shot.webp',
      previewFetchUrl: 'xdt-image://session-1/shot.webp',
      autoPreview: true,
      fileName: 'shot.webp',
    });

    // Inside workingDir -> autoPreview enabled with baseDir + maxBytes enforcement
    expect(resolveDesktopMediaTarget('assets/cover 1.jpg', BASE_CTX, { kindHint: 'image' })).toEqual({
      kind: 'desktop-image',
      fetchUrl: 'xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fassets%2Fcover+1.jpg',
      previewFetchUrl: `xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fassets%2Fcover+1.jpg&baseDir=%2FUsers%2Falice%2Fprojects%2Fdemo&maxBytes=${AUTO_PREVIEW_MAX_BYTES}`,
      autoPreview: true,
      fileName: 'cover 1.jpg',
      mimeType: 'image/jpeg',
    });

    // Preserves & intersects caller-supplied baseDir / maxBytes on existing xdt-file:// URLs
    const constrained = resolveDesktopMediaTarget(
      'xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fsub%2Fa.png&baseDir=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fsub&maxBytes=1024',
      BASE_CTX,
      { kindHint: 'image' },
    );
    expect(constrained.kind).toBe('desktop-image');
    if (constrained.kind === 'desktop-image') {
      const fetchParams = new URL(constrained.fetchUrl).searchParams;
      expect(fetchParams.get('baseDir')).toBe('/Users/alice/projects/demo/sub');
      expect(fetchParams.get('maxBytes')).toBe('1024');
      const previewParams = new URL(constrained.previewFetchUrl!).searchParams;
      expect(previewParams.get('baseDir')).toBe('/Users/alice/projects/demo/sub');
      expect(previewParams.get('maxBytes')).toBe('1024');
    }

    // Scheme-relative web URLs work in Markdown but not as raw attachment paths
    expect(resolveDesktopMediaTarget('//cdn.example.com/pic.png', BASE_CTX, { kindHint: 'image', fromMarkdown: true })).toEqual({
      kind: 'direct-image',
      url: '//cdn.example.com/pic.png',
      fileName: 'pic.png',
    });
    expect(resolveDesktopMediaTarget('//cdn.example.com/docs', BASE_CTX, { kindHint: 'file', fromMarkdown: true })).toEqual({
      kind: 'external-link',
      url: '//cdn.example.com/docs',
    });
    expect(resolveDesktopMediaTarget('//fileserver/share/a.png', BASE_CTX, { kindHint: 'image' })).toEqual({
      kind: 'unresolvable',
    });

    // Markdown percent escapes decode once, while raw attachment paths stay literal
    const mdDecoded = resolveDesktopMediaTarget('assets/my%20photo.jpg', BASE_CTX, {
      kindHint: 'image',
      fromMarkdown: true,
    });
    expect(mdDecoded.kind).toBe('desktop-image');
    if (mdDecoded.kind === 'desktop-image') {
      expect(new URL(mdDecoded.fetchUrl).searchParams.get('path')).toBe(
        '/Users/alice/projects/demo/assets/my photo.jpg',
      );
    }
    const rawLiteral = resolveDesktopMediaTarget('/Users/alice/projects/demo/assets/my%20photo.jpg', BASE_CTX, {
      kindHint: 'image',
    });
    expect(rawLiteral.kind).toBe('desktop-image');
    if (rawLiteral.kind === 'desktop-image') {
      expect(new URL(rawLiteral.fetchUrl).searchParams.get('path')).toBe(
        '/Users/alice/projects/demo/assets/my%20photo.jpg',
      );
    }

    // Raw attachment paths with `#` or `?` must not be truncated by URL query/hash stripping
    const rawHashFile = resolveDesktopMediaTarget('/Users/alice/projects/demo/report#final.pdf', BASE_CTX, {
      kindHint: 'file',
    });
    expect(rawHashFile).toEqual({
      kind: 'desktop-file',
      fetchUrl: 'xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Freport%23final.pdf',
      fileName: 'report#final.pdf',
      mediaKind: 'file',
    });
    const rawQueryImg = resolveDesktopMediaTarget('/Users/alice/projects/demo/what?.png', BASE_CTX, {
      kindHint: 'image',
    });
    expect(rawQueryImg.kind).toBe('desktop-image');
    if (rawQueryImg.kind === 'desktop-image') {
      expect(new URL(rawQueryImg.fetchUrl).searchParams.get('path')).toBe(
        '/Users/alice/projects/demo/what?.png',
      );
      expect(rawQueryImg.fileName).toBe('what?.png');
    }

    // Markdown `%23` decodes to literal `#` before extension classification, preserving inline preview
    const mdHashImg = resolveDesktopMediaTarget('assets/cover%23draft.png', BASE_CTX, {
      kindHint: 'image',
      fromMarkdown: true,
    });
    expect(mdHashImg).toEqual({
      kind: 'desktop-image',
      fetchUrl: 'xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fassets%2Fcover%23draft.png',
      previewFetchUrl: `xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fassets%2Fcover%23draft.png&baseDir=%2FUsers%2Falice%2Fprojects%2Fdemo&maxBytes=${AUTO_PREVIEW_MAX_BYTES}`,
      autoPreview: true,
      fileName: 'cover#draft.png',
      mimeType: 'image/png',
    });

    // Outside workingDir -> click-only (autoPreview: false, no previewFetchUrl)
    expect(resolveDesktopMediaTarget('/Users/alice/Desktop/cover 1.jpg', BASE_CTX, { kindHint: 'image' })).toEqual({
      kind: 'desktop-image',
      fetchUrl: 'xdt-file://open?path=%2FUsers%2Falice%2FDesktop%2Fcover+1.jpg',
      autoPreview: false,
      fileName: 'cover 1.jpg',
      mimeType: 'image/jpeg',
    });

    expect(resolveDesktopMediaTarget('~/Pictures/draft.png', BASE_CTX, { kindHint: 'image' })).toEqual({
      kind: 'desktop-image',
      fetchUrl: 'xdt-file://open?path=%2FUsers%2Falice%2FPictures%2Fdraft.png',
      autoPreview: false,
      fileName: 'draft.png',
      mimeType: 'image/png',
    });

    // Non-image paths referenced as image destinations never auto-preview (even inside workingDir)
    expect(resolveDesktopMediaTarget('notes.txt', BASE_CTX, { kindHint: 'image' })).toEqual({
      kind: 'desktop-image',
      fetchUrl: 'xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fnotes.txt',
      autoPreview: false,
      fileName: 'notes.txt',
    });

    // Extensionless POSIX absolute path stays downloadable
    expect(resolveDesktopMediaTarget('/Users/alice/projects/demo/Makefile', BASE_CTX, { kindHint: 'file' })).toEqual({
      kind: 'desktop-file',
      fetchUrl: 'xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2FMakefile',
      fileName: 'Makefile',
      mediaKind: 'file',
    });

    expect(resolveDesktopMediaTarget('file:///Users/alice/out%20dir/report.pdf', BASE_CTX, { kindHint: 'file' })).toEqual({
      kind: 'desktop-file',
      fetchUrl: 'xdt-file://open?path=%2FUsers%2Falice%2Fout+dir%2Freport.pdf',
      fileName: 'report.pdf',
      mediaKind: 'file',
    });

    expect(resolveDesktopMediaTarget('C:\\Users\\alice\\docs\\spec.docx', BASE_CTX, { kindHint: 'file' })).toEqual({
      kind: 'desktop-file',
      fetchUrl: 'xdt-file://open?path=C%3A%5CUsers%5Calice%5Cdocs%5Cspec.docx',
      fileName: 'spec.docx',
      mediaKind: 'file',
    });
  });

  it.each([
    ['%E9%A2%84%E8%A7%88%2Fshot%20(100%).png', 'image', '/Users/alice/projects/demo/预览/shot (100%).png'],
    ['/Users/alice/projects/demo/rate%20100%', 'file', '/Users/alice/projects/demo/rate 100%'],
    ['xdt-file:///Users/alice/projects/demo/my%20report%20(100%).pdf', 'file', '/Users/alice/projects/demo/my report (100%).pdf'],
    ['file:///Users/alice/projects/demo/shot%20(100%).png', 'image', '/Users/alice/projects/demo/shot (100%).png'],
    ['assets/my%20photo.jpg', 'image', '/Users/alice/projects/demo/assets/my photo.jpg'],
    ['assets/100%25.png', 'image', '/Users/alice/projects/demo/assets/100%.png'],
    ['assets/100%2541.png', 'image', '/Users/alice/projects/demo/assets/100%41.png'],
  ] as const)('decodes the valid escapes of markdown path %s once beside a literal %%', (target, kindHint, path) => {
    const resolved = resolveDesktopMediaTarget(target, BASE_CTX, { kindHint, fromMarkdown: true });
    expect('fetchUrl' in resolved ? new URL(resolved.fetchUrl).searchParams.get('path') : resolved.kind).toBe(path);
  });

  it('names an audio file from its decoded path without decoding it again', () => {
    const resolved = resolveDesktopMediaTarget('xdt-audio:///tmp/mix%25-%2541.wav', BASE_CTX, { kindHint: 'file' });
    expect(resolved.kind === 'desktop-file' ? resolved.fileName : resolved.kind).toBe('mix%-%41.wav');
  });

  it('enforces SSH workdir boundaries and rejects unsafe or non-fetchable targets', () => {
    const inside = resolveDesktopMediaTarget('assets/chart.png', SSH_CTX, { kindHint: 'image' });
    expect(inside.kind).toBe('desktop-image');
    if (inside.kind === 'desktop-image') {
      expect(inside.autoPreview).toBe(true);
      const parsed = new URL(inside.previewFetchUrl!);
      expect(parsed.searchParams.get('path')).toBe('/srv/work/repo/assets/chart.png');
      expect(parsed.searchParams.get('sessionId')).toBe('sess-ssh-1');
      expect(parsed.searchParams.get('remoteHostId')).toBe('ssh-prod-1');
      expect(parsed.searchParams.get('workdir')).toBe('/srv/work/repo');
      expect(parsed.searchParams.get('baseDir')).toBe('/srv/work/repo');
    }

    expect(resolveDesktopMediaTarget('../secret.png', SSH_CTX, { kindHint: 'image' })).toEqual({
      kind: 'unresolvable',
    });
    expect(resolveDesktopMediaTarget('/etc/passwd.txt', SSH_CTX, { kindHint: 'file' })).toEqual({
      kind: 'unresolvable',
    });
    expect(resolveDesktopMediaTarget('javascript:alert(1)', BASE_CTX, { kindHint: 'file' })).toEqual({
      kind: 'unresolvable',
    });
    expect(resolveDesktopMediaTarget('file://fileserver/share/a.png', BASE_CTX, { kindHint: 'image' })).toEqual({
      kind: 'unresolvable',
    });
    expect(resolveDesktopMediaTarget('/Users/alice/folder/', BASE_CTX, { kindHint: 'file' })).toEqual({
      kind: 'unresolvable',
    });
    expect(
      resolveDesktopMediaTarget(
        'xdt-oss-attach://m/key123?mime=application%2Fpdf&name=a.pdf&size=10&sha256=' + 'a'.repeat(64),
        BASE_CTX,
        { kindHint: 'file' },
      ),
    ).toEqual({ kind: 'unresolvable' });
    expect(resolveDesktopMediaTarget('/Users/alice/cover.png', null, { kindHint: 'image' })).toEqual({
      kind: 'unresolvable',
    });
  });

  it('preserves Desktop schemes in desktopMediaUrlTransform and propagates HTTP download errors', async () => {
    expect(desktopMediaUrlTransform('cindy-media://blobs/a.png', 'src', {} as never)).toBe(
      'cindy-media://blobs/a.png',
    );
    expect(desktopMediaUrlTransform('xdt-file://open?path=%2Fa.pdf', 'href', {} as never)).toBe(
      'xdt-file://open?path=%2Fa.pdf',
    );
    expect(desktopMediaUrlTransform('javascript:alert(1)', 'href', {} as never)).toBe('');
    expect(ensureDownloadFilename('封面图', 'image/png')).toBe('封面图.png');
    expect(ensureDownloadFilename('report.pdf', 'application/pdf')).toBe('report.pdf');

    // Expired signed URL returning 403 and CORS TypeError must both propagate without calling window.open
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('Forbidden', { status: 403 }),
    );
    await expect(downloadResolvedUrl('https://oss.example.com/expired.pdf', 'expired.pdf')).rejects.toThrow(
      'HTTP 403',
    );
    expect(openSpy).not.toHaveBeenCalled();

    fetchSpy.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(downloadResolvedUrl('https://oss.example.com/cors.pdf', 'cors.pdf')).rejects.toThrow(
      'Failed to fetch',
    );
    expect(openSpy).not.toHaveBeenCalled();
    openSpy.mockRestore();
    fetchSpy.mockRestore();
  });
});

describe('Desktop media preview & attachment download UI', () => {
  let host: HTMLDivElement;
  let root: Root;
  let originalCreateObjectURL: typeof URL.createObjectURL;
  let originalRevokeObjectURL: typeof URL.revokeObjectURL;

  beforeEach(() => {
    remoteMediaCache.clear();
    sentMediaPreviewCache.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    originalCreateObjectURL = URL.createObjectURL;
    originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock-object-url');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
  });

  it('auto-previews managed and workdir images, keeps out-of-workdir click-only, opens uncapped originals on preview failure, avoids nested buttons on linked images, and downloads linked files', async () => {
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async (_dev, url, opts) => {
      if (opts?.thumbnail && url.includes('huge.gif')) {
        throw new Error('oversize preview');
      }
      if (opts?.thumbnail) {
        return {
          url: `data:image/webp;base64,thumb:${url}`,
          mimeType: 'image/webp',
          size: 42,
        };
      }
      return {
        url: 'blob:downloaded-file',
        mimeType: 'application/pdf',
        size: 1024,
        revoke: vi.fn(),
      };
    });

    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const onPreview = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider>
          <MarkdownProse
            text={[
              '![封面：绿色 AJ11](cindy-media://blobs/cover.png)',
              '',
              '![工作区原图](assets/my%20photo.jpg)',
              '',
              '![大图动图](assets/huge.gif)',
              '',
              '![目录外图片](/Users/alice/Desktop/outside.jpg)',
              '',
              '![非图片路径](notes.txt)',
              '',
              '[![外链徽章](cindy-media://blobs/badge.png)](https://runcindy.com)',
              '',
              '![协议相对外链](//cdn.example.com/pic.png)',
              '',
              '下载 [完整报告](reports/final.pdf)',
            ].join('\n')}
            mediaContext={{ ...BASE_CTX, visible: true, cacheScope: 'msg-1', onPreviewImage: onPreview }}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    // Managed and workdir image paths auto-preview; out-of-workdir and non-image paths do NOT auto-fetch
    const calledUrls = fetchSpy.mock.calls.map((c) => c[1]);
    expect(calledUrls).toContain('cindy-media://blobs/cover.png');
    expect(calledUrls).toContain(
      `xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fassets%2Fmy+photo.jpg&baseDir=%2FUsers%2Falice%2Fprojects%2Fdemo&maxBytes=${AUTO_PREVIEW_MAX_BYTES}`,
    );
    expect(calledUrls.some((u) => u.includes('outside.jpg'))).toBe(false);
    expect(calledUrls.some((u) => u.includes('notes.txt'))).toBe(false);

    // Failed preview (e.g. oversized GIF) still opens the uncapped original URL on click AND offers Retry
    const hugeGifBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button.nara-msg-attach-chip')).find(
      (b) => b.textContent?.includes('大图动图'),
    );
    expect(hugeGifBtn).toBeDefined();
    expect(hugeGifBtn?.parentElement?.querySelector('button.nara-msg-attach-chip-retry-btn')).not.toBeNull();
    await act(async () => {
      hugeGifBtn!.click();
    });
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fassets%2Fhuge.gif',
        name: 'huge.gif',
      }),
    );

    // Out-of-workdir image exposes an explicit click-to-preview button
    const outsideBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button.nara-msg-attach-chip')).find(
      (b) => b.textContent?.includes('目录外图片'),
    );
    expect(outsideBtn).toBeDefined();
    await act(async () => {
      outsideBtn!.click();
    });
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'xdt-file://open?path=%2FUsers%2Falice%2FDesktop%2Foutside.jpg',
        name: 'outside.jpg',
      }),
    );

    // Non-image path referenced as Markdown image exposes an explicit click-only chip
    const nonImageBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button.nara-msg-attach-chip')).find(
      (b) => b.textContent?.includes('非图片路径'),
    );
    expect(nonImageBtn).toBeDefined();

    // Scheme-relative Markdown image renders directly via <img> without failing in useRemoteDesktopImage
    const schemeRelativeImg = host.querySelector<HTMLImageElement>('img[alt="协议相对外链"]');
    expect(schemeRelativeImg?.getAttribute('src')).toBe('//cdn.example.com/pic.png');

    // Linked image renders inside <a> without any nested <button>
    const externalLink = host.querySelector<HTMLAnchorElement>('a[href="https://runcindy.com"]');
    expect(externalLink).not.toBeNull();
    expect(externalLink?.querySelector('img.nara-md-image-img')).not.toBeNull();
    expect(externalLink?.querySelector('button')).toBeNull();

    // Clicking the linked Desktop PDF triggers full-file fetch (`thumbnail: false`) and browser download
    const fileBtn = host.querySelector<HTMLButtonElement>('button.nara-md-file-link');
    expect(fileBtn).not.toBeNull();
    expect(fileBtn?.textContent).toContain('完整报告');
    await act(async () => {
      fileBtn!.click();
    });
    await flushMicrotasks();

    expect(fetchSpy).toHaveBeenCalledWith(
      'dev-mac',
      `xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Freports%2Ffinal.pdf&maxBytes=${BROWSER_DOWNLOAD_MAX_BYTES}`,
      expect.objectContaining({ thumbnail: false }),
    );
    expect(anchorClickSpy).toHaveBeenCalledTimes(1);
  });

  it('fails closed on SSH out-of-workdir user image attachments without fetching raw Desktop paths', async () => {
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia');

    await act(async () => {
      root.render(
        <I18nProvider>
          <UserMessageAttachments
            images={[
              { url: 'xdt-file://open?path=%2Fetc%2Fsecret.png', name: 'secret.png' },
            ]}
            executorId="dev-mac"
            executorOnline
            workingDir="/srv/work/repo"
            sessionId="sess-ssh-1"
            remoteHostId="ssh-prod-1"
            onPreviewImage={() => {}}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(host.querySelector('button.nara-msg-image-btn')).toBeNull();
    expect(host.querySelector('.nara-msg-attach-chip.is-fallback')?.textContent).toContain('secret.png');

    // Out-of-workdir Desktop user image stays click-only, failed workdir preview still opens
    // uncapped original on click, and inline data-URI images render directly without remote fetch.
    fetchSpy.mockRejectedValueOnce(new Error('oversize gif'));
    const onPreview = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider>
          <UserMessageAttachments
            images={[
              { url: '/Users/alice/Desktop/outside-user.png', name: 'outside-user.png' },
              { url: '/Users/alice/projects/demo/big.gif', name: 'big.gif' },
              { url: 'data:image/png;base64,iVBORw0KGgo=', name: 'inline.png', mimeType: 'image/png' },
            ]}
            executorId="dev-mac"
            executorOnline
            workingDir="/Users/alice/projects/demo"
            onPreviewImage={onPreview}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      'dev-mac',
      `xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fbig.gif&baseDir=%2FUsers%2Falice%2Fprojects%2Fdemo&maxBytes=${AUTO_PREVIEW_MAX_BYTES}`,
      expect.objectContaining({ thumbnail: true }),
    );
    const inlineThumb = host.querySelector<HTMLImageElement>('img[alt="inline.png"]');
    expect(inlineThumb?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');

    const outsideChip = Array.from(host.querySelectorAll<HTMLButtonElement>('button.nara-msg-attach-chip')).find(
      (b) => b.textContent?.includes('outside-user.png'),
    );
    expect(outsideChip).toBeDefined();
    await act(async () => {
      outsideChip!.click();
    });
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'xdt-file://open?path=%2FUsers%2Falice%2FDesktop%2Foutside-user.png',
        name: 'outside-user.png',
      }),
    );

    const bigGifChip = Array.from(host.querySelectorAll<HTMLButtonElement>('button.nara-msg-attach-chip')).find(
      (b) => b.textContent?.includes('big.gif'),
    );
    expect(bigGifChip).toBeDefined();
    expect(bigGifChip?.parentElement?.querySelector('button.nara-msg-attach-chip-retry-btn')).not.toBeNull();
    await act(async () => {
      bigGifChip!.click();
    });
    expect(onPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fbig.gif',
        name: 'big.gif',
      }),
    );
  });

  it('coalesces in-flight Lightbox original transfer with Download and downloads cached locally-sent images', async () => {
    let resolveFullRes!: (res: { url: string; mimeType: string; size: number; revoke: () => void }) => void;
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFullRes = resolve;
        }),
    );
    const clickedAnchors: Array<{ href: string; download: string }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clickedAnchors.push({ href: this.href, download: this.download });
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <ImageLightbox
            target={{
              url: 'cindy-media://blobs/hi-res.png',
              previewUrl: 'data:image/webp;base64,instant-thumb',
              name: 'hi-res.png',
              executorId: 'dev-mac',
              executorOnline: true,
              isLocalPreview: false,
            }}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });

    // Click Download while Lightbox's full-res upgrade is still in flight -> must NOT start a second RPC
    const downloadBtn = host.querySelector<HTMLButtonElement>('button.nara-lightbox-action');
    expect(downloadBtn).not.toBeNull();
    await act(async () => {
      downloadBtn!.click();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Complete the shared full-res transfer -> both Lightbox and Download receive it
    await act(async () => {
      resolveFullRes({
        url: 'blob:shared-original',
        mimeType: 'image/png',
        size: 4096,
        revoke: vi.fn(),
      });
    });
    await flushMicrotasks();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(clickedAnchors).toContainEqual({
      href: 'blob:shared-original',
      download: 'hi-res.png',
    });

    // Locally sent image cached in sentMediaPreviewCache downloads directly even when marked isLocalPreview
    const sentBlob = new Blob(['png-bytes'], { type: 'image/png' });
    sentMediaPreviewCache.register(['cindy-media://blobs/local-sent.png'], sentBlob, 'image/png');
    clickedAnchors.length = 0;

    await act(async () => {
      root.render(
        <I18nProvider>
          <ImageLightbox
            target={{
              url: 'cindy-media://blobs/local-sent.png',
              previewUrl: 'blob:mock-object-url',
              name: 'local-sent.png',
              executorId: 'dev-mac',
              executorOnline: true,
              isLocalPreview: true,
            }}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    const sentDownloadBtn = host.querySelector<HTMLButtonElement>('button.nara-lightbox-action');
    await act(async () => {
      sentDownloadBtn!.click();
    });
    await flushMicrotasks();

    expect(clickedAnchors).toContainEqual({
      href: 'blob:mock-object-url',
      download: 'local-sent.png',
    });

    // External web image shows an explicit "Open original" anchor for CORS-blocked origins
    await act(async () => {
      root.render(
        <I18nProvider>
          <ImageLightbox
            target={{
              url: 'https://cdn.example.com/photo.png',
              name: 'photo.png',
              isLocalPreview: true,
            }}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();
    const openOriginal = host.querySelector<HTMLAnchorElement>('a.nara-lightbox-action');
    expect(openOriginal?.getAttribute('href')).toBe('https://cdn.example.com/photo.png');

    // Lightbox fallback thumbnail request keeps the browser maxBytes cap when full-res fails
    fetchSpy.mockReset();
    fetchSpy.mockRejectedValueOnce(new Error('oversize full')).mockRejectedValueOnce(new Error('oversize thumb'));
    await act(async () => {
      root.render(
        <I18nProvider>
          <ImageLightbox
            target={{
              url: 'xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fhuge.gif',
              name: 'huge.gif',
              executorId: 'dev-mac',
              executorOnline: true,
              isLocalPreview: false,
            }}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      'dev-mac',
      `xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fhuge.gif&maxBytes=${BROWSER_DOWNLOAD_MAX_BYTES}`,
      expect.objectContaining({ thumbnail: false }),
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      'dev-mac',
      `xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fhuge.gif&maxBytes=${BROWSER_DOWNLOAD_MAX_BYTES}`,
      expect.objectContaining({ thumbnail: true }),
    );
  });

  it('reuses sentMediaPreviewCache in downloadDesktopMedia without redundant remote fetches', async () => {
    const blob = new Blob(['hello'], { type: 'text/plain' });
    sentMediaPreviewCache.register(['cindy-media://blobs/cached.txt'], blob, 'text/plain');
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia');
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    await downloadDesktopMedia({
      executorId: 'dev-mac',
      fetchUrl: 'cindy-media://blobs/cached.txt',
      fileName: 'cached.txt',
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  // Basis: Tool-output videos in ToolMediaStrip previously rendered only as filename download chips
  // with no video preview or inline playback. Managed videos within VIDEO_AUTO_PREVIEW_MAX_BYTES must
  // auto-preview inline via <video>, oversize videos must offer click-to-play with size, downloading
  // a loaded preview must reuse its blob URL without re-fetching, and decode errors must fall back cleanly.
  // Coverage gap: ToolMediaStrip had no video rendering or oversize/error fallback tests.
  // Minimal failing input: ToolMediaStrip with one normal cindy-media .mp4 and one >24MiB .mp4.
  // Tier: unit (jsdom)
  it('renders managed tool videos inline with preview, oversize click-to-play, cached download, and error fallback', async () => {
    remoteVideoCache.clear();
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async (_dev, url, opts) => {
      if (url === 'cindy-media://blobs/clip-ok.mp4') {
        return { url: 'blob:clip-ok', mimeType: 'video/mp4', size: 2 * 1024 * 1024 };
      }
      if (url === 'cindy-media://blobs/clip-large.mp4' && opts?.maxBytes === VIDEO_AUTO_PREVIEW_MAX_BYTES) {
        throw createMediaExceedsMaxBytesError(40 * 1024 * 1024, VIDEO_AUTO_PREVIEW_MAX_BYTES);
      }
      if (url === 'cindy-media://blobs/clip-large.mp4') {
        return { url: 'blob:clip-large', mimeType: 'video/mp4', size: 40 * 1024 * 1024 };
      }
      throw new Error(`unexpected url ${url}`);
    });
    const clickedAnchors: Array<{ href: string; download: string }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clickedAnchors.push({ href: this.href, download: this.download });
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <ToolMediaStrip
            media={[
              { kind: 'video', url: 'cindy-media://blobs/clip-ok.mp4', name: 'clip-ok.mp4' },
              { kind: 'video', url: 'cindy-media://blobs/clip-large.mp4', name: 'clip-large.mp4' },
            ]}
            mediaContext={BASE_CTX}
            visible={true}
            cacheScope="msg-1"
            onPreviewImage={() => {}}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    // Small managed clip auto-loads into an inline <video> preview
    const videoEl = host.querySelector<HTMLVideoElement>('video.nara-video-el');
    expect(videoEl?.getAttribute('src')).toBe('blob:clip-ok');
    expect(videoEl?.getAttribute('preload')).toBe('metadata');

    // Downloading the loaded clip reuses its blob URL without re-fetching from Desktop
    const dlBtn = host.querySelector<HTMLButtonElement>('button.nara-video-action-btn');
    expect(dlBtn).not.toBeNull();
    const callsBeforeDownload = fetchSpy.mock.calls.length;
    await act(async () => {
      dlBtn!.click();
    });
    await flushMicrotasks();
    expect(fetchSpy.mock.calls.length).toBe(callsBeforeDownload);
    expect(clickedAnchors).toContainEqual({ href: 'blob:clip-ok', download: 'clip-ok.mp4' });

    // Oversize clip (>24MiB) stays click-to-play and loads without maxBytes cap on click
    const playBtn = host.querySelector<HTMLButtonElement>('.nara-video-placeholder .nara-video-play-btn');
    expect(playBtn).not.toBeNull();
    expect(host.querySelector('.nara-video-placeholder-size')?.textContent).toContain('40');
    await act(async () => {
      playBtn!.click();
    });
    await flushMicrotasks();
    expect(host.querySelectorAll('video.nara-video-el')).toHaveLength(2);

    // Undecodable video falls back cleanly to a retryable placeholder with download
    await act(async () => {
      videoEl!.dispatchEvent(new Event('error'));
    });
    expect(host.querySelectorAll('video.nara-video-el')).toHaveLength(1);
    expect(host.querySelector('.nara-video-placeholder.is-error')).not.toBeNull();
    remoteVideoCache.clear();
  });

  // Basis: Auto-previewing videos must pause when the chat panel becomes hidden (`visible=false`),
  // abort in-flight loads when unmounted/hidden, and degrade to click-to-play on older hosts
  // that return MEDIA_PREFLIGHT_UNSUPPORTED.
  // Coverage gap: prior video preview tests did not cover panel-hide pause, abort-on-leave, or preflight fallback.
  // Minimal failing input: ToolMediaStrip toggled to visible=false while ready/loading, and preflight-unsupported host.
  // Tier: unit (jsdom)
  it('pauses video on panel hide, aborts in-flight auto-load on leave, and degrades to click-to-play when preflight is unsupported', async () => {
    remoteVideoCache.clear();
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async (_dev, url, opts) => {
      if (url === 'cindy-media://blobs/playing.mp4') {
        return { url: 'blob:playing', mimeType: 'video/mp4', size: 1024 };
      }
      if (url === 'cindy-media://blobs/slow.mp4') {
        capturedSignal = opts?.signal;
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true,
          });
        });
      }
      if (url === 'cindy-media://blobs/old-host.mp4' && opts?.requireBoundedPreflight) {
        throw createMediaPreflightUnsupportedError();
      }
      if (url === 'cindy-media://blobs/old-host.mp4') {
        return { url: 'blob:old-host', mimeType: 'video/mp4', size: 2048 };
      }
      throw new Error(`unexpected url ${url}`);
    });

    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    const renderStrip = async (visible: boolean) => {
      await act(async () => {
        root.render(
          <I18nProvider>
            <ToolMediaStrip
              media={[
                { kind: 'video', url: 'cindy-media://blobs/playing.mp4', name: 'playing.mp4' },
                { kind: 'video', url: 'cindy-media://blobs/slow.mp4', name: 'slow.mp4' },
                { kind: 'video', url: 'cindy-media://blobs/old-host.mp4', name: 'old-host.mp4' },
              ]}
              mediaContext={BASE_CTX}
              visible={visible}
              cacheScope="msg-2"
              onPreviewImage={() => {}}
            />
          </I18nProvider>,
        );
      });
      await flushMicrotasks();
    };

    await renderStrip(true);
    expect(host.querySelector('video.nara-video-el')?.getAttribute('src')).toBe('blob:playing');
    expect(capturedSignal?.aborted).toBe(false);
    // Older host without bounded preflight degrades to click-to-play (not error)
    expect(host.querySelector('.nara-video-placeholder.is-error')).toBeNull();
    const oldPlayBtn = host.querySelector<HTMLButtonElement>(
      'button.nara-video-play-btn[aria-label*="old-host.mp4"]',
    );
    expect(oldPlayBtn).not.toBeNull();

    // Hiding the chat panel pauses the active <video> and aborts the in-flight slow auto-load
    await renderStrip(false);
    expect(pauseSpy).toHaveBeenCalled();
    expect(capturedSignal?.aborted).toBe(true);

    // Explicit click on the older-host clip still loads without requireBoundedPreflight
    await renderStrip(true);
    const playAfterShow = host.querySelector<HTMLButtonElement>(
      'button.nara-video-play-btn[aria-label*="old-host.mp4"]',
    );
    await act(async () => {
      playAfterShow!.click();
    });
    await flushMicrotasks();
    expect(host.querySelectorAll('video.nara-video-el')).toHaveLength(2);

    // Click-to-play load also aborts when the panel hides so it does not hold the per-device queue
    remoteVideoCache.clear();
    let manualSignal: AbortSignal | undefined;
    vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async (_dev, url, opts) => {
      if (url === 'cindy-media://blobs/manual-big.mp4' && opts?.maxBytes === VIDEO_AUTO_PREVIEW_MAX_BYTES) {
        throw createMediaExceedsMaxBytesError(40 * 1024 * 1024, VIDEO_AUTO_PREVIEW_MAX_BYTES);
      }
      if (url === 'cindy-media://blobs/manual-big.mp4') {
        manualSignal = opts?.signal;
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true,
          });
        });
      }
      throw new Error(`unexpected url ${url}`);
    });
    const renderManual = async (visible: boolean) => {
      await act(async () => {
        root.render(
          <I18nProvider>
            <ToolMediaStrip
              media={[{ kind: 'video', url: 'cindy-media://blobs/manual-big.mp4', name: 'manual-big.mp4' }]}
              mediaContext={BASE_CTX}
              visible={visible}
              cacheScope="msg-manual"
              onPreviewImage={() => {}}
            />
          </I18nProvider>,
        );
      });
      await flushMicrotasks();
    };
    await renderManual(true);
    const manualBtn = host.querySelector<HTMLButtonElement>('button.nara-video-play-btn')!;
    act(() => manualBtn.click());
    await flushMicrotasks();
    expect(manualSignal?.aborted).toBe(false);
    await renderManual(false);
    expect(manualSignal?.aborted).toBe(true);
    remoteVideoCache.clear();
  });

  // Basis: Clicking Download while a video preview is still loading must join the in-flight preview
  // instead of launching a second full transfer, and downloading a clip whose presigned URL expired
  // must refresh it via fetchRemoteMedia instead of reusing the dead URL.
  // Coverage gap: prior tests only tested Download after preview settled with a non-expiring blob URL.
  // Minimal failing input: ToolMediaStrip with an in-flight clip clicked for download, and an expired OSS clip.
  // Tier: unit (jsdom)
  it('joins in-flight video preview on Download and refreshes expired presigned URLs', async () => {
    remoteVideoCache.clear();
    let resolveInFlight!: (v: { url: string; mimeType: string; size: number }) => void;
    let expiredCalls = 0;
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async (_dev, url) => {
      if (url === 'cindy-media://blobs/inflight.mp4') {
        return new Promise((resolve) => {
          resolveInFlight = resolve;
        });
      }
      if (url === 'cindy-media://blobs/expiring.mp4') {
        expiredCalls += 1;
        return {
          url: `https://oss.example/signed/v-${expiredCalls}.mp4`,
          mimeType: 'video/mp4',
          size: 512,
          expiresAt: expiredCalls === 1 ? Date.now() - 1_000 : Date.now() + 60_000,
        };
      }
      throw new Error(`unexpected url ${url}`);
    });
    const clickedAnchors: Array<{ href: string; download: string }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clickedAnchors.push({ href: this.href, download: this.download });
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'x-test-src': String(input) },
      });
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <ToolMediaStrip
            media={[
              { kind: 'video', url: 'cindy-media://blobs/inflight.mp4', name: 'inflight.mp4' },
              { kind: 'video', url: 'cindy-media://blobs/expiring.mp4', name: 'expiring.mp4' },
            ]}
            mediaContext={BASE_CTX}
            visible={true}
            cacheScope="msg-3"
            onPreviewImage={() => {}}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    // Download clicked while inflight.mp4 is still loading joins the existing preview transfer
    const inflightDlBtn = host.querySelector<HTMLButtonElement>(
      '.nara-video-placeholder-dl[aria-label*="inflight.mp4"]',
    )!;
    expect(inflightDlBtn).not.toBeNull();
    const inflightCallsBefore = fetchSpy.mock.calls.filter(([, u]) => u === 'cindy-media://blobs/inflight.mp4').length;
    expect(inflightCallsBefore).toBe(1);
    act(() => {
      inflightDlBtn.click();
    });
    resolveInFlight({ url: 'blob:joined-inflight', mimeType: 'video/mp4', size: 1024 });
    await flushMicrotasks();
    expect(fetchSpy.mock.calls.filter(([, u]) => u === 'cindy-media://blobs/inflight.mp4')).toHaveLength(1);
    expect(clickedAnchors).toContainEqual({ href: 'blob:joined-inflight', download: 'inflight.mp4' });

    // Download clicked on expiring.mp4 (whose presigned URL is already past expiresAt) refreshes via fetchRemoteMedia
    const expiringDlBtn = host.querySelector<HTMLButtonElement>(
      'button.nara-video-action-btn[aria-label*="expiring.mp4"]',
    )!;
    expect(expiringDlBtn).not.toBeNull();
    await act(async () => {
      expiringDlBtn.click();
    });
    await flushMicrotasks();
    expect(expiredCalls).toBe(2);
    remoteVideoCache.clear();
  });

  // Basis: If a revocable cached blob thumbnail is evicted between initial render and effect mount,
  // useRemoteDesktopImage must NOT stay stuck on the revoked blob URL and must re-fetch it cleanly.
  // Coverage gap: prior tests did not simulate render-to-effect eviction of a revocable cached blob.
  // Minimal failing input: pre-populated revocable remoteMediaCache entry evicted right before acquire().
  // Tier: unit (jsdom)
  it('reloads a cached revocable blob thumbnail if evicted between render and effect mount', async () => {
    remoteMediaCache.clear();
    const url = 'cindy-media://blobs/evicted-mid-render.gif';
    const key = buildRemoteThumbCacheKey(BASE_CTX.executorId, url);
    const revokeStale = vi.fn();
    const seeded = await remoteMediaCache.acquireOrLoad(key, async () => ({
      url: 'blob:stale-before-commit',
      mimeType: 'image/gif',
      size: 2048,
      revoke: revokeStale,
    }));
    seeded.release();

    const origAcquire = remoteMediaCache.acquire.bind(remoteMediaCache);
    let evictedOnce = false;
    vi.spyOn(remoteMediaCache, 'acquire').mockImplementation((k: string) => {
      if (!evictedOnce && k === key) {
        evictedOnce = true;
        remoteMediaCache.delete(key);
        return null;
      }
      return origAcquire(k);
    });

    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({
      url: 'blob:reloaded-after-evict',
      mimeType: 'image/gif',
      size: 2048,
      revoke: vi.fn(),
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <DesktopMarkdownImage
            fetchUrl={url}
            alt="gif"
            executorId={BASE_CTX.executorId}
            executorOnline={true}
            visible={true}
            onPreviewImage={() => {}}
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(revokeStale).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector('img')?.getAttribute('src')).toBe('blob:reloaded-after-evict');
    remoteMediaCache.clear();
  });

  // Basis: Mounted revocable blob thumbnails (e.g. streamed GIFs) must keep observing viewport
  // intersection and release their cache lease when scrolled out of view so LRU eviction can
  // actually revoke their object URLs, then reacquire/reload when scrolled back into view.
  // Coverage gap: prior tests did not test offscreen lease release for revocable thumbnails.
  // Minimal failing input: DesktopMarkdownImage with IntersectionObserver toggling in/out of view.
  // Tier: unit (jsdom)
  it('releases revocable blob thumbnail leases when scrolled out of view and reacquires on return', async () => {
    remoteMediaCache.clear();
    const url = 'cindy-media://blobs/viewport-lease.gif';
    const key = buildRemoteThumbCacheKey(BASE_CTX.executorId, url);
    const revokeBlob = vi.fn();
    const seeded = await remoteMediaCache.acquireOrLoad(key, async () => ({
      url: 'blob:viewport-gif-1',
      mimeType: 'image/gif',
      size: 4096,
      revoke: revokeBlob,
    }));
    seeded.release();

    const origIO = globalThis.IntersectionObserver;
    let observerCb: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    class MockIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observerCb = cb;
      }
      observe() {}
      disconnect() {
        observerCb = null;
      }
      unobserve() {}
    }
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      value: MockIntersectionObserver,
      configurable: true,
      writable: true,
    });

    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({
      url: 'blob:viewport-gif-2',
      mimeType: 'image/gif',
      size: 4096,
      revoke: vi.fn(),
    });

    try {
      await act(async () => {
        root.render(
          <I18nProvider>
            <DesktopMarkdownImage
              fetchUrl={url}
              alt="gif"
              executorId={BASE_CTX.executorId}
              executorOnline={true}
              visible={true}
              onPreviewImage={() => {}}
            />
          </I18nProvider>,
        );
      });
      await flushMicrotasks();

      // Initially offscreen: revocable blob is NOT pinned yet
      expect(host.querySelector('img')).toBeNull();
      expect(observerCb).not.toBeNull();

      // Scroll into view: acquires lease on cached blob without network fetch
      await act(async () => {
        observerCb?.([{ isIntersecting: true }]);
      });
      await flushMicrotasks();
      const renderedImg = host.querySelector<HTMLImageElement>('img');
      expect(renderedImg?.getAttribute('src')).toBe('blob:viewport-gif-1');
      expect(fetchSpy).not.toHaveBeenCalled();

      // Measure loaded image dimensions so releasing its blob offscreen preserves layout footprint
      vi.spyOn(renderedImg!, 'getBoundingClientRect').mockReturnValue({
        width: 320,
        height: 240,
        top: 0,
        left: 0,
        bottom: 240,
        right: 320,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect);
      await act(async () => {
        renderedImg!.dispatchEvent(new Event('load'));
      });

      // Evict while in view: lease keeps blob alive and observer remains attached
      remoteMediaCache.delete(key);
      expect(revokeBlob).not.toHaveBeenCalled();
      expect(observerCb).not.toBeNull();

      // Executor going offline while row stays visible & in view must NOT release the visible lease
      await act(async () => {
        root.render(
          <I18nProvider>
            <DesktopMarkdownImage
              fetchUrl={url}
              alt="gif"
              executorId={BASE_CTX.executorId}
              executorOnline={false}
              visible={true}
              onPreviewImage={() => {}}
            />
          </I18nProvider>,
        );
      });
      await flushMicrotasks();
      expect(revokeBlob).not.toHaveBeenCalled();
      expect(host.querySelector('img')?.getAttribute('src')).toBe('blob:viewport-gif-1');

      // Restore online before scrolling out of view and back in
      await act(async () => {
        root.render(
          <I18nProvider>
            <DesktopMarkdownImage
              fetchUrl={url}
              alt="gif"
              executorId={BASE_CTX.executorId}
              executorOnline={true}
              visible={true}
              onPreviewImage={() => {}}
            />
          </I18nProvider>,
        );
      });
      await flushMicrotasks();
      expect(revokeBlob).not.toHaveBeenCalled();

      // Scroll out of view: releases lease -> evicted blob revokes immediately while preserving responsive footprint
      await act(async () => {
        observerCb?.([{ isIntersecting: false }]);
      });
      await flushMicrotasks();
      expect(revokeBlob).toHaveBeenCalledTimes(1);
      expect(host.querySelector('img')).toBeNull();
      const placeholder = host.querySelector<HTMLElement>('.nara-md-image-placeholder');
      expect(placeholder?.style.width).toBe('320px');
      expect(placeholder?.style.maxWidth).toBe('100%');
      expect(placeholder?.style.height).toBe('auto');
      expect(placeholder?.style.aspectRatio).toBe('320 / 240');

      // Scroll back into view: reloads evicted thumbnail cleanly
      await act(async () => {
        observerCb?.([{ isIntersecting: true }]);
      });
      await flushMicrotasks();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(host.querySelector('img')?.getAttribute('src')).toBe('blob:viewport-gif-2');

      // Direct HTTPS image retry re-resolves the direct URL instead of failing as unfetchable
      await act(async () => {
        root.render(
          <I18nProvider>
            <DesktopMarkdownImage
              directUrl="https://cdn.example/banner.png"
              alt="banner"
              executorId={BASE_CTX.executorId}
              executorOnline={true}
              visible={true}
              onPreviewImage={() => {}}
            />
          </I18nProvider>,
        );
      });
      await flushMicrotasks();
      const directImg = host.querySelector<HTMLImageElement>('img');
      expect(directImg?.getAttribute('src')).toBe('https://cdn.example/banner.png');
      await act(async () => {
        directImg!.dispatchEvent(new Event('error'));
      });
      const retryBtn = host.querySelector<HTMLButtonElement>('.nara-msg-attach-chip-retry-btn');
      expect(retryBtn).not.toBeNull();
      await act(async () => {
        retryBtn!.click();
      });
      await flushMicrotasks();
      expect(host.querySelector('img')?.getAttribute('src')).toBe('https://cdn.example/banner.png');

      // Expired presigned URL on a remote thumbnail inside a link (no retry button) clears the
      // stale URL and silently refetches on the next viewport re-entry after <img> onError.
      let resolveFreshSigned!: (v: { url: string; mimeType: string; size: number }) => void;
      fetchSpy
        .mockResolvedValueOnce({
          url: 'https://oss.example/signed/expired-1.gif',
          mimeType: 'image/gif',
          size: 1024,
        })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFreshSigned = resolve;
            }),
        );
      await act(async () => {
        root.render(
          <I18nProvider>
            <DesktopMarkdownImage
              fetchUrl="cindy-media://blobs/expiring-lazy.gif"
              alt="lazy"
              executorId={BASE_CTX.executorId}
              executorOnline={true}
              visible={true}
              insideLink={true}
            />
          </I18nProvider>,
        );
      });
      await flushMicrotasks();
      await act(async () => {
        observerCb?.([{ isIntersecting: true }]);
      });
      await flushMicrotasks();
      const expiringImg = host.querySelector<HTMLImageElement>('img');
      expect(expiringImg?.getAttribute('src')).toBe('https://oss.example/signed/expired-1.gif');

      // Signed URL expired before lazy load -> onError immediately schedules ONE silent refetch
      // while still visible and in view (no scroll-away required), showing the loading placeholder
      // rather than the expired URL until the fresh URL resolves.
      await act(async () => {
        expiringImg!.dispatchEvent(new Event('error'));
      });
      await flushMicrotasks();
      expect(host.querySelector('img')).toBeNull();
      expect(host.querySelector('.nara-md-image-placeholder')).not.toBeNull();
      resolveFreshSigned({
        url: 'https://oss.example/signed/fresh-2.gif',
        mimeType: 'image/gif',
        size: 1024,
      });
      await flushMicrotasks();
      const freshImg = host.querySelector<HTMLImageElement>('img');
      expect(freshImg?.getAttribute('src')).toBe('https://oss.example/signed/fresh-2.gif');

      // A second onError on the refreshed presigned URL must NOT loop infinitely
      const callsAfterRefresh = fetchSpy.mock.calls.length;
      await act(async () => {
        freshImg!.dispatchEvent(new Event('error'));
      });
      await flushMicrotasks();
      expect(fetchSpy).toHaveBeenCalledTimes(callsAfterRefresh);
      expect(host.querySelector('img')).toBeNull();

      // Evicted unleased `sentMediaPreviewCache` blob failing onError must fall back to remote
      // fetch ONCE rather than being permanently locked as a corrupt decode failure.
      sentMediaPreviewCache.clear();
      const evictedUrl = 'cindy-media://blobs/evicted-sent-preview.png';
      sentMediaPreviewCache.register(
        [evictedUrl],
        new Blob(['sent-bytes'], { type: 'image/png' }),
        'image/png',
      );
      fetchSpy.mockClear();
      fetchSpy.mockResolvedValueOnce({
        url: 'blob:remote-fallback-after-evict',
        mimeType: 'image/png',
        size: 1024,
        revoke: vi.fn(),
      });
      await act(async () => {
        root.render(
          <I18nProvider>
            <DesktopMarkdownImage
              fetchUrl={evictedUrl}
              alt="evicted-sent"
              executorId={BASE_CTX.executorId}
              executorOnline={true}
              visible={true}
              insideLink={true}
            />
          </I18nProvider>,
        );
      });
      await flushMicrotasks();
      const sentImg = host.querySelector<HTMLImageElement>('img');
      expect(sentImg).not.toBeNull();
      // Evict the unleased sent preview before <img> loads, then fire onError
      sentMediaPreviewCache.clear();
      await act(async () => {
        sentImg!.dispatchEvent(new Event('error'));
      });
      await flushMicrotasks();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(host.querySelector('img')?.getAttribute('src')).toBe('blob:remote-fallback-after-evict');

      // Deterministic decode failure on a local `blob:` thumbnail must NOT auto-refetch on
      // subsequent viewport re-entries until the user triggers an explicit retry.
      const corruptRevoke = vi.fn();
      fetchSpy.mockClear();
      fetchSpy.mockResolvedValueOnce({
        url: 'blob:corrupt-img-1',
        mimeType: 'image/png',
        size: 1024,
        revoke: corruptRevoke,
      });
      await act(async () => {
        root.render(
          <I18nProvider>
            <DesktopMarkdownImage
              fetchUrl="cindy-media://blobs/corrupt-decode.png"
              alt="corrupt"
              executorId={BASE_CTX.executorId}
              executorOnline={true}
              visible={true}
              onPreviewImage={() => {}}
            />
          </I18nProvider>,
        );
      });
      await flushMicrotasks();
      await act(async () => {
        observerCb?.([{ isIntersecting: true }]);
      });
      await flushMicrotasks();
      const corruptImg = host.querySelector<HTMLImageElement>('img');
      expect(corruptImg?.getAttribute('src')).toBe('blob:corrupt-img-1');
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        corruptImg!.dispatchEvent(new Event('error'));
      });
      expect(host.querySelector('img')).toBeNull();
      expect(corruptRevoke).toHaveBeenCalledTimes(1);

      // Scrolling out and back in must stay failed with 0 extra fetches
      await act(async () => {
        observerCb?.([{ isIntersecting: false }]);
      });
      await act(async () => {
        observerCb?.([{ isIntersecting: true }]);
      });
      await flushMicrotasks();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(host.querySelector('img')).toBeNull();

      // Explicit retry button re-fetches cleanly
      fetchSpy.mockResolvedValueOnce({
        url: 'blob:corrupt-img-fixed-2',
        mimeType: 'image/png',
        size: 1024,
        revoke: vi.fn(),
      });
      const corruptRetryBtn = host.querySelector<HTMLButtonElement>('.nara-msg-attach-chip-retry-btn');
      expect(corruptRetryBtn).not.toBeNull();
      await act(async () => {
        corruptRetryBtn!.click();
      });
      await flushMicrotasks();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(host.querySelector('img')?.getAttribute('src')).toBe('blob:corrupt-img-fixed-2');
    } finally {
      Object.defineProperty(globalThis, 'IntersectionObserver', {
        value: origIO,
        configurable: true,
        writable: true,
      });
      remoteMediaCache.clear();
    }
  });

  it('requests mp4 compat for WebM playback on Safari/WebKit while downloading original WebM bytes', async () => {
    remoteVideoCache.clear();
    const canPlaySpy = vi
      .spyOn(HTMLMediaElement.prototype, 'canPlayType')
      .mockImplementation((type: string) => (type.startsWith('video/mp4') ? 'maybe' : ''));
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async (_dev, url, opts) => {
      if (url === 'cindy-media://blobs/demo.webm' && opts?.videoCompat === 'mp4') {
        return { url: 'blob:transcoded-mp4', mimeType: 'video/mp4', size: 2048 };
      }
      if (url === 'cindy-media://blobs/demo.webm' && opts?.videoCompat === undefined) {
        return { url: 'blob:original-webm', mimeType: 'video/webm', size: 1024 };
      }
      if (url.startsWith('xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fclip.webm')) {
        return {
          url: opts?.videoCompat === 'mp4' ? 'blob:rich-mp4' : 'blob:rich-webm',
          mimeType: opts?.videoCompat === 'mp4' ? 'video/mp4' : 'video/webm',
          size: 512,
        };
      }
      throw new Error(`unexpected ${url}`);
    });
    const clickedAnchors: Array<{ href: string; download: string }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clickedAnchors.push({ href: this.href, download: this.download });
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <>
            <DesktopVideoPreview
              executorId="dev-mac"
              executorOnline={true}
              fetchUrl="cindy-media://blobs/demo.webm"
              fileName="demo.webm"
              visible={true}
            />
            <RichDeviceMedia
              kind="video"
              executorId="dev-mac"
              executorOnline={true}
              fetchUrl="xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Fclip.webm"
              fileName="clip.webm"
              label="Clip"
              visible={true}
            />
          </>
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    const videoEl = host.querySelector<HTMLVideoElement>('video.nara-video-el');
    expect(videoEl?.getAttribute('src')).toBe('blob:transcoded-mp4');
    expect(fetchSpy).toHaveBeenCalledWith(
      'dev-mac',
      'cindy-media://blobs/demo.webm',
      expect.objectContaining({ thumbnail: false, videoCompat: 'mp4' }),
    );

    const dlBtn = host.querySelector<HTMLButtonElement>('button.nara-video-action-btn')!;
    await act(async () => {
      dlBtn.click();
    });
    await flushMicrotasks();

    const downloadCall = fetchSpy.mock.calls.find(
      ([, url, opts]) => url === 'cindy-media://blobs/demo.webm' && opts?.videoCompat === undefined,
    );
    expect(downloadCall).toBeDefined();
    expect(clickedAnchors).toContainEqual({ href: 'blob:original-webm', download: 'demo.webm' });

    const richPlayBtn = host.querySelector<HTMLButtonElement>('button.rich-answer-device-media')!;
    await act(async () => {
      richPlayBtn.click();
    });
    await flushMicrotasks();
    expect(fetchSpy).toHaveBeenCalledWith(
      'dev-mac',
      expect.stringContaining('clip.webm'),
      expect.objectContaining({ thumbnail: false, videoCompat: 'mp4' }),
    );
    const richVideo = host.querySelector<HTMLVideoElement>('video[aria-label="Clip"]');
    expect(richVideo?.getAttribute('src')).toBe('blob:rich-mp4');

    canPlaySpy.mockRestore();
    remoteVideoCache.clear();
  });

  it('auto-retries DesktopMarkdownImage with bounded backoff and focus/online recovery while skipping permanent errors and cleaning up on unmount', async () => {
    vi.useFakeTimers();
    remoteMediaCache.clear();
    const fetchSpy = vi
      .spyOn(api, 'fetchRemoteMedia')
      .mockRejectedValueOnce(new Error('INVOKE_TIMEOUT'))
      .mockRejectedValueOnce(new Error('INVOKE_TIMEOUT'))
      .mockRejectedValueOnce(new Error('INVOKE_TIMEOUT'))
      .mockRejectedValueOnce(new Error('INVOKE_TIMEOUT'))
      .mockResolvedValueOnce({
        url: 'blob:recovered-img',
        mimeType: 'image/png',
        size: 512,
        revoke: vi.fn(),
      });

    await act(async () => {
      root.render(
        <I18nProvider>
          <DesktopMarkdownImage
            fetchUrl="cindy-media://blobs/retry-img.png"
            alt="retry"
            fileName="retry-img.png"
            executorId="dev-mac"
            executorOnline={true}
            visible={true}
            onPreviewImage={() => {}}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(4);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(4);

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    expect(host.querySelector('img')?.getAttribute('src')).toBe('blob:recovered-img');

    fetchSpy.mockReset();
    fetchSpy.mockRejectedValue(
      Object.assign(new Error('[MEDIA_SOURCE_MISSING] missing'), { code: 'MEDIA_SOURCE_MISSING' }),
    );
    await act(async () => {
      root.render(
        <I18nProvider>
          <DesktopMarkdownImage
            fetchUrl="cindy-media://blobs/missing-img.png"
            alt="missing"
            fileName="missing-img.png"
            executorId="dev-mac"
            executorOnline={true}
            visible={true}
            onPreviewImage={() => {}}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fetchSpy.mockReset();
    fetchSpy.mockRejectedValue(new Error('network blip'));
    await act(async () => {
      root.render(
        <I18nProvider>
          <DesktopMarkdownImage
            fetchUrl="cindy-media://blobs/unmount-img.png"
            alt="unmount"
            fileName="unmount-img.png"
            executorId="dev-mac"
            executorOnline={true}
            visible={true}
            onPreviewImage={() => {}}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    root = createRoot(host);
    vi.useRealTimers();
    remoteMediaCache.clear();
  });

  it('auto-retries DesktopVideoPreview with bounded backoff and online/focus recovery without retrying permanent errors', async () => {
    vi.useFakeTimers();
    remoteVideoCache.clear();
    const fetchSpy = vi
      .spyOn(api, 'fetchRemoteMedia')
      .mockRejectedValueOnce(new Error('FILE_PEER_SLOW'))
      .mockRejectedValueOnce(new Error('FILE_PEER_SLOW'))
      .mockRejectedValueOnce(new Error('FILE_PEER_SLOW'))
      .mockRejectedValueOnce(new Error('FILE_PEER_SLOW'))
      .mockResolvedValueOnce({
        url: 'blob:recovered-video',
        mimeType: 'video/mp4',
        size: 1024,
        revoke: vi.fn(),
      });

    await act(async () => {
      root.render(
        <I18nProvider>
          <DesktopVideoPreview
            executorId="dev-mac"
            executorOnline={true}
            fetchUrl="cindy-media://blobs/retry-clip.mp4"
            fileName="retry-clip.mp4"
            visible={true}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.nara-video-placeholder.is-error')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(4);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(4);

    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    expect(host.querySelector('video.nara-video-el')?.getAttribute('src')).toBe('blob:recovered-video');

    fetchSpy.mockReset();
    fetchSpy.mockRejectedValue(
      Object.assign(new Error('[CHANNEL_NOT_ALLOWED] unsupported'), { code: 'CHANNEL_NOT_ALLOWED' }),
    );
    await act(async () => {
      root.render(
        <I18nProvider>
          <DesktopVideoPreview
            executorId="dev-mac"
            executorOnline={true}
            fetchUrl="cindy-media://blobs/perm-clip.mp4"
            fileName="perm-clip.mp4"
            visible={true}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    vi.useRealTimers();
    remoteVideoCache.clear();
  });

  it('bounds retries for broken presigned video and image URLs until media actually decodes or loads', async () => {
    vi.useFakeTimers();
    remoteVideoCache.clear();
    remoteMediaCache.clear();

    const videoFetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async () => ({
      url: `https://cdn.example.com/broken-video-${Math.random()}.mp4`,
      mimeType: 'video/mp4',
      size: 2048,
    }));

    await act(async () => {
      root.render(
        <I18nProvider>
          <DesktopVideoPreview
            executorId="dev-mac"
            executorOnline={true}
            fetchUrl="cindy-media://blobs/broken-presigned.mp4"
            fileName="broken-presigned.mp4"
            visible={true}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(videoFetchSpy).toHaveBeenCalledTimes(1);

    for (const [expectedCount, delayMs] of [
      [2, 2_000],
      [3, 4_000],
      [4, 8_000],
    ] as const) {
      const videoEl = host.querySelector<HTMLVideoElement>('video.nara-video-el');
      expect(videoEl).not.toBeNull();
      await act(async () => {
        videoEl!.dispatchEvent(new Event('loadedmetadata'));
        videoEl!.dispatchEvent(new Event('error'));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delayMs);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(videoFetchSpy).toHaveBeenCalledTimes(expectedCount);
    }

    const fourthVideoEl = host.querySelector<HTMLVideoElement>('video.nara-video-el');
    expect(fourthVideoEl).not.toBeNull();
    await act(async () => {
      fourthVideoEl!.dispatchEvent(new Event('loadedmetadata'));
      fourthVideoEl!.dispatchEvent(new Event('error'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.resolve();
    });
    expect(videoFetchSpy).toHaveBeenCalledTimes(4);

    const retryBtn = host.querySelector<HTMLButtonElement>('.nara-video-play-btn');
    expect(retryBtn).not.toBeNull();
    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(videoFetchSpy).toHaveBeenCalledTimes(5);
    const decodedVideoEl = host.querySelector<HTMLVideoElement>('video.nara-video-el');
    expect(decodedVideoEl).not.toBeNull();
    await act(async () => {
      decodedVideoEl!.dispatchEvent(new Event('loadeddata'));
    });
    await act(async () => {
      decodedVideoEl!.dispatchEvent(new Event('error'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      await Promise.resolve();
    });
    expect(videoFetchSpy).toHaveBeenCalledTimes(6);

    videoFetchSpy.mockReset();
    let imgAttempt = 0;
    videoFetchSpy.mockImplementation(async () => {
      imgAttempt += 1;
      return {
        url: `https://cdn.example.com/broken-img-${imgAttempt}.png`,
        mimeType: 'image/png',
        size: 1024,
      };
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <DesktopMarkdownImage
            fetchUrl="cindy-media://blobs/broken-presigned-img.png"
            alt="broken-presigned-img"
            executorId="dev-mac"
            executorOnline={true}
            visible={true}
            insideLink={true}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(videoFetchSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      host.querySelector<HTMLImageElement>('img')!.dispatchEvent(new Event('error'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(videoFetchSpy).toHaveBeenCalledTimes(2);

    for (const [expectedCount, delayMs] of [
      [3, 2_000],
      [4, 4_000],
      [5, 8_000],
    ] as const) {
      const imgEl = host.querySelector<HTMLImageElement>('img');
      expect(imgEl).not.toBeNull();
      await act(async () => {
        imgEl!.dispatchEvent(new Event('error'));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delayMs);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(videoFetchSpy).toHaveBeenCalledTimes(expectedCount);
    }

    const lastImg = host.querySelector<HTMLImageElement>('img');
    expect(lastImg).not.toBeNull();
    await act(async () => {
      lastImg!.dispatchEvent(new Event('error'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.resolve();
    });
    expect(videoFetchSpy).toHaveBeenCalledTimes(5);

    vi.useRealTimers();
    remoteVideoCache.clear();
    remoteMediaCache.clear();
  });

  it('starts only one video fetch when an errored auto-preview reconnects and still recovers explicit playback on reconnect', async () => {
    remoteVideoCache.clear();
    const signals: AbortSignal[] = [];
    const fetchSpy = vi
      .spyOn(api, 'fetchRemoteMedia')
      .mockRejectedValueOnce(new Error('FILE_PEER_SLOW'))
      .mockImplementationOnce(async (_dev, _url, opts) => {
        if (opts?.signal) signals.push(opts.signal);
        return {
          url: 'blob:auto-reconnected',
          mimeType: 'video/mp4',
          size: 1024,
          revoke: vi.fn(),
        };
      });

    const renderAuto = (online: boolean) =>
      act(async () => {
        root.render(
          <I18nProvider>
            <DesktopVideoPreview
              executorId="dev-mac"
              executorOnline={online}
              fetchUrl="cindy-media://blobs/auto-reconnect.mp4"
              fileName="auto-reconnect.mp4"
              visible={true}
            />
          </I18nProvider>,
        );
      });

    await renderAuto(true);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.nara-video-placeholder.is-error')).not.toBeNull();

    await renderAuto(false);
    await renderAuto(true);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(signals[0]?.aborted).toBe(false);
    expect(host.querySelector('video.nara-video-el')?.getAttribute('src')).toBe(
      'blob:auto-reconnected',
    );

    fetchSpy.mockReset();
    fetchSpy
      .mockRejectedValueOnce(new Error('FILE_PEER_SLOW'))
      .mockResolvedValueOnce({
        url: 'blob:explicit-reconnected',
        mimeType: 'video/mp4',
        size: 1024,
        revoke: vi.fn(),
      });

    const renderExplicit = (online: boolean) =>
      act(async () => {
        root.render(
          <I18nProvider>
            <DesktopVideoPreview
              executorId="dev-mac"
              executorOnline={online}
              fetchUrl="cindy-media://blobs/explicit-reconnect.mp4"
              fileName="explicit-reconnect.mp4"
              autoPreview={false}
              visible={true}
            />
          </I18nProvider>,
        );
      });

    await renderExplicit(true);
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.nara-video-play-btn')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.nara-video-placeholder.is-error')).not.toBeNull();

    await renderExplicit(false);
    await renderExplicit(true);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(host.querySelector('video.nara-video-el')?.getAttribute('src')).toBe(
      'blob:explicit-reconnected',
    );
    remoteVideoCache.clear();
  });

  it('skips backoff retries without spending budget while document is hidden and recovers on visibilitychange or focus', async () => {
    vi.useFakeTimers();
    remoteMediaCache.clear();
    const originalHidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
    let hidden = true;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });

    try {
      const fetchSpy = vi
        .spyOn(api, 'fetchRemoteMedia')
        .mockRejectedValueOnce(new Error('transient-1'))
        .mockRejectedValueOnce(new Error('transient-2'))
        .mockRejectedValueOnce(new Error('transient-3'))
        .mockRejectedValueOnce(new Error('transient-4'))
        .mockRejectedValueOnce(new Error('transient-5'))
        .mockResolvedValueOnce({
          url: 'blob:recovered-after-visible',
          mimeType: 'image/png',
          size: 512,
          revoke: vi.fn(),
        });

      await act(async () => {
        root.render(
          <I18nProvider>
            <DesktopMarkdownImage
              fetchUrl="cindy-media://blobs/hidden-tab-retry.png"
              alt="hidden-tab-retry"
              executorId="dev-mac"
              executorOnline={true}
              visible={true}
              insideLink={true}
            />
          </I18nProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
        window.dispatchEvent(new Event('focus'));
        await Promise.resolve();
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      hidden = false;
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchSpy).toHaveBeenCalledTimes(3);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchSpy).toHaveBeenCalledTimes(4);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(8_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchSpy).toHaveBeenCalledTimes(5);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fetchSpy).toHaveBeenCalledTimes(5);

      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchSpy).toHaveBeenCalledTimes(6);
      expect(host.querySelector('img')?.getAttribute('src')).toBe('blob:recovered-after-visible');
    } finally {
      if (originalHidden) {
        Object.defineProperty(document, 'hidden', originalHidden);
      } else {
        delete (document as { hidden?: boolean }).hidden;
      }
      vi.useRealTimers();
      remoteMediaCache.clear();
    }
  });
});
