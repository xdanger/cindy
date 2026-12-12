// @vitest-environment jsdom
// Basis: a file a tool read or changed opens from its activity row (Desktop parity). The row keeps
// two controls side by side: the file name opens the file, the rest of the row unfolds the step.
// Coverage gap: activity rows had no interaction test, and nothing covered reading a file's text
// over the media channel or the states shown when it cannot be drawn.
// Minimal failing input: a `Read` step for `/…/notes.md`; a device that refuses the file as over the
// size limit; a `.pdf` path, which must not be fetched at all.
// Tier: unit (jsdom)
//
// Basis: a file the assistant links opens as a tab of the thread and is drawn by its kind; a file
// that is not text says so there, and every file keeps a download above it (apps/nara file viewer).
// Coverage gap: only `.html` links opened the viewer, and nothing covered the tab a file is named
// by, the table and coloured-source drawings, or reading a file again on returning to its tab.
// Minimal failing input: a link to `dist/app.zip`; a file tab whose id would carry the device path
// into the page URL; a `.csv` with a quoted comma or 101 columns; a comment left open across the
// 200-line chunk boundary; a 10,200-line file, which must not put 10,200 rows in the page; a tab
// shown again after the file changed on the device, or a turn ending while the file is being read.
// Tier: unit (jsdom). The pure cases share this file because they are the same viewer's inputs.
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
import { UserMessageAttachments } from './components/ComposerAttachments';
import { ToolMediaStrip } from './components/DesktopMediaViews';
import { FilePreviewModal } from './components/FilePreviewModal';
import { FileTabPreview } from './components/FilePreviewPane';
import { MarkdownProse } from './components/MarkdownProse';
import { resolveDesktopMediaTarget, type DesktopMediaContext } from './desktopMedia';
import { SOURCE_CHUNK_LINES, highlightSource, languageForFence, languageForFile, type SourceLine } from './fileHighlight';
import {
  FILE_PREVIEW_MAX_BYTES,
  HTML_PREVIEW_MAX_BYTES,
  PDF_PREVIEW_MAX_BYTES,
  fileTabForTarget,
  loadFilePreviewContent,
  prepareHtmlPreviewSrcDoc,
  resolveFilePreviewTarget,
  resolveFileTabTarget,
  resolveLinkedFilePreviewTarget,
  type FilePreviewTarget,
} from './filePreview';
import { parseDelimitedText } from './fileTable';
import { I18nProvider } from './i18n';
import { getThreadTabsState, openThreadFeatureTab, parseFeatureTabFromId } from './threadTabs';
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
    ['out/report.pdf', { kind: 'pdf', markdown: false }],
    ['dist/app.zip', { kind: 'binary', markdown: false }],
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

describe('a file as a thread tab', () => {
  it.each([
    ['docs/notes.md', 'notes.md'],
    ['out/report.pdf', 'report.pdf'],
    ['dist/app.zip', 'app.zip'],
    ['/etc/hosts', 'hosts'],
  ])('names the tab for %s by the file, keeps its path out of the URL, and finds the file again', (filePath, name) => {
    const target = resolveFilePreviewTarget(filePath, CTX)!;
    const tab = fileTabForTarget(target);
    expect(tab).toMatchObject({ kind: 'file', title: name });
    // The id is what the page URL carries, and the server hosting Nara sees: no part of the path.
    expect(tab.id).toMatch(/^file:[0-9a-z]+$/);
    // Opening the same file again goes to the same tab.
    expect(fileTabForTarget(resolveFilePreviewTarget(filePath, CTX)!).id).toBe(tab.id);
    // The tab as the thread keeps it is enough to read the file again after a reload.
    const kept = getThreadTabsState(openThreadFeatureTab({}, 'dev-mac::sess-1', tab), 'dev-mac::sess-1').tabs[0]!;
    expect(resolveFileTabTarget(kept, CTX)).toEqual(target);
  });

  it('gives different files different tabs, down to a trailing space in the name', () => {
    const linked = (path: string, fileName: string) =>
      resolveLinkedFilePreviewTarget({ fetchUrl: `xdt-file://open?path=${encodeURIComponent(path)}`, fileName }, CTX)!;
    const plain = linked('/Users/alice/demo/notes.txt', 'notes.txt');
    const spaced = linked('/Users/alice/demo/notes.txt ', 'notes.txt ');
    expect(fileTabForTarget(spaced).id).not.toBe(fileTabForTarget(plain).id);
    const kept = getThreadTabsState(openThreadFeatureTab({}, 't', fileTabForTarget(spaced)), 't').tabs[0]!;
    expect(new URL(resolveFileTabTarget(kept, CTX)!.fetchUrl).searchParams.get('path')).toBe(
      '/Users/alice/demo/notes.txt ',
    );
  });

  it('opens nothing for a file tab that does not say where its file is', () => {
    // A link from another browser carries the tab's id only, so it lands on the conversation.
    expect(parseFeatureTabFromId('file')).toBeNull();
    expect(parseFeatureTabFromId('file:1x2y3z')).toBeNull();
    expect(resolveFileTabTarget({ id: 'file:1x2y3z', kind: 'file' }, CTX)).toBeNull();
    // An SSH task's text files cannot be read, so its tab has nothing to show either.
    const tab = fileTabForTarget(resolveFilePreviewTarget('docs/notes.md', CTX)!);
    expect(resolveFileTabTarget(tab, { ...CTX, remoteHostId: 'host-1' })).toBeNull();
  });

  it('upgrades persisted legacy binary tabs for .pdf files to pdf preview', () => {
    const legacyPdfTab = {
      id: 'file:legacy1',
      kind: 'file' as const,
      title: 'statement.pdf',
      params: {
        url: 'xdt-file://open?path=%2FUsers%2Falice%2Fdemo%2Fstatement.pdf',
        name: 'statement.pdf',
        kind: 'binary',
      },
    };
    expect(resolveFileTabTarget(legacyPdfTab, CTX)).toMatchObject({
      kind: 'pdf',
      fileName: 'statement.pdf',
    });
  });
});

describe('reading a file for its drawing', () => {
  it.each([
    ['verify.ts', '', 'typescript'],
    ['Dockerfile', '', 'docker'],
    ['Dockerfile.prod', '', 'docker'],
    ['notes.md', '', 'markdown'],
    ['deploy', '#!/usr/bin/env -S node --no-warnings\nmain()\n', 'javascript'],
    ['run', '#!/bin/zsh\necho hi\n', 'bash'],
    ['LICENSE', 'MIT License\n', null],
    ['data.unknownext', '#! not an interpreter', null],
    ['constructor', '', null],
  ])('colours %s as the language its name or first line gives', (fileName, text, language) => {
    expect(languageForFile(fileName, text)).toBe(language);
  });

  // A code block names its language however its writer likes; a name that is no language at
  // all (including one that happens to be a property of every object) leaves the block plain.
  it.each([
    ['typescript', 'typescript'],
    ['TS', 'typescript'],
    ['ts{1,3}', 'typescript'],
    ['py', 'python'],
    ['Shell', 'bash'],
    ['c++', 'cpp'],
    ['yml', 'yaml'],
    ['dockerfile', 'docker'],
    ['index.ts', 'typescript'],
    ['.ts', 'typescript'],
    ['text', null],
    ['constructor', null],
    ['', null],
  ])('colours a code block named %j as %s', (name, language) => {
    expect(languageForFence(name)).toBe(language);
  });

  it('keeps a comment coloured as a comment past the end of the chunk it opens in', async () => {
    // The file is coloured a chunk at a time: line 201 only reads as a comment if the grammar
    // carries over what line 200 left open.
    const lines = Array.from({ length: SOURCE_CHUNK_LINES + 2 }, (_, index) => `const v${index} = ${index};`);
    lines[SOURCE_CHUNK_LINES - 1] = '/* opened here';
    lines[SOURCE_CHUNK_LINES] = 'const stillComment = 1;';
    lines[SOURCE_CHUNK_LINES + 1] = '*/ const code = 2;';
    const chunks: SourceLine[][] = [];
    await highlightSource({
      lang: 'typescript',
      lines,
      signal: new AbortController().signal,
      onChunk: (index, chunk) => {
        chunks[index] = chunk;
      },
    });
    expect(chunks.map((chunk) => chunk.length)).toEqual([SOURCE_CHUNK_LINES, 2]);
    const commentColor = chunks[0]![SOURCE_CHUNK_LINES - 1]![0]!.color;
    expect(commentColor).toMatch(/^var\(--nara-syn-/);
    expect(chunks[1]![0]).toEqual([{ content: 'const stillComment = 1;', color: commentColor }]);
    // Text is never lost or reordered by colouring it.
    expect(chunks.flat().map((line) => line.map((token) => token.content).join(''))).toEqual(lines);
    const keyword = chunks[1]![1]!.find((token) => token.content.trim() === 'const')!;
    expect(keyword.color).not.toBe(commentColor);
  });

  it('stops colouring a file whose viewer has gone', async () => {
    const controller = new AbortController();
    const onChunk = vi.fn(() => controller.abort());
    const lines = Array.from({ length: SOURCE_CHUNK_LINES * 3 }, () => 'x = 1');
    await highlightSource({ lang: 'python', lines, signal: controller.signal, onChunk });
    expect(onChunk).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'a quoted cell holding the separator, a line break and a quote',
      'name,note\r\n"Doe, Jane","said ""hi""\nthen left"\r\n',
      ',',
      { header: ['name', 'note'], rows: [['Doe, Jane', 'said "hi"\nthen left']], totalRows: 1, totalColumns: 2, numeric: [false, false] },
    ],
    [
      'ragged rows, blank lines and a byte order mark',
      '\uFEFFregion\tp50\tp99\n\neu\t12.5\t1,204\nus\t9\n',
      '\t',
      { header: ['region', 'p50', 'p99'], rows: [['eu', '12.5', '1,204'], ['us', '9', '']], totalRows: 2, totalColumns: 3, numeric: [false, true, true] },
    ],
    [
      'a column that only looks numeric in places',
      'id,code\n1,007\n2,A7\n3,\n',
      ',',
      { header: ['id', 'code'], rows: [['1', '007'], ['2', 'A7'], ['3', '']], totalRows: 3, totalColumns: 2, numeric: [true, false] },
    ],
    ['an empty file', '', ',', { header: [], rows: [], totalRows: 0, totalColumns: 0, numeric: [] }],
  ])('reads %s into table rows', (_label, text, delimiter, expected) => {
    expect(parseDelimitedText(text, delimiter)).toEqual(expected);
  });

  it('draws the first rows of a long table and still counts the rest', () => {
    const text = `n\n${Array.from({ length: 2_500 }, (_, index) => index).join('\n')}\n`;
    const table = parseDelimitedText(text, ',');
    expect(table.rows).toHaveLength(2_000);
    expect(table.rows[1_999]).toEqual(['1999']);
    expect(table.totalRows).toBe(2_500);
    // A wide table draws fewer rows: it is the cells that cost, however small the file.
    const wide = parseDelimitedText(`${Array.from({ length: 100 }, () => 'h').join(',')}\n${',\n'.repeat(2_000)}`, ',');
    expect(wide.rows).toHaveLength(300);
    expect(wide.totalRows).toBe(2_000);
    // A wider row past the rows drawn still counts: the reader is told columns are left out.
    const wideTail = parseDelimitedText(`${text}${Array.from({ length: 101 }, () => 'x').join(',')}\n`, ',');
    expect(wideTail.header).toEqual(['n']);
    expect(wideTail.totalColumns).toBe(101);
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
    // One row per line of the file; the final newline ends the last line instead of adding one.
    const sourceLines = Array.from(container.querySelectorAll('.nara-file-preview-source .nara-src-line'));
    expect(sourceLines.map((line) => line.textContent)).toEqual(['# Notes', '', 'first', 'second']);
  });

  it('draws a CSV file as a table and keeps its text one click away', async () => {
    serveFile('region,p99\n"eu, west",1204\nus,987\n');
    await openViewer('data/latency.csv');
    const cells = (selector: string) =>
      Array.from(container.querySelectorAll(`.nara-file-preview-body ${selector}`)).map((cell) => cell.textContent);
    expect(cells('thead th[scope="col"]')).toEqual(['region', 'p99']);
    expect(cells('tbody td:not([aria-hidden])')).toEqual(['eu, west', '1204', 'us', '987']);
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="View source"]')!.click());
    expect(container.querySelector('.nara-file-preview-body table')).toBeNull();
    expect(container.querySelector('.nara-file-preview-source .nara-src-line')?.textContent).toBe('region,p99');
  });

  it('says so when a table is cut short of its columns', async () => {
    serveFile(`${Array.from({ length: 101 }, (_, index) => `c${index}`).join(',')}\n1,2\n`);
    await openViewer('data/wide.csv');
    expect(container.querySelectorAll('.nara-file-preview-body thead th[scope="col"]')).toHaveLength(100);
    expect(container.querySelector('.nara-fp-table-more')?.textContent).toBe('First 100 of 101 columns');
  });

  it('keeps only the lines near the view of a very long file in the page', async () => {
    // jsdom has no IntersectionObserver; the one given here is driven by hand.
    let report!: (entries: Partial<IntersectionObserverEntry>[]) => void;
    const observed: Element[] = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: IntersectionObserverEntry[]) => void) {
          report = (entries) => callback(entries as IntersectionObserverEntry[]);
        }
        observe(element: Element) {
          observed.push(element);
        }
        disconnect() {}
      },
    );
    try {
      serveFile(Array.from({ length: 10_200 }, (_, index) => `line ${index + 1}`).join('\n'));
      await openViewer('logs/relay.log');
      const drawn = () => Array.from(container.querySelectorAll<HTMLElement>('.nara-src-line'));
      // Every chunk holds its place, and only the first has its lines.
      expect(observed).toHaveLength(51);
      expect(drawn()).toHaveLength(200);
      const inView = { height: 800 } as DOMRectReadOnly;

      // Scrolled far down: that chunk is drawn, numbered from where it starts, and the first is put away.
      const far = observed[30]!;
      act(() =>
        report([
          { target: far, isIntersecting: true, rootBounds: inView },
          {
            target: observed[0]!,
            isIntersecting: false,
            rootBounds: inView,
            boundingClientRect: { height: 4_000 } as DOMRectReadOnly,
          },
        ]),
      );
      expect(drawn()).toHaveLength(200);
      expect(drawn()[0]!.textContent).toBe('line 6001');
      expect(drawn()[0]!.style.counterReset).toBe('nara-src-line 6000');
      // The chunk put away keeps the height it had, so what follows does not move.
      expect((observed[0] as HTMLElement).style.blockSize).toBe('4000px');

      // In a background tab the pane has no layout and everything reports as gone with no height.
      // Nothing is put away on that, so the return finds the file where it was left.
      act(() =>
        report([
          { target: far, isIntersecting: false, rootBounds: null, boundingClientRect: { height: 0 } as DOMRectReadOnly },
        ]),
      );
      expect(drawn()[0]!.textContent).toBe('line 6001');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('opens every linked file in the viewer, drawn or not, even while the device is offline', async () => {
    const onPreviewFile = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider>
          <MarkdownProse
            text="[notes](docs/notes.md) [bundle](dist/app.zip) [clip](out/clip.mp4)"
            mediaContext={{ ...CTX, executorOnline: false, onPreviewFile }}
          />
        </I18nProvider>,
      );
    });
    const links = Array.from(container.querySelectorAll<HTMLButtonElement>('button.nara-md-file-link'));
    expect(links.map((link) => link.disabled)).toEqual([false, false, false]);
    for (const link of links) act(() => link.click());
    expect(onPreviewFile.mock.calls.map(([target]) => [target.fileName, target.kind])).toEqual([
      ['notes.md', 'text'],
      ['app.zip', 'binary'],
      ['clip.mp4', 'binary'],
    ]);
  });

  function renderFileTab(filePath: string, props: { active: boolean; agentRunning?: boolean; online?: boolean }) {
    const tab = fileTabForTarget(resolveFilePreviewTarget(filePath, CTX)!);
    return act(async () => {
      root.render(
        <I18nProvider>
          <FileTabPreview
            tab={tab}
            mediaContext={{ ...CTX, executorOnline: props.online ?? true }}
            active={props.active}
            agentRunning={props.agentRunning ?? false}
          />
        </I18nProvider>,
      );
    });
  }

  it('reads a file tab only while it is shown, and again without a spinner on return or when the turn ends', async () => {
    vi.useFakeTimers();
    try {
      const tabId = 'release-notes.txt';
      const { fetchMedia } = serveFile('v1\n');
      const source = () =>
        Array.from(container.querySelectorAll('.nara-file-preview-source .nara-src-line')).map((line) => line.textContent);

      // Kept in a background tab, it asks the device for nothing.
      await renderFileTab(tabId, { active: false });
      expect(fetchMedia).not.toHaveBeenCalled();

      await renderFileTab(tabId, { active: true });
      expect(fetchMedia).toHaveBeenCalledTimes(1);
      expect(new URL(fetchMedia.mock.calls[0]![1]).searchParams.get('path')).toBe('/Users/alice/demo/release-notes.txt');
      expect(source()).toEqual(['v1']);

      // Flicking away and straight back is not worth a second read.
      await renderFileTab(tabId, { active: false });
      await renderFileTab(tabId, { active: true });
      expect(fetchMedia).toHaveBeenCalledTimes(1);

      // The file changes on the device while another tab is in front.
      await renderFileTab(tabId, { active: false });
      vi.advanceTimersByTime(3_000);
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('v2\nmore\n'));
      expect(fetchMedia).toHaveBeenCalledTimes(1);
      let release!: () => void;
      fetchMedia.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ url: 'blob:demo', mimeType: 'text/plain', size: 8, revoke: () => undefined });
          }),
      );
      await renderFileTab(tabId, { active: true });
      expect(fetchMedia).toHaveBeenCalledTimes(2);
      // While the new copy is on its way the old one stays on screen.
      expect(container.querySelector('.nara-file-preview-status')).toBeNull();
      expect(source()).toEqual(['v1']);
      await act(async () => release());
      expect(source()).toEqual(['v2', 'more']);

      // The agent finishing its turn is when the file is most likely to have changed.
      vi.advanceTimersByTime(3_000);
      await renderFileTab(tabId, { active: true, agentRunning: true });
      expect(fetchMedia).toHaveBeenCalledTimes(2);
      fetchMedia.mockRejectedValueOnce(new Error('DEVICE_LINK_TIMEOUT'));
      await renderFileTab(tabId, { active: true, agentRunning: false });
      expect(fetchMedia).toHaveBeenCalledTimes(3);
      // A quiet read that fails in passing leaves the reader the text they have.
      expect(source()).toEqual(['v2', 'more']);

      // A turn ending right after a read is still read: only flicking between tabs is held back.
      await renderFileTab(tabId, { active: true, agentRunning: true });
      await renderFileTab(tabId, { active: true, agentRunning: false });
      expect(fetchMedia).toHaveBeenCalledTimes(4);

      // A device that was out of reach may have changed the file meanwhile: back, it is asked again.
      await renderFileTab(tabId, { active: true, online: false });
      expect(source()).toEqual(['v2', 'more']);
      await renderFileTab(tabId, { active: true, online: true });
      expect(fetchMedia).toHaveBeenCalledTimes(5);

      // With the browser on another tab a turn ending reads nothing until the reader is back.
      const pageVisibility = vi.spyOn(document, 'visibilityState', 'get');
      const showPage = (state: DocumentVisibilityState) =>
        act(async () => {
          pageVisibility.mockReturnValue(state);
          document.dispatchEvent(new Event('visibilitychange'));
        });
      await showPage('hidden');
      await renderFileTab(tabId, { active: true, agentRunning: true });
      await renderFileTab(tabId, { active: true, agentRunning: false });
      expect(fetchMedia).toHaveBeenCalledTimes(5);
      await showPage('visible');
      expect(fetchMedia).toHaveBeenCalledTimes(6);

      // Coming back to the tab in the same moment a turn ends is one reason to read, not two.
      await renderFileTab(tabId, { active: false, agentRunning: true });
      await renderFileTab(tabId, { active: true, agentRunning: false });
      expect(fetchMedia).toHaveBeenCalledTimes(7);

      // The device saying the file is gone is not a passing failure: the old text is not left up
      // as if the file were still there.
      await renderFileTab(tabId, { active: true, agentRunning: true });
      fetchMedia.mockRejectedValueOnce(new Error('[MEDIA_SOURCE_MISSING] Media source is missing on this Host'));
      await renderFileTab(tabId, { active: true, agentRunning: false });
      expect(fetchMedia).toHaveBeenCalledTimes(8);
      expect(source()).toEqual([]);
      expect(container.querySelector('.nara-file-preview-status')?.textContent).toContain("Couldn't open this file");
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads a file once more when the turn ends while it is still being read', async () => {
    let land!: () => void;
    const { fetchMedia } = serveFile('half written\n');
    fetchMedia.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          land = () => resolve({ url: 'blob:demo', mimeType: 'text/plain', size: 13, revoke: () => undefined });
        }),
    );
    await renderFileTab('out/report.md', { active: true, agentRunning: true });
    await renderFileTab('out/report.md', { active: true, agentRunning: false });
    // The read on its way is left to land rather than started over.
    expect(fetchMedia).toHaveBeenCalledTimes(1);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('# Done\n'));
    await act(async () => land());
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMedia).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.nara-file-preview-body h1')?.textContent).toBe('Done');
  });

  it('lets Tab leave a page shown in a tab, and keeps it inside one shown over the conversation', async () => {
    serveFile('<!doctype html><title>t</title><button>inside</button>');
    const after = document.createElement('button');
    document.body.appendChild(after);
    try {
      await renderFileTab('out/demo.html', { active: true });
      await act(async () => {
        await Promise.resolve();
      });
      const iframe = container.querySelector<HTMLIFrameElement>('iframe.nara-file-preview-html')!;
      const token = /var T=&quot;([^&]+)&quot;/.exec(iframe.getAttribute('srcdoc') ?? '')![1]!;
      const tabFromPage = (shiftKey: boolean) =>
        act(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: iframe.contentWindow,
              data: { __naraHtmlPreview: token, key: 'Tab', shiftKey },
            }),
          );
        });
      tabFromPage(false);
      expect(document.activeElement).toBe(after);
      tabFromPage(true);
      expect((document.activeElement as HTMLElement).getAttribute('aria-label')).toBe('Download demo.html');
      // With nothing after the page, Tab still has somewhere to go: round to the first stop.
      after.remove();
      tabFromPage(false);
      expect((document.activeElement as HTMLElement).getAttribute('aria-label')).toBe('View rendered');
    } finally {
      after.remove();
    }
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

  it('does not fetch a format that is never previewed and updates the empty-state download button on error', async () => {
    const fetchMedia = vi.spyOn(api, 'fetchRemoteMedia');
    await openViewer('dist/app.zip');
    expect(container.querySelector('.nara-file-preview-status')?.textContent).toContain('No preview for this file type');
    expect(fetchMedia).not.toHaveBeenCalled();
    // The download above the file is there for a file that cannot be drawn, too.
    const download = container.querySelector<HTMLButtonElement>(
      '.nara-file-preview-actions button[aria-label="Download app.zip"]',
    )!;
    expect(download.disabled).toBe(false);
    fetchMedia.mockRejectedValue(new Error('stop'));
    await act(async () => download.click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(new URL(fetchMedia.mock.calls[0]![1]).searchParams.get('path')).toBe('/Users/alice/demo/dist/app.zip');
    const emptyBtn = container.querySelector<HTMLButtonElement>('.nara-file-preview-status .nara-fp-download-btn')!;
    expect(emptyBtn.title).toBe('Download failed, try again');
    expect(emptyBtn.getAttribute('aria-label')).toBe('Download failed, try again');
    expect(emptyBtn.textContent).toContain('Download failed, try again');
  });

  it('loads .pdf files up to PDF_PREVIEW_MAX_BYTES, promotes sniffed extensionless PDFs, ignores source files with PDF strings, reuses blob on download, and retries failed PDF revalidation on return', async () => {
    vi.useFakeTimers();
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const createdBlobs: Blob[] = [];
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:pdf-dl';
    });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      const sourceWithPdfLiteral = new TextEncoder().encode("const sample = '%PDF-1.4\\n%%EOF';\n");
      serveFile(sourceWithPdfLiteral);
      const sourceResult = await loadFilePreviewContent(
        'dev-mac',
        'xdt-file://open?path=%2FUsers%2Falice%2Fdemo%2Ffixture.ts',
        new AbortController().signal,
      );
      expect(sourceResult.kind).toBe('text');

      const pdfBytes = new TextEncoder().encode('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n');
      const { fetchMedia } = serveFile(pdfBytes);

      const sniffed = await loadFilePreviewContent(
        'dev-mac',
        'xdt-file://open?path=%2FUsers%2Falice%2Fdemo%2Fdownload',
        new AbortController().signal,
      );
      expect(sniffed.kind).toBe('pdf');
      if (sniffed.kind === 'pdf') {
        expect(sniffed.size).toBe(pdfBytes.length);
        expect(sniffed.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      }

      const origSubtle = crypto.subtle;
      Object.defineProperty(crypto, 'subtle', { value: undefined, configurable: true });
      try {
        const bufA = new Uint8Array(12_000);
        bufA.set(new TextEncoder().encode('%PDF-1.4\n'), 0);
        const bufB = bufA.slice();
        bufB[5_003] = 0x42;
        serveFile(bufA);
        const a = await loadFilePreviewContent('dev-mac', 'xdt-file://open?path=%2Fa.pdf', new AbortController().signal, PDF_PREVIEW_MAX_BYTES, { expectPdf: true });
        serveFile(bufB);
        const b = await loadFilePreviewContent('dev-mac', 'xdt-file://open?path=%2Fa.pdf', new AbortController().signal, PDF_PREVIEW_MAX_BYTES, { expectPdf: true });
        expect(a.kind === 'pdf' && b.kind === 'pdf' && a.fingerprint !== b.fingerprint).toBe(true);
      } finally {
        Object.defineProperty(crypto, 'subtle', { value: origSubtle, configurable: true });
      }

      const settledReads: Array<() => void> = [];
      let completedRevokes = 0;
      const served = serveFile(pdfBytes);
      served.revoke.mockImplementation(() => {
        completedRevokes += 1;
        while (settledReads.length > 0) settledReads.shift()!();
      });
      const waitForPdfReadCount = async (expectedRevokes: number) => {
        await act(async () => {
          while (completedRevokes < expectedRevokes) {
            await new Promise<void>((resolve) => {
              settledReads.push(resolve);
            });
          }
          await Promise.resolve();
          await Promise.resolve();
        });
      };
      await renderFileTab('out/report.pdf', { active: true });
      await waitForPdfReadCount(1);
      expect(served.fetchMedia).toHaveBeenCalledTimes(1);
      expect(new URL(served.fetchMedia.mock.calls[0]![1]).searchParams.get('maxBytes')).toBe(String(PDF_PREVIEW_MAX_BYTES));

      await renderFileTab('out/report.pdf', { active: false });
      vi.advanceTimersByTime(5_000);
      await renderFileTab('out/report.pdf', { active: true });
      expect(served.fetchMedia).toHaveBeenCalledTimes(1);

      served.fetchMedia.mockRejectedValueOnce(new Error('DEVICE_LINK_TIMEOUT'));
      await renderFileTab('out/report.pdf', { active: true, agentRunning: true });
      await renderFileTab('out/report.pdf', { active: true, agentRunning: false });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(served.fetchMedia).toHaveBeenCalledTimes(2);

      await renderFileTab('out/report.pdf', { active: false });
      await renderFileTab('out/report.pdf', { active: true });
      expect(served.fetchMedia).toHaveBeenCalledTimes(3);
      await waitForPdfReadCount(2);

      let rejectInFlight!: (err: Error) => void;
      served.fetchMedia.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectInFlight = reject;
          }),
      );
      served.fetchMedia.mockRejectedValueOnce(new Error('DEVICE_LINK_TIMEOUT'));
      await renderFileTab('out/report.pdf', { active: true, agentRunning: true });
      await renderFileTab('out/report.pdf', { active: true, agentRunning: false });
      expect(served.fetchMedia).toHaveBeenCalledTimes(4);
      await renderFileTab('out/report.pdf', { active: true, agentRunning: true });
      await renderFileTab('out/report.pdf', { active: true, agentRunning: false });
      await act(async () => {
        rejectInFlight(new Error('DEVICE_LINK_TIMEOUT'));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(served.fetchMedia).toHaveBeenCalledTimes(5);

      const dlBtn = container.querySelector<HTMLButtonElement>(
        '.nara-file-preview-actions button[aria-label="Download report.pdf"]',
      )!;
      await act(async () => {
        dlBtn.click();
        await Promise.resolve();
      });
      expect(served.fetchMedia).toHaveBeenCalledTimes(5);
      expect(createdBlobs).toHaveLength(1);
      expect(createdBlobs[0]!.size).toBe(pdfBytes.length);
      expect(fetchMedia).toHaveBeenCalled();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      vi.useRealTimers();
    }
  });

  it('opens PDF, 3D model, and text chips from UserMessageAttachments and ToolMediaStrip via preview while keeping binary chips on direct download', async () => {
    const onPreviewFile = vi.fn();
    const fetchMedia = vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('stop'));

    await act(async () => {
      root.render(
        <I18nProvider>
          <div>
            <UserMessageAttachments
              files={[
                { name: 'contract.pdf', path: '/Users/alice/demo/contract.pdf', size: 1200 },
                { name: 'archive.zip', path: '/Users/alice/demo/archive.zip', size: 3400 },
              ]}
              executorId={CTX.executorId}
              executorOnline={true}
              workingDir={CTX.workingDir}
              projectDir={CTX.projectDir}
              sessionId={CTX.sessionId}
              onPreviewImage={() => undefined}
              onPreviewFile={onPreviewFile}
            />
            <ToolMediaStrip
              media={[
                { kind: 'file', url: '/Users/alice/demo/output.pdf', name: 'Quarterly Report' },
                { kind: 'file', url: '/Users/alice/demo/bundle.zip', name: 'bundle.zip' },
                { kind: 'file', url: '/Users/alice/demo/model.glb', name: '3D model' },
                { kind: 'file', url: '/Users/alice/demo/scene.fbx', name: 'Legacy mesh' },
                { kind: 'file', url: '/Users/alice/demo/render.png', name: 'render.png' },
              ]}
              mediaContext={CTX}
              visible={true}
              onPreviewImage={() => undefined}
              onPreviewFile={onPreviewFile}
            />
          </div>
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button.nara-msg-attach-chip'));
    expect(buttons).toHaveLength(7);
    expect(buttons[2]!.textContent).toContain('Quarterly Report');
    act(() => buttons[0]!.click());
    act(() => buttons[2]!.click());
    act(() => buttons[4]!.click());
    expect(onPreviewFile.mock.calls.map(([t]) => [t.fileName, t.kind])).toEqual([
      ['contract.pdf', 'pdf'],
      ['output.pdf', 'pdf'],
      ['model.glb', 'model'],
    ]);
    expect(fetchMedia).not.toHaveBeenCalled();

    await act(async () => buttons[1]!.click());
    await act(async () => buttons[5]!.click());
    await act(async () => buttons[6]!.click());
    expect(fetchMedia).toHaveBeenCalledTimes(3);
    expect(new URL(fetchMedia.mock.calls[0]![1]).searchParams.get('path')).toBe('/Users/alice/demo/archive.zip');
    expect(new URL(fetchMedia.mock.calls[1]![1]).searchParams.get('path')).toBe('/Users/alice/demo/scene.fbx');
    expect(new URL(fetchMedia.mock.calls[2]![1]).searchParams.get('path')).toBe('/Users/alice/demo/render.png');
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

  it('retries incomplete HTML site bundles during silent tab revalidation when HTML is unchanged', async () => {
    vi.useFakeTimers();
    try {
      const startTime = new Date('2026-12-12T10:00:00.000Z').getTime();
      vi.setSystemTime(startTime);

      let html =
        '<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body><h1>Site</h1></body></html>';
      let css = 'body { color: rebeccapurple; }';
      let failCss = true;
      let goneImg = false;

      vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async (_dev, url) => {
        const targetPath = new URL(url).searchParams.get('path') ?? '';
        if (targetPath.endsWith('style.css')) {
          if (failCss) throw new Error('transient fetch error');
          return { url: 'blob:style-css', mimeType: 'text/css', size: css.length, revoke: vi.fn() };
        }
        if (targetPath.endsWith('logo.svg')) {
          if (goneImg) throw new Error('[MEDIA_SOURCE_MISSING] missing');
          return { url: 'blob:logo-svg', mimeType: 'image/svg+xml', size: 42, revoke: vi.fn() };
        }
        return { url: 'blob:index-html', mimeType: 'text/html', size: html.length, revoke: vi.fn() };
      });
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'blob:style-css') return new Response(css);
        if (url === 'blob:logo-svg') {
          return new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
        }
        return new Response(html);
      });

      const target = resolveFilePreviewTarget('site/index.html', CTX)!;
      const tab = fileTabForTarget(target);
      const renderTab = (active: boolean) =>
        act(async () => {
          root.render(
            <I18nProvider>
              <FileTabPreview tab={tab} mediaContext={CTX} active={active} agentRunning={false} />
            </I18nProvider>,
          );
        });

      const decodedCssFromIframe = () => {
        const srcDoc =
          container
            .querySelector<HTMLIFrameElement>('iframe.nara-file-preview-html')
            ?.getAttribute('srcdoc') ?? '';
        const match = /data:text\/css;base64,([A-Za-z0-9+/=]+)/.exec(srcDoc);
        return match ? Buffer.from(match[1]!, 'base64').toString('utf8') : srcDoc;
      };

      await renderTab(true);
      for (let i = 0; i < 8; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(decodedCssFromIframe()).not.toContain('rebeccapurple');

      await renderTab(false);
      failCss = false;
      vi.setSystemTime(startTime + 60_000);
      await renderTab(true);
      for (let i = 0; i < 10; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(decodedCssFromIframe()).toContain('rebeccapurple');

      await renderTab(false);
      css = 'body { color: seagreen; }';
      vi.setSystemTime(startTime + 120_000);
      await renderTab(true);
      for (let i = 0; i < 10; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(decodedCssFromIframe()).toContain('seagreen');

      await renderTab(false);
      failCss = true;
      vi.setSystemTime(startTime + 180_000);
      await renderTab(true);
      for (let i = 0; i < 10; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(decodedCssFromIframe()).toContain('seagreen');

      await renderTab(false);
      failCss = false;
      css = 'body { color: crimson; }';
      vi.setSystemTime(startTime + 181_000);
      await renderTab(true);
      for (let i = 0; i < 10; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(decodedCssFromIframe()).toContain('crimson');

      await renderTab(false);
      html =
        '<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body><img src="./logo.svg"></body></html>';
      css = 'body { color: navy; }';
      vi.setSystemTime(startTime + 240_000);
      await renderTab(true);
      for (let i = 0; i < 10; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      const iframeWithLogo = container.querySelector<HTMLIFrameElement>(
        'iframe.nara-file-preview-html',
      );
      expect(decodedCssFromIframe()).toContain('navy');
      expect(iframeWithLogo?.getAttribute('srcdoc') ?? '').toContain('data:image/svg+xml;base64,');

      await renderTab(false);
      goneImg = true;
      css = 'body { color: darkorange; }';
      vi.setSystemTime(startTime + 300_000);
      await renderTab(true);
      for (let i = 0; i < 10; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      const iframeAfterDelete = container.querySelector<HTMLIFrameElement>(
        'iframe.nara-file-preview-html',
      );
      const afterDeleteDoc = iframeAfterDelete?.getAttribute('srcdoc') ?? '';
      expect(decodedCssFromIframe()).toContain('darkorange');
      expect(decodedCssFromIframe()).not.toContain('navy');
      expect(afterDeleteDoc).not.toContain('data:image/svg+xml;base64,');

      await renderTab(false);
      html = `<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body>${'a'.repeat(8 * 1024 * 1024 + 64)}</body></html>`;
      vi.setSystemTime(startTime + 360_000);
      await renderTab(true);
      for (let i = 0; i < 10; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(container.querySelector('iframe.nara-file-preview-html')).toBeNull();
      expect(container.querySelector('.nara-file-preview-status')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('classifies xlsx, drawio, glb/gltf, and legacy xls files and upgrades persisted tabs', async () => {
    expect(resolveFilePreviewTarget('data/report.xlsx', CTX)?.kind).toBe('xlsx');
    expect(resolveFilePreviewTarget('data/legacy.xls', CTX)?.kind).toBe('binary');
    expect(resolveFilePreviewTarget('diagrams/arch.drawio', CTX)?.kind).toBe('drawio');
    expect(resolveFilePreviewTarget('diagrams/arch.drawio.xml', CTX)?.kind).toBe('drawio');
    expect(resolveFilePreviewTarget('diagrams/arch.dio', CTX)?.kind).toBe('drawio');
    expect(resolveFilePreviewTarget('models/cube.glb', CTX)?.kind).toBe('model');
    expect(resolveFilePreviewTarget('models/scene.gltf', CTX)?.kind).toBe('model');

    const legacyXlsxTab = {
      id: 'file:xlsx',
      kind: 'file' as const,
      title: 'report.xlsx',
      params: { url: 'xdt-file://open?path=%2FUsers%2Falice%2Fdemo%2Freport.xlsx', name: 'report.xlsx', kind: 'binary' },
    };
    expect(resolveFileTabTarget(legacyXlsxTab, CTX)?.kind).toBe('xlsx');

    const legacyGlbTab = {
      id: 'file:glb',
      kind: 'file' as const,
      title: 'cube.glb',
      params: { url: 'xdt-file://open?path=%2FUsers%2Falice%2Fdemo%2Fcube.glb', name: 'cube.glb', kind: 'binary' },
    };
    expect(resolveFileTabTarget(legacyGlbTab, CTX)?.kind).toBe('model');

    const legacyGltfTab = {
      id: 'file:gltf',
      kind: 'file' as const,
      title: 'scene.gltf',
      params: { url: 'xdt-file://open?path=%2FUsers%2Falice%2Fdemo%2Fscene.gltf', name: 'scene.gltf', kind: 'text', line: '42' },
    };
    const upgradedGltf = resolveFileTabTarget(legacyGltfTab, CTX);
    expect(upgradedGltf?.kind).toBe('model');
    expect(upgradedGltf?.line).toBe(42);

    const legacyDrawioTab = {
      id: 'file:drawio',
      kind: 'file' as const,
      title: 'arch.drawio',
      params: { url: 'xdt-file://open?path=%2FUsers%2Falice%2Fdemo%2Farch.drawio', name: 'arch.drawio', kind: 'text' },
    };
    expect(resolveFileTabTarget(legacyDrawioTab, CTX)?.kind).toBe('drawio');

    const raw = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]);
    serveFile(raw);
    const loaded = await loadFilePreviewContent(
      'dev-mac',
      'xdt-file://open?path=%2FUsers%2Falice%2Fdemo%2Freport.xlsx',
      new AbortController().signal,
      20 * 1024 * 1024,
      { expectBytes: true },
    );
    expect(loaded.kind).toBe('bytes');
    if (loaded.kind === 'bytes') {
      expect(Array.from(loaded.bytes)).toEqual(Array.from(raw));
      expect(loaded.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
