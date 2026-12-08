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

import { api } from '../api';
import { I18nProvider } from '../i18n';
import { DEFAULT_THREAD_FILTERS } from '../threadFilters';
import type { UnifiedThread } from '../types';
import { ThreadSidebar } from './ThreadSidebar';

function makeThread(overrides: Partial<UnifiedThread> & { id: string }): UnifiedThread {
  return {
    sessionId: overrides.id,
    executorId: 'mac-1',
    executorName: 'siena',
    executorOnline: true,
    title: overrides.id,
    preview: null,
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'codex',
    model: 'gpt-5',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

describe('ThreadSidebar project groups', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function render(props: Partial<Parameters<typeof ThreadSidebar>[0]> & { threads: UnifiedThread[] }) {
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadSidebar
            selectedThreadId={null}
            statusMode="active"
            filter="all"
            filters={{ ...DEFAULT_THREAD_FILTERS, groupByProject: true }}
            searchOpen={false}
            searchQuery=""
            initialLoading={false}
            canCreateThread={true}
            hasMoreOlder={false}
            shortcuts={{ toggleSidebar: '⌘B', searchThreads: '⌘⇧K', newThread: '⌘⇧O' }}
            onToggleSidebar={() => undefined}
            onToggleSearch={() => undefined}
            onCloseSearch={() => undefined}
            onSearchChange={() => undefined}
            onFilterChange={() => undefined}
            onFiltersChange={() => undefined}
            onStatusModeChange={() => undefined}
            onShowOlder={() => undefined}
            onNewThread={() => undefined}
            onSelectThread={() => undefined}
            {...props}
          />
        </I18nProvider>,
      );
    });
  }

  function header(label: string): HTMLElement {
    const found = [...container.querySelectorAll<HTMLElement>('.nara-group-title-wrap')].find(
      (el) => el.querySelector('.nara-group-label')?.textContent === label,
    );
    if (!found) throw new Error(`no group ${label}`);
    return found;
  }

  it('shows the project icon of the latest thread that has one, and the folder otherwise', () => {
    render({
      threads: [
        makeThread({ id: 'a-new', updatedAt: 9_000 }),
        makeThread({ id: 'a-old', updatedAt: 8_000, projectIcon: '🐎' }),
        makeThread({ id: 'b', projectName: 'docs', projectDir: '/work/docs', updatedAt: 7_000 }),
      ],
    });
    const cindy = header('cindy');
    expect(cindy.querySelector('.nara-project-icon.is-emoji')?.textContent).toBe('🐎');
    expect(cindy.querySelector('.nara-group-folder-icon')).toBeNull();
    const docs = header('docs');
    expect(docs.querySelector('.nara-project-icon')).toBeNull();
    expect(docs.querySelector('.nara-group-folder-icon')).not.toBeNull();
  });

  it('keeps the glyph of an icon in a color Nara does not tint', () => {
    render({ threads: [makeThread({ id: 'a', projectIcon: 'symbol:Sparkles:gradient-ocean' })] });
    const icon = header('cindy').querySelector('.nara-project-icon');
    expect(icon?.classList.contains('is-symbol')).toBe(true);
    expect(icon?.getAttribute('data-color')).toBe('default');
  });

  it('does not read an uploaded image for an SSH project by its local path', () => {
    render({
      threads: [
        makeThread({ id: 'a', remoteHostId: 'ssh-box', projectIcon: 'cindy-media://icon.png' }),
      ],
    });
    expect(header('cindy').querySelector('.nara-project-icon')).toBeNull();
    expect(header('cindy').querySelector('.nara-group-folder-icon')).not.toBeNull();
  });

  it('waits for an offline device before reading its uploaded image', async () => {
    const read = vi.spyOn(api, 'getRunnerProjectIconImage').mockResolvedValue('data:image/png;base64,AAAA');
    const thread = makeThread({ id: 'a', executorOnline: false, projectIcon: 'cindy-media://icon.png' });
    render({ threads: [thread] });
    expect(header('cindy').querySelector('.nara-project-icon')).toBeNull();
    expect(read).not.toHaveBeenCalled();
    render({ threads: [{ ...thread, executorOnline: true }] });
    await act(async () => {
      await Promise.resolve();
    });
    expect(read).toHaveBeenCalledWith('mac-1', '/work/cindy');
    expect(header('cindy').querySelector('.nara-project-icon img')?.getAttribute('src')).toBe(
      'data:image/png;base64,AAAA',
    );
    read.mockRestore();
  });

  it('widens lettered icons with two characters instead of clipping them', () => {
    render({
      threads: [
        makeThread({ id: 'a', projectName: 'a', projectDir: '/w/a', projectIcon: 'text:A:teal', updatedAt: 9_000 }),
        makeThread({ id: 'b', projectName: 'b', projectDir: '/w/b', projectIcon: 'text:WW:teal', updatedAt: 8_000 }),
        makeThread({ id: 'c', projectName: 'c', projectDir: '/w/c', projectIcon: 'text:项目:teal', updatedAt: 7_000 }),
      ],
    });
    const style = (label: string) => header(label).querySelector<HTMLElement>('.nara-project-icon')!.style;
    expect([style('a').fontSize, style('b').fontSize, style('c').fontSize]).toEqual(['9px', '8px', '8px']);
    expect(style('a').width).toBe('14px');
    expect([style('b').width, style('c').width]).toEqual(['auto', 'auto']);
    expect(style('c').minWidth).toBe('14px');
  });
});
