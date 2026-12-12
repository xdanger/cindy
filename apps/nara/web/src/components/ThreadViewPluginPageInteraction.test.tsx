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
import { askUserDraftStore, interactionSubmissionStore } from '../interactionQuestionModel';
import { resetMcpAppRuntimeStateForTests } from '../mcpApps/mcpAppRuntime';
import type { PendingInteractionEntry, StreamingState, UnifiedThread } from '../types';
import { ThreadView } from './ThreadView';

const EMPTY_STREAMING: StreamingState = {
  text: '',
  thinking: '',
  tools: [],
  segments: [],
  active: false,
};

function makePluginPageThread(pendingCount: number): UnifiedThread {
  return {
    id: 'dev-1::sess-plugin-page',
    sessionId: 'sess-plugin-page',
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: 'Release Radar',
    preview: '',
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'codex',
    model: 'gpt-5',
    source: 'plugin-page',
    pluginSession: { pluginId: 'pl-radar', name: 'Release Radar' },
    status: 'active',
    pinned: false,
    running: false,
    needsYou: pendingCount > 0,
    waitingOn: pendingCount > 0 ? 'user' : null,
    pendingInteractionCount: pendingCount,
    createdAt: 1_000,
    updatedAt: 2_000,
  };
}

describe('ThreadView plugin-page pending interactions', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as { __NARA_SANDBOX_ORIGIN__?: string }).__NARA_SANDBOX_ORIGIN__ =
      'https://sandbox.test';
    localStorage.clear();
    askUserDraftStore.clear();
    interactionSubmissionStore.clear();
    resetMcpAppRuntimeStateForTests();
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: { agents: [{ id: 'codex', name: 'Codex' }], providers: [], workdirs: ['/work/cindy'] },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'listSlashCommands').mockResolvedValue({ commands: [] });
    vi.spyOn(api, 'discardUploadedAttachment').mockResolvedValue(undefined);
    vi.spyOn(api, 'peerSupportsViewPackage').mockResolvedValue(false);
    vi.spyOn(api, 'mcpAppsInvoke').mockResolvedValue({});

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    delete (globalThis as { __NARA_SANDBOX_ORIGIN__?: unknown }).__NARA_SANDBOX_ORIGIN__;
    askUserDraftStore.clear();
    interactionSubmissionStore.clear();
    resetMcpAppRuntimeStateForTests();
    vi.restoreAllMocks();
  });

  it('renders pending permission InteractionCard and lets the user resolve while hiding the chat composer', async () => {
    const onResolveInteraction = vi.fn(async () => undefined);
    const pending: PendingInteractionEntry[] = [
      {
        requestId: 'req-perm-1',
        kind: 'permission',
        request: {
          requestId: 'req-perm-1',
          kind: 'permission',
          toolName: 'run_deploy_check',
          toolInput: { env: 'staging' },
          description: 'Run deployment preflight check',
        },
      },
    ];

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope="user-1"
            featureTabs={[]}
            activeTabId="chat"
            activeThread={makePluginPageThread(1)}
            messages={[]}
            streaming={EMPTY_STREAMING}
            pendingInteractions={pending}
            inTurn={false}
            loadingMessages={false}
            shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
            onSelectTab={() => undefined}
            onCloseTab={() => undefined}
            onSend={async () => undefined}
            onAbort={async () => undefined}
            onArchiveToggle={async () => undefined}
            onResolveInteraction={onResolveInteraction}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('.nara-plugin-page-panel')).not.toBeNull();
    expect(container.querySelector('.nara-composer-box')).toBeNull();
    expect(container.querySelector('.nara-interactions-wrap')).not.toBeNull();
    expect(container.textContent).toContain('run_deploy_check');

    const allowButton = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Allow once' || btn.textContent?.trim() === 'Allow',
    );
    expect(allowButton).toBeDefined();

    await act(async () => {
      allowButton!.click();
      await Promise.resolve();
    });

    expect(onResolveInteraction).toHaveBeenCalledTimes(1);
    expect(onResolveInteraction.mock.calls[0]?.[0]).toBe('req-perm-1');
  });
});
