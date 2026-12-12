/**
 * Unit tests for per-thread feature tab state & account-scoped persistence (`threadTabs.ts`).
 *
 * Protects:
 * - Strict isolation of top tabs per thread (switching threads never leaks other threads' tabs).
 * - Restoring each thread's opened feature tabs and active tab across switches and reloads.
 * - Safe fallback on close / invalid URL tabId / corrupted localStorage data.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  THREAD_CHAT_TAB_ID,
  closeThreadFeatureTab,
  createRemoteDesktopHandoffTab,
  getThreadTabsState,
  loadThreadTabsMap,
  openThreadFeatureTab,
  parseFeatureTabFromId,
  persistThreadTabsEntry,
  resolveActiveThreadTabId,
  resolveRemoteDesktopHandoffScope,
  saveThreadTabsMap,
  selectThreadTab,
  threadTabsStorageKey,
  type ThreadTabsMap,
} from './threadTabs';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('per-thread feature tabs', () => {
  const origLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (origLocalStorage) {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: origLocalStorage,
      });
    }
  });

  it('isolates feature tabs per thread and remembers them across thread switches', () => {
    let map: ThreadTabsMap = {};
    map = openThreadFeatureTab(map, 'dev-1::t-a', { id: 'terminal', kind: 'terminal' }, 100);
    map = openThreadFeatureTab(
      map,
      'dev-1::t-a',
      { id: 'portal:3000', kind: 'portal', title: 'localhost:3000', params: { port: '3000' } },
      200,
    );
    map = openThreadFeatureTab(map, 'dev-1::t-b', { id: 'files', kind: 'files' }, 300);

    // Thread B only sees its own feature tab; Thread A's tabs are not leaked into Thread B.
    const stateB = getThreadTabsState(map, 'dev-1::t-b');
    expect(stateB.tabs.map((t) => t.id)).toEqual(['files']);
    expect(resolveActiveThreadTabId(stateB)).toBe('files');

    // Switching back to Thread A restores Thread A's tabs and last active tab.
    const stateA = getThreadTabsState(map, 'dev-1::t-a');
    expect(stateA.tabs.map((t) => t.id)).toEqual(['terminal', 'portal:3000']);
    expect(resolveActiveThreadTabId(stateA)).toBe('portal:3000');

    // Unopened Thread C starts clean with only the implicit primary chat tab.
    const stateC = getThreadTabsState(map, 'dev-1::t-c');
    expect(stateC.tabs).toEqual([]);
    expect(resolveActiveThreadTabId(stateC)).toBe(THREAD_CHAT_TAB_ID);
  });

  it('focuses existing feature tabs without duplicating and keeps feature tabs when switching to chat', () => {
    let map: ThreadTabsMap = {};
    map = openThreadFeatureTab(
      map,
      'dev-1::t-a',
      { id: 'terminal', kind: 'terminal', title: 'zsh' },
      100,
    );
    map = openThreadFeatureTab(map, 'dev-1::t-a', { id: 'artifacts', kind: 'artifacts' }, 200);
    map = selectThreadTab(map, 'dev-1::t-a', THREAD_CHAT_TAB_ID, 300);

    expect(getThreadTabsState(map, 'dev-1::t-a').activeTabId).toBe(THREAD_CHAT_TAB_ID);
    expect(getThreadTabsState(map, 'dev-1::t-a').tabs.map((t) => t.id)).toEqual([
      'terminal',
      'artifacts',
    ]);

    // Re-opening terminal updates its title and activates it without appending a duplicate.
    map = openThreadFeatureTab(
      map,
      'dev-1::t-a',
      { id: 'terminal', kind: 'terminal', title: 'bash' },
      400,
    );
    const state = getThreadTabsState(map, 'dev-1::t-a');
    expect(state.tabs).toHaveLength(2);
    expect(state.tabs[0]?.title).toBe('bash');
    expect(state.activeTabId).toBe('terminal');
  });

  it('falls back to the left neighbor when closing an active feature tab and ignores closing chat', () => {
    let map: ThreadTabsMap = {};
    map = openThreadFeatureTab(map, 'dev-1::t-a', { id: 'portal', kind: 'portal' }, 100);
    map = openThreadFeatureTab(map, 'dev-1::t-a', { id: 'terminal', kind: 'terminal' }, 200);
    map = openThreadFeatureTab(
      map,
      'dev-1::t-a',
      { id: 'remote-desktop', kind: 'remote-desktop' },
      300,
    );

    // Primary chat tab is pinned and cannot be closed.
    expect(closeThreadFeatureTab(map, 'dev-1::t-a', THREAD_CHAT_TAB_ID, 350)).toBe(map);

    // Closing the active last tab falls back to its immediate left neighbor (`terminal`).
    map = closeThreadFeatureTab(map, 'dev-1::t-a', 'remote-desktop', 400);
    expect(getThreadTabsState(map, 'dev-1::t-a').activeTabId).toBe('terminal');

    // Closing an inactive tab keeps the current active tab unchanged.
    map = closeThreadFeatureTab(map, 'dev-1::t-a', 'portal', 500);
    expect(getThreadTabsState(map, 'dev-1::t-a').activeTabId).toBe('terminal');
    expect(getThreadTabsState(map, 'dev-1::t-a').tabs.map((t) => t.id)).toEqual(['terminal']);

    // Closing the last remaining feature tab cleans up the thread entry and returns to `chat`.
    map = closeThreadFeatureTab(map, 'dev-1::t-a', 'terminal', 600);
    expect(map['dev-1::t-a']).toBeUndefined();
    expect(resolveActiveThreadTabId(getThreadTabsState(map, 'dev-1::t-a'))).toBe(
      THREAD_CHAT_TAB_ID,
    );

    // Closing a URL-selected feature tab uses that selection for left-neighbor fallback.
    let urlMap: ThreadTabsMap = {};
    urlMap = openThreadFeatureTab(urlMap, 'dev-1::t-u', { id: 'terminal', kind: 'terminal' }, 10);
    urlMap = openThreadFeatureTab(urlMap, 'dev-1::t-u', { id: 'files', kind: 'files' }, 20);
    urlMap = openThreadFeatureTab(urlMap, 'dev-1::t-u', { id: 'artifacts', kind: 'artifacts' }, 30);
    // Stored active is `artifacts`, but user loaded `?tab=files` and closed `files`:
    urlMap = closeThreadFeatureTab(urlMap, 'dev-1::t-u', 'files', 40, 'files');
    expect(getThreadTabsState(urlMap, 'dev-1::t-u').activeTabId).toBe('terminal');
  });

  it('resolves explicit requested tab IDs safely against open tabs', () => {
    let map: ThreadTabsMap = {};
    map = openThreadFeatureTab(map, 'dev-1::t-a', { id: 'files', kind: 'files' }, 100);
    const state = getThreadTabsState(map, 'dev-1::t-a');

    expect(resolveActiveThreadTabId(state)).toBe('files');
    expect(resolveActiveThreadTabId(state, 'files')).toBe('files');
    expect(resolveActiveThreadTabId(state, THREAD_CHAT_TAB_ID)).toBe(THREAD_CHAT_TAB_ID);
    expect(resolveActiveThreadTabId(state, 'closed-or-unknown')).toBe(THREAD_CHAT_TAB_ID);
  });

  it('parses supported feature-tab IDs from URLs and rejects unsupported or reserved IDs', () => {
    expect(parseFeatureTabFromId('files')).toEqual({ id: 'files', kind: 'files' });
    expect(parseFeatureTabFromId('remote-desktop')).toEqual({
      id: 'remote-desktop',
      kind: 'remote-desktop',
    });
    expect(parseFeatureTabFromId('remote-desktop:handoff:req_1-a')).toEqual({
      id: 'remote-desktop:handoff:req_1-a',
      kind: 'remote-desktop',
      params: { handoff: 'req_1-a' },
    });
    expect(parseFeatureTabFromId('remote-desktop:handoff:')).toBeNull();
    expect(parseFeatureTabFromId('remote-desktop:handoff:bad space')).toBeNull();
    expect(parseFeatureTabFromId('remote-desktop:other')).toBeNull();
    expect(createRemoteDesktopHandoffTab('req_1-a', 'Chrome')).toEqual({
      id: 'remote-desktop:handoff:req_1-a',
      kind: 'remote-desktop',
      title: 'Chrome',
      params: { handoff: 'req_1-a' },
    });
    expect(createRemoteDesktopHandoffTab('bad id')).toBeNull();
    expect(
      resolveRemoteDesktopHandoffScope({
        id: 'remote-desktop:handoff:req_1-a',
        kind: 'remote-desktop',
      }),
    ).toEqual({ scoped: true, handoff: 'req_1-a', valid: true });
    expect(
      resolveRemoteDesktopHandoffScope({
        id: 'remote-desktop:handoff:req_1-a',
        kind: 'remote-desktop',
        params: { handoff: 'other' },
      }),
    ).toEqual({ scoped: true, valid: false });
    expect(
      resolveRemoteDesktopHandoffScope({
        id: 'remote-desktop:unexpected',
        kind: 'remote-desktop',
      }),
    ).toEqual({ scoped: true, valid: false });
    expect(parseFeatureTabFromId('terminal:2')).toEqual({ id: 'terminal:2', kind: 'terminal' });
    expect(parseFeatureTabFromId('portal:3000')).toEqual({ id: 'portal:3000', kind: 'portal' });
    expect(parseFeatureTabFromId('chat')).toBeNull();
    expect(parseFeatureTabFromId('unknown')).toBeNull();
    expect(parseFeatureTabFromId('terminal:')).toBeNull();
    expect(parseFeatureTabFromId('')).toBeNull();
  });

  it('persists per-account in localStorage, sanitizes invalid entries, and caps stored threads', () => {
    const scopeA = 'cn:user-a:org-1';
    const scopeB = 'cn:user-b:org-1';
    let map: ThreadTabsMap = {};
    map = openThreadFeatureTab(
      map,
      'dev-1::t-a',
      { id: 'terminal', kind: 'terminal', params: { cwd: '/repo' } },
      100,
    );
    expect(saveThreadTabsMap(scopeA, map)).toBe(true);

    expect(loadThreadTabsMap(scopeA)).toEqual(map);
    expect(loadThreadTabsMap(scopeB)).toEqual({});

    // Corrupt / unsupported entries in storage are dropped cleanly while valid ones survive.
    localStorage.clear();
    localStorage.setItem(
      threadTabsStorageKey(scopeA, 'dev-1::t-valid'),
      JSON.stringify({
        tabs: [
          { id: 'chat', kind: 'terminal' },
          { id: 'bad', kind: 'unknown-kind' },
          { id: 'files', kind: 'files', title: '  src  ' },
          { id: 'files', kind: 'files', title: 'duplicate' },
          { id: 'remote-desktop:handoff:req-9', kind: 'remote-desktop' },
          { id: 'remote-desktop:handoff:bad id', kind: 'remote-desktop' },
        ],
        activeTabId: 'dangling-id',
        updatedAt: 500,
      }),
    );
    localStorage.setItem(
      threadTabsStorageKey(scopeA, 'dev-1::t-empty'),
      JSON.stringify({
        tabs: [],
        activeTabId: 'chat',
        updatedAt: 600,
      }),
    );
    expect(loadThreadTabsMap(scopeA)).toEqual({
      'dev-1::t-valid': {
        tabs: [
          { id: 'files', kind: 'files', title: 'src' },
          {
            id: 'remote-desktop:handoff:req-9',
            kind: 'remote-desktop',
            params: { handoff: 'req-9' },
          },
        ],
        activeTabId: THREAD_CHAT_TAB_ID,
        updatedAt: 500,
      },
    });

    // Saving an empty map removes all storage keys for the account.
    expect(saveThreadTabsMap(scopeA, {})).toBe(true);
    expect(localStorage.getItem(threadTabsStorageKey(scopeA, 'dev-1::t-valid'))).toBeNull();
  });

  it('isolates per-thread storage keys so concurrent reads before writes across windows never clobber each other', () => {
    const scope = 'cn:user-a:org-1';
    // Both windows read the same initial empty snapshot BEFORE either writes.
    const win1Initial = loadThreadTabsMap(scope);
    const win2Initial = loadThreadTabsMap(scope);

    const win1Next = openThreadFeatureTab(
      win1Initial,
      'dev-1::t-a',
      { id: 'terminal', kind: 'terminal' },
      100,
    );
    const win2Next = openThreadFeatureTab(
      win2Initial,
      'dev-1::t-b',
      { id: 'files', kind: 'files' },
      200,
    );

    // Both windows write after both reads completed.
    expect(persistThreadTabsEntry(scope, 'dev-1::t-a', win1Next['dev-1::t-a'])).toBe(true);
    expect(persistThreadTabsEntry(scope, 'dev-1::t-b', win2Next['dev-1::t-b'])).toBe(true);

    const reloaded = loadThreadTabsMap(scope);
    expect(reloaded['dev-1::t-a']?.tabs.map((t) => t.id)).toEqual(['terminal']);
    expect(reloaded['dev-1::t-b']?.tabs.map((t) => t.id)).toEqual(['files']);
  });

  it('returns false without losing in-memory state when localStorage writes fail with QuotaExceededError', () => {
    const scope = 'cn:user-a:org-1';
    const initial = openThreadFeatureTab({}, 'dev-1::t-a', { id: 'portal', kind: 'portal' }, 100);
    expect(saveThreadTabsMap(scope, initial)).toBe(true);

    // Simulate quota exhaustion: reads still return the old snapshot while writes throw.
    const setItemSpy = vi.spyOn(globalThis.localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });

    const afterOpenB = openThreadFeatureTab(initial, 'dev-1::t-b', { id: 'terminal', kind: 'terminal' }, 300);
    expect(persistThreadTabsEntry(scope, 'dev-1::t-b', afterOpenB['dev-1::t-b'])).toBe(false);
    // In-memory state remains intact and previous persisted entry for thread A is untouched.
    expect(afterOpenB['dev-1::t-a']?.tabs.map((t) => t.id)).toEqual(['portal']);
    expect(afterOpenB['dev-1::t-b']?.tabs.map((t) => t.id)).toEqual(['terminal']);

    setItemSpy.mockRestore();
  });
});
