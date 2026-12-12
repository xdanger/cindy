// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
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
import type { SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import { api } from './api';
import { FilePreviewModal } from './components/FilePreviewModal';
import { FileTabPreview } from './components/FilePreviewPane';
import { MarkdownProse, type MarkdownMediaContext } from './components/MarkdownProse';
import { desktopMediaUrlTransform, resolveDesktopMediaTarget, splitLocalLineSuffix } from './desktopMedia';
import { SOURCE_CHUNK_LINES } from './fileHighlight';
import {
  fileTabForTarget,
  fileTabLine,
  resolveFileTabTarget,
  resolveLinkedFilePreviewTarget,
  withFileTabLine,
  withRememberedFileLine,
  type FilePreviewTarget,
} from './filePreview';
import { I18nProvider } from './i18n';
import {
  ArchivedThreadLookupContext,
  createSettingsLinkOpener,
  openSettingsOnDevice,
  parseSessionDeepLink,
  resolveSessionDeepLinkDeviceId,
  sessionDeepLinkHref,
} from './messageLinks';
import { formatNaraUrl, parseNaraUrl, routesEqual } from './router';

const CTX = {
  executorId: 'dev-mac',
  executorOnline: true,
  workingDir: '/Users/alice/demo',
  projectDir: '/Users/alice/demo',
  sessionId: 'sess-1',
};

function linkedFile(href: string, fromMarkdown = true) {
  const resolved = resolveDesktopMediaTarget(href, CTX, { kindHint: 'file', fromMarkdown });
  if (resolved.kind !== 'desktop-file') throw new Error(`not a file: ${resolved.kind}`);
  return { path: new URL(resolved.fetchUrl).searchParams.get('path'), name: resolved.fileName, line: resolved.line };
}

describe('a local file link with a position', () => {
  it.each([
    ['src/app.ts:42', 'src/app.ts', 42],
    ['src/app.ts:42:5', 'src/app.ts', 42],
    ['src/app.ts:10-20', 'src/app.ts', 10],
    ['src/app.ts#L117', 'src/app.ts', 117],
    ['src/app.ts#L117-L124', 'src/app.ts', 117],
    ['src/app.ts#L117C3', 'src/app.ts', 117],
    ['/abs/app.ts:42', '/abs/app.ts', 42],
    ['C:\\repo\\app.ts:7', 'C:\\repo\\app.ts', 7],
    ['file:///abs/app.ts:42', 'file:///abs/app.ts', 42],
    ['src/app.ts:42?raw=1', 'src/app.ts?raw=1', 42],
  ])('splits %s into the file and its line', (raw, href, line) => {
    expect(splitLocalLineSuffix(raw)).toEqual({ href, line });
  });

  it.each([
    'src/app.ts',
    'src/app.ts:20-10',
    'src/app.ts#L20-L10',
    'src/app.ts:0',
    'C:\\repo\\app.ts',
    'https://example.com/a.ts:42',
    ':42',
    'notes.md?at=12:30',
  ])('leaves %s as written', (raw) => {
    expect(splitLocalLineSuffix(raw)).toEqual({ href: raw });
  });

  it.each([
    ['/abs/app.ts:42', '/abs/app.ts', 42],
    ['src/app.ts:42:5', '/Users/alice/demo/src/app.ts', 42],
    ['app.ts#L117-L124', '/Users/alice/demo/app.ts', 117],
    ['file:///abs/app.ts:9', '/abs/app.ts', 9],
    ['file:///abs/app.ts#L9', '/abs/app.ts', 9],
    ['docs/a%20b.md:3', '/Users/alice/demo/docs/a b.md', 3],
    ['README.md:17', '/Users/alice/demo/README.md', 17],
    ['app.ts:10-20', '/Users/alice/demo/app.ts', 10],
    ['app.ts:42?raw=1', '/Users/alice/demo/app.ts', 42],
  ])('resolves the Markdown link %s to the file at its line', (href, path, line) => {
    expect(linkedFile(href)).toEqual({ path, name: path.split('/').pop(), line });
  });

  it.each(['javascript:42', 'mailto:a@b.c', 'app.ts:x'])('still refuses the link %s', (href) => {
    expect(resolveDesktopMediaTarget(href, CTX, { kindHint: 'file', fromMarkdown: true }).kind).not.toBe('desktop-file');
  });

  it('reads a raw attachment path literally', () => {
    expect(linkedFile('/abs/report:42', false)).toEqual({ path: '/abs/report:42', name: 'report:42', line: undefined });
  });

  it('carries the line into the viewer and its tab without making the file a different tab', () => {
    const resolved = resolveDesktopMediaTarget('src/app.ts:42', CTX, { kindHint: 'file', fromMarkdown: true });
    if (resolved.kind !== 'desktop-file') throw new Error('not a file');
    const target = resolveLinkedFilePreviewTarget(resolved, CTX)!;
    expect(target.line).toBe(42);
    const tab = fileTabForTarget(target);
    expect(tab.id).toBe(fileTabForTarget({ ...target, line: undefined }).id);
    expect(fileTabLine(tab)).toBe(42);
    expect(resolveFileTabTarget(tab, CTX)?.line).toBe(42);
    expect(fileTabLine(withFileTabLine(tab, 7))).toBe(7);
    expect(fileTabLine(withFileTabLine(tab, undefined))).toBeUndefined();
    expect(resolveFileTabTarget({ ...tab, params: { ...tab.params, line: 'x' } }, CTX)?.line).toBeUndefined();
  });

  it('keeps the line of a file tab in the page URL', () => {
    const route = parseNaraUrl('/threads/dev-mac/sess-1', '?tab=file:abc&line=42');
    expect(route).toMatchObject({ kind: 'threads', tabId: 'file:abc', line: 42 });
    expect(formatNaraUrl(route)).toBe('/threads/dev-mac/sess-1?tab=file%3Aabc&line=42');
    expect(parseNaraUrl('/buddies/cindy/threads/dev-mac/sess-1', '?tab=file:abc&line=3')).toMatchObject({ line: 3 });
    expect(parseNaraUrl('/threads/dev-mac/sess-1', '?tab=terminal&line=42')).not.toHaveProperty('line');
    expect(parseNaraUrl('/threads/dev-mac/sess-1', '?tab=file:abc&line=0')).not.toHaveProperty('line');
    expect(routesEqual(route, { ...route, line: 43 })).toBe(false);
  });

  it('puts the line a file tab holds back into a route that names the tab without one', () => {
    const tab = withFileTabLine({ id: 'file:abc', kind: 'file', params: { url: 'x', name: 'a.ts', kind: 'text' } }, 9);
    const tabs = { 'dev-mac::sess-1': { tabs: [tab], activeTabId: 'file:abc', updatedAt: 1 } };
    const route = { kind: 'threads', statusMode: 'active', threadId: 'dev-mac::sess-1', tabId: 'file:abc' } as const;
    expect(withRememberedFileLine(route, tabs)).toEqual({ ...route, line: 9 });
    expect(withRememberedFileLine({ ...route, line: 3 }, tabs)).toEqual({ ...route, line: 3 });
    expect(withRememberedFileLine({ ...route, tabId: 'terminal' }, tabs)).toEqual({ ...route, tabId: 'terminal' });
    expect(withRememberedFileLine({ kind: 'usage' }, tabs)).toEqual({ kind: 'usage' });
  });
});

describe('task links', () => {
  it('reads every deep-link scheme and its optional device and message', () => {
    expect(parseSessionDeepLink('cindy://session/s%201?device=mac&message=m1')).toEqual({
      sessionId: 's 1',
      deviceId: 'mac',
      messageClientId: 'm1',
    });
    expect(parseSessionDeepLink('xdt-maker://session/s1')).toEqual({ sessionId: 's1', deviceId: null, messageClientId: null });
    expect(parseSessionDeepLink('cindy://settings-link/general?device=mac')).toBeNull();
    expect(parseSessionDeepLink('cindy://session/')).toBeNull();
  });

  it('opens the thread on the named device, or on the device the reply came from', () => {
    const none = () => false;
    expect(sessionDeepLinkHref(parseSessionDeepLink('cindy://session/s1?device=pc&message=m%201')!, 'mac', none, '')).toBe(
      '/threads/pc/s1#msg=m%201',
    );
    expect(sessionDeepLinkHref(parseSessionDeepLink('cindy://session/s1')!, 'mac', none, '?demo=1')).toBe(
      '/threads/mac/s1?demo=1',
    );
    const archived = (id: string) => id === 'mac::s1';
    expect(sessionDeepLinkHref(parseSessionDeepLink('cindy://session/s1?message=m1')!, 'mac', archived, '')).toBe(
      '/threads/mac/s1?archived=1#msg=m1',
    );
    const offlineBuddy = {
      id: 'old-mac::tap',
      botId: 'tap',
      executorId: 'old-mac',
      executorName: 'Old Mac',
      executorOnline: false,
      name: 'Tap',
      description: null,
      avatar: null,
      avatarColor: null,
      status: 'active',
      canonicalSessionId: 'sess-shared',
      canonicalThreadId: 'old-mac::sess-shared',
      sessionIds: ['sess-shared'],
      lastActivityAt: 100,
      running: false,
      needsYou: false,
    };
    const onlineBuddy = {
      ...offlineBuddy,
      id: 'new-mini::tap',
      executorId: 'new-mini',
      executorName: 'New Mini',
      executorOnline: true,
      canonicalThreadId: 'new-mini::sess-shared',
      lastActivityAt: 200,
    };
    expect(
      sessionDeepLinkHref(parseSessionDeepLink('cindy://session/sess-shared?device=old-mac')!, 'old-mac', none, '', [
        offlineBuddy,
        onlineBuddy,
      ]),
    ).toBe('/threads/new-mini/sess-shared');
    expect(
      sessionDeepLinkHref(parseSessionDeepLink('cindy://session/sess-shared?device=old-mac')!, 'old-mac', none, '', [
        { ...onlineBuddy, migratedMemberKeys: [{ executorId: 'old-mac', botId: 'tap' }] },
      ]),
    ).toBe('/threads/new-mini/sess-shared');
    expect(
      sessionDeepLinkHref(parseSessionDeepLink('cindy://session/sess-shared?device=other-host')!, 'old-mac', none, '', [
        onlineBuddy,
      ]),
    ).toBe('/threads/other-host/sess-shared');
    expect(
      sessionDeepLinkHref(parseSessionDeepLink('cindy://session/sess-shared?device=old-mac')!, 'old-mac', none, '', [
        { ...offlineBuddy, id: 'old-mac::different-bot', botId: 'different-bot' },
        onlineBuddy,
      ]),
    ).toBe('/threads/old-mac/sess-shared');
    expect(
      sessionDeepLinkHref(parseSessionDeepLink('cindy://session/sess-child?device=old-mac')!, 'old-mac', none, '', [
        offlineBuddy,
        onlineBuddy,
      ]),
    ).toBe('/threads/old-mac/sess-child');
    const fresherOffline = { ...onlineBuddy, executorOnline: false, lastActivityAt: 300 };
    expect(
      sessionDeepLinkHref(parseSessionDeepLink('cindy://session/sess-shared')!, 'old-mac', none, '', [
        offlineBuddy,
        fresherOffline,
      ]),
    ).toBe('/threads/new-mini/sess-shared');
    expect(
      sessionDeepLinkHref(parseSessionDeepLink('cindy://session/sess-shared?device=old-mac')!, 'old-mac', none, '', [
        offlineBuddy,
        fresherOffline,
      ]),
    ).toBe('/threads/old-mac/sess-shared');
  });

  it('rejects reserved local device and bare scoped-peer fallback while preserving explicit shared-task peer links', () => {
    const none = () => false;
    const hostPeer = sharedTaskHostPeer('st-1', 'macbook');
    const matchingBuddy = {
      id: 'studio::tap',
      botId: 'tap',
      executorId: 'studio',
      executorName: 'Studio',
      executorOnline: true,
      name: 'Tap',
      description: null,
      avatar: null,
      avatarColor: null,
      status: 'active',
      canonicalSessionId: 'sess-shared',
      canonicalThreadId: 'studio::sess-shared',
      sessionIds: ['sess-shared'],
      lastActivityAt: 200,
      running: false,
      needsYou: false,
    };

    expect(
      resolveSessionDeepLinkDeviceId(
        { sessionId: 'sess-shared', deviceId: 'local' },
        'macbook',
        [matchingBuddy],
      ),
    ).toBeNull();
    expect(
      sessionDeepLinkHref(
        parseSessionDeepLink('cindy://session/sess-shared?device=local')!,
        'macbook',
        none,
        '',
        [matchingBuddy],
      ),
    ).toBeNull();
    expect(
      resolveSessionDeepLinkDeviceId(
        { sessionId: 'sess-shared', deviceId: null },
        hostPeer,
        [matchingBuddy],
      ),
    ).toBeNull();
    expect(
      sessionDeepLinkHref(
        parseSessionDeepLink('cindy://session/sess-shared')!,
        hostPeer,
        none,
        '',
        [matchingBuddy],
      ),
    ).toBeNull();
    expect(
      resolveSessionDeepLinkDeviceId(
        { sessionId: 'sess-shared', deviceId: 'studio' },
        hostPeer,
        [matchingBuddy],
      ),
    ).toBe('studio');
    expect(
      resolveSessionDeepLinkDeviceId(
        { sessionId: 'sess-shared', deviceId: hostPeer },
        'macbook',
        [matchingBuddy],
      ),
    ).toBe(hostPeer);
    expect(
      sessionDeepLinkHref(
        { sessionId: 'sess-shared', deviceId: hostPeer, messageClientId: null },
        'macbook',
        none,
        '',
        [matchingBuddy],
      ),
    ).toBe(`/threads/${encodeURIComponent(hostPeer)}/sess-shared`);
  });

  it('keeps task and settings links through the Markdown URL filter and drops other app links', () => {
    expect(desktopMediaUrlTransform('cindy://session/s1', 'href', {} as never)).toBe('cindy://session/s1');
    expect(desktopMediaUrlTransform('cindy://settings-link/general?device=mac', 'href', {} as never)).toBe(
      'cindy://settings-link/general?device=mac',
    );
    expect(desktopMediaUrlTransform('cindy://whatever', 'href', {} as never)).toBe('');
  });
});

describe('settings links', () => {
  const target: SettingsNavigationTarget = { tab: 'providers', deviceId: 'mac' };
  const thread = { id: 'mac::s1', executorId: 'mac', executorOnline: true };

  it('asks the device, and shows its screen only when that device runs this thread', async () => {
    const navigate = vi.fn(async (t: SettingsNavigationTarget) => ({ ok: true, deviceId: t.deviceId }));
    expect(await openSettingsOnDevice(target, thread, navigate)).toBe('show-desktop');
    expect(navigate).toHaveBeenCalledWith(target);
    expect(await openSettingsOnDevice({ ...target, deviceId: 'pc' }, thread, navigate)).toBe('opened');
  });

  it('gives up without asking a device that is offline', async () => {
    const navigate = vi.fn();
    expect(await openSettingsOnDevice(target, { ...thread, executorOnline: false }, navigate)).toBe('unavailable');
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([
    ['refuses', () => Promise.reject(new Error('[IPC_ERROR] CHANNEL_NOT_ALLOWED'))],
    ['answers for another device', () => Promise.resolve({ ok: true, deviceId: 'pc' })],
    ['answers without confirming', () => Promise.resolve(undefined)],
  ])('reports a device that %s as unavailable', async (_name, navigate) => {
    expect(await openSettingsOnDevice(target, thread, navigate)).toBe('unavailable');
  });

  function opener(overrides: Partial<Parameters<typeof createSettingsLinkOpener>[0]> = {}) {
    const state = { thread, tab: 'chat', mounted: true, inFront: true };
    const showRemoteDesktop = vi.fn(() => true);
    const notify = vi.fn();
    const pending: ((value: unknown) => void)[] = [];
    const open = createSettingsLinkOpener({
      mounted: () => state.mounted,
      inFront: () => state.inFront,
      thread: () => state.thread,
      activeTabId: () => state.tab,
      navigate: () => new Promise((resolve) => pending.push(resolve)),
      showRemoteDesktop,
      notify,
      ...overrides,
    });
    const answer = async (index: number, deviceId = 'mac') => {
      pending[index]!({ ok: true, deviceId });
      await Promise.resolve();
      await Promise.resolve();
    };
    return { state, open, answer, showRemoteDesktop, notify };
  }

  it('shows the remote screen once the device confirms', async () => {
    const { open, answer, showRemoteDesktop, notify } = opener();
    const done = open(target);
    await answer(0);
    await done;
    expect(showRemoteDesktop).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it('drops an answer superseded by a later click', async () => {
    const { open, answer, showRemoteDesktop, notify } = opener();
    const first = open(target);
    const second = open({ ...target, tab: 'general' });
    await answer(0);
    await first;
    expect(showRemoteDesktop).not.toHaveBeenCalled();
    await answer(1);
    await second;
    expect(showRemoteDesktop).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it('drops an answer that lands after the user moved to another thread', async () => {
    const { state, open, answer, showRemoteDesktop, notify } = opener();
    const done = open(target);
    state.thread = { ...thread, id: 'mac::s2' };
    await answer(0);
    await done;
    expect(showRemoteDesktop).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('drops an answer that lands after the conversation was closed', async () => {
    const { state, open, answer, showRemoteDesktop, notify } = opener();
    const done = open(target);
    state.mounted = false;
    await answer(0);
    await done;
    expect(showRemoteDesktop).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('does not pull the user out of a pane opened over the conversation meanwhile', async () => {
    const { state, open, answer, showRemoteDesktop, notify } = opener();
    const done = open(target);
    state.inFront = false;
    await answer(0);
    await done;
    expect(showRemoteDesktop).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('opened');
  });

  it('does not take over a tab the user opened meanwhile, and says where settings opened', async () => {
    const { state, open, answer, showRemoteDesktop, notify } = opener();
    const done = open(target);
    state.tab = 'file:abc';
    await answer(0);
    await done;
    expect(showRemoteDesktop).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('opened');
  });

  it('says where settings opened when the thread has no tabs', async () => {
    const { open, answer, notify } = opener({ showRemoteDesktop: () => false });
    const done = open(target);
    await answer(0);
    await done;
    expect(notify).toHaveBeenCalledWith('opened');
  });

  it('reports a device that went offline and asks again once it is back', async () => {
    const { state, open, answer, showRemoteDesktop, notify } = opener();
    state.thread = { ...thread, executorOnline: false };
    await open(target);
    expect(notify).toHaveBeenCalledWith('unavailable');
    state.thread = thread;
    const done = open(target);
    await answer(0);
    await done;
    expect(showRemoteDesktop).toHaveBeenCalledTimes(1);
  });
});

describe('links in a reply', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  function render(text: string, extra: Partial<MarkdownMediaContext> = {}) {
    act(() =>
      root.render(
        <I18nProvider>
          <MarkdownProse text={text} mediaContext={{ ...CTX, ...extra }} />
        </I18nProvider>,
      ),
    );
  }

  it('opens a file link at its line', () => {
    const onPreviewFile = vi.fn();
    render('[app.ts:42](/Users/alice/demo/src/app.ts:42), [README.md:7](README.md:7), [raw](a.ts:3?raw=1)', {
      onPreviewFile,
    });
    const links = container.querySelectorAll<HTMLButtonElement>('.nara-md-file-link');
    links.forEach((link) => act(() => link.click()));
    expect(onPreviewFile.mock.calls.map(([t]) => [t.fileName, t.line])).toEqual([
      ['app.ts', 42],
      ['README.md', 7],
      ['a.ts', 3],
    ]);
  });

  it('turns a task link into a link to that thread and message', () => {
    render('[Unity](cindy://session/s1?device=pc&message=m1) and [here](xdt-maker://session/s2)');
    const hrefs = Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['/threads/pc/s1#msg=m1', '/threads/dev-mac/s2']);
    expect(container.querySelector('a')?.getAttribute('target')).toBeNull();
  });

  it('links a task URL written out in the text, but not in code or inside another link', () => {
    render(
      'See cindy://session/s1?device=pc&message=m1. Also `cindy://session/s2` and [x](https://e.com/cindy://session/s3)，再看 cindy://session/s4。Open “cindy://session/s5”—now, cindy://session/task.v2?message=m6. cindy://session/s7/?device=pc cindy://session/s8?message=m!1&device=pc!',
    );
    const links = Array.from(container.querySelectorAll('a')).map((a) => [a.textContent, a.getAttribute('href')]);
    expect(links).toEqual([
      ['s1', '/threads/pc/s1#msg=m1'],
      ['x', 'https://e.com/cindy://session/s3'],
      ['s4', '/threads/dev-mac/s4'],
      ['s5', '/threads/dev-mac/s5'],
      ['task.v2', '/threads/dev-mac/task.v2#msg=m6'],
      ['s7', '/threads/pc/s7'],
      ['s8', '/threads/pc/s8#msg=m!1'],
    ]);
    expect(container.querySelector('code')?.textContent).toBe('cindy://session/s2');
    expect(container.textContent).toContain('s1. Also');
  });

  it('points a task link at the archive when that task is archived', () => {
    act(() =>
      root.render(
        <ArchivedThreadLookupContext.Provider value={(id) => id === 'pc::s1'}>
          <I18nProvider>
            <MarkdownProse text="[a](cindy://session/s1?device=pc) [b](cindy://session/s2?device=pc)" mediaContext={CTX} />
          </I18nProvider>
        </ArchivedThreadLookupContext.Provider>,
      ),
    );
    expect(Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual([
      '/threads/pc/s1?archived=1',
      '/threads/pc/s2',
    ]);
  });

  it('opens settings from a settings link and breathes while the device answers', async () => {
    let finish!: () => void;
    const onOpenSettingsLink = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    render('[Open settings](cindy://settings-link/providers?device=mac&section=a.b)', { onOpenSettingsLink });
    const button = container.querySelector<HTMLButtonElement>('button.nara-md-file-link')!;
    expect(button.textContent).toBe('Open settings');
    act(() => button.click());
    act(() => button.click());
    expect(onOpenSettingsLink).toHaveBeenCalledTimes(1);
    expect(onOpenSettingsLink).toHaveBeenCalledWith({ tab: 'providers', deviceId: 'mac', section: 'a.b' });
    expect(button.classList.contains('is-pending')).toBe(true);
    await act(async () => finish());
    expect(button.classList.contains('is-pending')).toBe(false);
  });

  it('keeps a settings link as its text where it cannot be opened', () => {
    render('[Open settings](cindy://settings-link/providers?device=mac)');
    expect(container.querySelector('a, button')).toBeNull();
    expect(container.textContent).toBe('Open settings');
  });
});

describe('a file opened at a line', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function serveFile(text: string) {
    vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({ url: 'blob:demo', mimeType: 'text/plain', size: text.length });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(text));
  }

  function linkTarget(href: string): FilePreviewTarget {
    const resolved = resolveDesktopMediaTarget(href, CTX, { kindHint: 'file', fromMarkdown: true });
    if (resolved.kind !== 'desktop-file') throw new Error('not a file');
    return resolveLinkedFilePreviewTarget(resolved, CTX)!;
  }

  async function show(node: ReactNode) {
    await act(async () => root.render(<I18nProvider>{node}</I18nProvider>));
    await act(async () => {
      await Promise.resolve();
    });
  }

  const layout = { rowTop: 0 };
  function placeRowsAt(rowTop: number) {
    layout.rowTop = rowTop;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroller = this.closest<HTMLElement>('.nara-file-preview-body');
      const top = this.classList.contains('is-target') ? layout.rowTop - (scroller?.scrollTop ?? 0) : 0;
      return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) };
    });
  }

  it('shows the source of a document scrolled to that line and marks it', async () => {
    serveFile('# Notes\n\nfirst\nsecond\nthird\n');
    placeRowsAt(400);
    await show(<FilePreviewModal target={linkTarget('docs/notes.md:4')} mediaContext={CTX} onClose={() => undefined} />);
    expect(container.querySelector('.nara-file-preview-body h1')).toBeNull();
    expect(container.querySelector('.nara-src-line.is-target')?.textContent).toBe('second');
    expect(container.querySelector<HTMLElement>('.nara-file-preview-body')!.scrollTop).toBe(400);
  });

  it('moves to a new line asked of the same tab, and leaves a line past the end alone', async () => {
    serveFile(Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n'));
    placeRowsAt(120);
    const tab = fileTabForTarget(linkTarget('src/app.ts:3'), 1);
    const showTab = (next: typeof tab, active = true) =>
      show(<FileTabPreview tab={next} mediaContext={CTX} active={active} agentRunning={false} />);
    await showTab(tab);
    const body = () => container.querySelector<HTMLElement>('.nara-file-preview-body')!;
    expect(container.querySelector('.nara-src-line.is-target')?.textContent).toBe('line 3');

    body().scrollTop = 0;
    await showTab(withFileTabLine(tab, 30), false);
    expect(body().scrollTop).toBe(0);
    await showTab(withFileTabLine(tab, 30));
    expect(container.querySelector('.nara-src-line.is-target')?.textContent).toBe('line 30');
    expect(body().scrollTop).toBe(120);

    body().scrollTop = 0;
    await showTab(withFileTabLine(tab, 30));
    expect(body().scrollTop).toBe(0);
    await showTab(withFileTabLine({ ...tab, params: { ...tab.params, opened: '2' } }, 30));
    expect(body().scrollTop).toBe(120);

    await showTab(withFileTabLine(tab, 99));
    expect(container.querySelector('.nara-src-line.is-target')).toBeNull();
    await showTab(withFileTabLine(tab, undefined));
    expect(container.querySelector('.nara-src-line.is-target')).toBeNull();
  });

  it('goes back to the rendered document once the line is gone, and lets the reader leave source meanwhile', async () => {
    serveFile('# Notes\n\nfirst\nsecond\n');
    placeRowsAt(0);
    const tab = fileTabForTarget(linkTarget('docs/notes.md:3'), 1);
    const showTab = (next: typeof tab) =>
      show(<FileTabPreview tab={next} mediaContext={CTX} active agentRunning={false} />);
    await showTab(tab);
    expect(container.querySelector('.nara-file-preview-body h1')).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="View rendered"]')!.click());
    expect(container.querySelector('.nara-file-preview-body h1')?.textContent).toBe('Notes');
    await showTab({ ...tab, params: { ...tab.params, opened: '2' } });
    expect(container.querySelector('.nara-src-line.is-target')?.textContent).toBe('first');
    await showTab(withFileTabLine(tab, undefined));
    expect(container.querySelector('.nara-file-preview-body h1')?.textContent).toBe('Notes');
  });

  it('waits for a fresh read before giving up on a line the shown text does not reach yet', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const fetchMedia = vi
        .spyOn(api, 'fetchRemoteMedia')
        .mockResolvedValue({ url: 'blob:demo', mimeType: 'text/plain', size: 1 });
      let text = 'one\ntwo\n';
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(text));
      placeRowsAt(300);
      const tab = fileTabForTarget(linkTarget('src/app.ts:1'), 1);
      const showTab = (next: typeof tab, active: boolean) =>
        show(<FileTabPreview tab={next} mediaContext={CTX} active={active} agentRunning={false} />);
      await showTab(tab, true);
      await showTab(tab, false);
      text = 'one\ntwo\nthree\n';
      vi.setSystemTime(Date.now() + 60_000);
      const body = () => container.querySelector<HTMLElement>('.nara-file-preview-body')!;
      layout.rowTop = 500;
      await showTab(withFileTabLine({ ...tab, params: { ...tab.params, opened: '2' } }, 3), true);
      await act(async () => {
        await Promise.resolve();
      });
      expect(fetchMedia).toHaveBeenCalledTimes(2);
      expect(container.querySelector('.nara-src-line.is-target')?.textContent).toBe('three');
      expect(body().scrollTop).toBe(500);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not run a page too long to show as source when a link asks for one of its lines', async () => {
    serveFile(`<p>${'x'.repeat(400_001)}</p>`);
    await show(<FilePreviewModal target={linkTarget('out/report.html#L1')} mediaContext={CTX} onClose={() => undefined} />);
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('.nara-fp-empty-reason')?.textContent).toBe('Too large to preview');
  });

  it('drops a line past the end once the shown text is current, so a later change does not move the reader', async () => {
    let text = 'one\ntwo\n';
    vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({ url: 'blob:demo', mimeType: 'text/plain', size: 1 });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(text));
    placeRowsAt(700);
    const tab = fileTabForTarget(linkTarget('src/app.ts'), 1);
    const showTab = (next: typeof tab, agentRunning: boolean) =>
      show(<FileTabPreview tab={next} mediaContext={CTX} active agentRunning={agentRunning} />);
    await showTab(tab, true);
    const far = withFileTabLine({ ...tab, params: { ...tab.params, opened: '2' } }, 3);
    await showTab(far, true);
    const body = container.querySelector<HTMLElement>('.nara-file-preview-body')!;
    expect(body.scrollTop).toBe(0);
    text = 'one\ntwo\nthree\n';
    await showTab(far, false);
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector('.nara-src-line.is-target')?.textContent).toBe('three');
    expect(body.scrollTop).toBe(0);
  });

  it('puts the line back in view when a refresh moves it, unless the reader has scrolled', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let text = 'a\nb\nc\n';
      vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({ url: 'blob:demo', mimeType: 'text/plain', size: 1 });
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(text));
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const scroller = this.closest<HTMLElement>('.nara-file-preview-body');
        const rowTop = container.textContent?.includes('longer') ? 650 : 500;
        const top = this.classList.contains('is-target') ? rowTop - (scroller?.scrollTop ?? 0) : 0;
        return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) };
      });
      const tab = fileTabForTarget(linkTarget('src/app.ts'), 1);
      const showTab = (next: typeof tab, active: boolean) =>
        show(<FileTabPreview tab={next} mediaContext={CTX} active={active} agentRunning={false} />);
      await showTab(tab, true);
      await showTab(tab, false);
      text = 'a longer first line\nb\nc\n';
      vi.setSystemTime(Date.now() + 60_000);
      await showTab(withFileTabLine({ ...tab, params: { ...tab.params, opened: '2' } }, 3), true);
      await act(async () => {
        await Promise.resolve();
      });
      const body = container.querySelector<HTMLElement>('.nara-file-preview-body')!;
      expect(body.scrollTop).toBe(650);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a line asked of a hidden tab until the tab is shown and read again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let text = 'one\n';
      vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({ url: 'blob:demo', mimeType: 'text/plain', size: 1 });
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(text));
      placeRowsAt(400);
      const tab = fileTabForTarget(linkTarget('src/app.ts'), 1);
      const showTab = (next: typeof tab, active: boolean) =>
        show(<FileTabPreview tab={next} mediaContext={CTX} active={active} agentRunning={false} />);
      await showTab(tab, true);
      const later = withFileTabLine({ ...tab, params: { ...tab.params, opened: '2' } }, 2);
      await showTab(later, false);
      text = 'one\ntwo\n';
      vi.setSystemTime(Date.now() + 60_000);
      await showTab(later, true);
      await act(async () => {
        await Promise.resolve();
      });
      expect(container.querySelector('.nara-src-line.is-target')?.textContent).toBe('two');
      expect(container.querySelector<HTMLElement>('.nara-file-preview-body')!.scrollTop).toBe(400);
    } finally {
      vi.useRealTimers();
    }
  });

  it('draws the far part of a very long file that holds the line', async () => {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    serveFile(Array.from({ length: 10_200 }, (_, index) => `line ${index + 1}`).join('\n'));
    await show(
      <FilePreviewModal target={linkTarget('logs/relay.log#L6005')} mediaContext={CTX} onClose={() => undefined} />,
    );
    expect(container.querySelectorAll('.nara-src-line')).toHaveLength(SOURCE_CHUNK_LINES * 2);
    expect(container.querySelector('.nara-src-line.is-target')?.textContent).toBe('line 6005');
  });
});
