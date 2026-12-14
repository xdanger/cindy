// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：挂载真实 `ThreadView`（含 `ModelPicker`），验证新建会话尚处于 `creationPending`
 *   （此时 `useRunnerModelCatalog` 被禁用，目录为空）或离线状态下，输入框上的模型按钮能直接从浏览器本地缓存
 *   显示人类可读名称（如 `Claude Opus 5.5`）而非原始 slug（`claude-opus-5-5`），且缓存后续写入时可即时刷新。
 * - Bug／规则依据：新建会话刚进入会话页时，输入框上的模型显示 slug name，需通过浏览器本地缓存直接展示 human readable 名称。
 * - 现有覆盖缺口：`modelNameCache.test.ts` 与 `modelPicker.test.ts` 在 node 环境测试纯函数，未挂载真实 `ThreadView` 验证 `creationPending` 与订阅刷新接线。
 * - 最小失败输入：`ThreadView` 渲染 `pendingCreation`（`model: 'claude-opus-5-5'`, `providerId: 'anthropic'`, `effort: 'high'`）时，旧代码因 `useRunnerModelCatalog` 被禁用而展示 `claude-opus-5-5`。
 * - tier：unit（jsdom 组件渲染，纯内存 fake localStorage + stubbed api）
 */
// The UI bundle hands the model catalog helpers to the Thin Shell's name cache on load.
import '../modelNameCatalog';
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

import type { ProviderView } from '@cindy/model-providers';
import { api } from '../api';
import { I18nProvider } from '../i18n';
import {
  REMOTE_MODEL_NAME_TRUST_TTL_MS,
  clearAllScopedModelNameCache,
  recordRunnerMetaModelNames,
} from '../modelNameCache';
import type { PendingThreadCreation } from '../pendingThreadCreation';
import type { RunnerMetaResponse, StreamingState, UnifiedThread } from '../types';
import { ThreadView } from './ThreadView';

function installJsdomPolyfills(): void {
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () =>
      ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
  }
  if (!Element.prototype.getClientRects) {
    Element.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
  }
  HTMLElement.prototype.scrollIntoView = () => {};
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
}

const EMPTY_STREAMING: StreamingState = {
  text: '',
  thinking: '',
  tools: [],
  segments: [],
  active: false,
};

function makePendingThread(): UnifiedThread {
  return {
    id: 'dev-1::s-new',
    sessionId: 's-new',
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: 'Hello',
    preview: 'Hello',
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'claude-code',
    model: 'claude-opus-5-5',
    providerId: 'anthropic',
    effort: 'high',
    fastMode: false,
    status: 'active',
    pinned: false,
    running: true,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

function makePendingCreation(thread: UnifiedThread): PendingThreadCreation {
  return {
    threadId: thread.id,
    executorId: thread.executorId,
    sessionId: thread.sessionId,
    clientId: 'client-1',
    payload: {
      executorId: thread.executorId,
      workingDir: thread.workingDir ?? undefined,
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'high',
      prompt: 'Hello',
    },
    optimisticThread: thread,
    optimisticMessage: {
      clientId: 'client-1',
      role: 'user',
      content: 'Hello',
      createdAt: new Date(1_000).toISOString(),
    },
    status: 'creating',
    sessionCreated: false,
    uncertainTimeout: false,
    error: null,
    createdAt: 1_000,
  };
}

function makeRunnerMeta(): RunnerMetaResponse {
  return {
    deviceId: 'dev-1',
    workdirs: [],
    agents: [{ id: 'claude-code', name: 'Claude Code' }],
    providers: [
      {
        id: 'anthropic',
        name: 'Anthropic',
        kind: 'builtin',
        connected: true,
        agents: ['claude-code'],
        models: {
          'claude-code': [
            { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', group: 'anthropic' },
          ],
        },
      } as ProviderView,
    ],
  };
}

describe('ThreadView model display with browser-local model name cache', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    installJsdomPolyfills();
    localStorage.clear();
    clearAllScopedModelNameCache();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(null);
    vi.spyOn(api, 'peekCachedRunnerMeta').mockReturnValue(null);
    vi.spyOn(api, 'getCachedRunnerMeta').mockResolvedValue(null);
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => {});
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => {});
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    clearAllScopedModelNameCache();
    localStorage.clear();
  });

  function renderPendingThread(accountScope: string) {
    const thread = makePendingThread();
    const pending = makePendingCreation(thread);
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope={accountScope}
            featureTabs={[]}
            activeTabId="chat"
            activeThread={thread}
            pendingCreation={pending}
            messages={pending.optimisticMessage ? [pending.optimisticMessage] : []}
            streaming={EMPTY_STREAMING}
            pendingInteractions={[]}
            inputProjection={{
              pendingQueue: [],
              queuePaused: false,
              turnInProgress: true,
              error: null,
              errorRetryText: null,
            }}
            inTurn={true}
            loadingMessages={false}
            shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
            onSelectTab={() => undefined}
            onCloseTab={() => undefined}
            onSend={async () => undefined}
            onAbort={async () => undefined}
            onRemoveQueuedInput={async () => undefined}
            onResumeQueuedInput={async () => undefined}
            onSteerQueuedInput={async () => undefined}
            onWithdrawQueuedInput={async () => ({ removed: false, inputProjection: null })}
            onGetQueuedInputReceipt={async () => ({ state: 'unknown', inputProjection: null })}
            onSetQueuedInputEditLock={async () => null}
            onReplyInteraction={async () => undefined}
            onOpenFiles={() => undefined}
            onOpenTerminal={() => undefined}
            onOpenBrowser={() => undefined}
            onArchive={async () => undefined}
            onUnarchive={async () => undefined}
            onTogglePin={async () => undefined}
            onRename={async () => undefined}
          />
        </I18nProvider>,
      );
    });
  }

  it('displays the cached human-readable model name on frame 0 while a newly created thread is pending', () => {
    const accountScope = 'cn:u-1';
    recordRunnerMetaModelNames(accountScope, makeRunnerMeta());
    renderPendingThread(accountScope);

    const trigger = container.querySelector<HTMLButtonElement>('.nara-model-pill');
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain('Claude Opus 5.5');
    expect(trigger?.textContent).not.toContain('claude-opus-5-5');
  });

  it('upgrades a slug fallback to the human-readable name as soon as the browser cache is populated', () => {
    const accountScope = 'cn:u-2';
    renderPendingThread(accountScope);

    const trigger = container.querySelector<HTMLButtonElement>('.nara-model-pill');
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain('claude-opus-5-5');

    act(() => {
      recordRunnerMetaModelNames(accountScope, makeRunnerMeta());
    });

    expect(trigger?.textContent).toContain('Claude Opus 5.5');
    expect(trigger?.textContent).not.toContain('claude-opus-5-5');
  });

  it('drops an open offline thread remote label once its cache trust deadline elapses', () => {
    vi.useFakeTimers();
    try {
      const start = 500_000;
      vi.setSystemTime(start);
      const accountScope = 'cn:u-exp';
      recordRunnerMetaModelNames(
        accountScope,
        {
          deviceId: 'dev-1',
          workdirs: [],
          agents: [{ id: 'claude-code', name: 'Claude Code' }],
          providers: [],
          remoteCatalogs: [
            {
              deviceId: 'dev-2',
              deviceName: 'Mac Studio',
              fetchedAt: start,
              providersFetchedAt: start,
              providers: [
                {
                  id: 'xai',
                  name: 'xAI',
                  kind: 'builtin',
                  connected: true,
                  remoteInvocationEnabled: true,
                  agents: ['claude-code'],
                  models: {
                    'claude-code': [{ id: 'grok-4', name: 'Grok 4', group: 'grok' }],
                  },
                } as ProviderView,
              ],
            },
          ],
        },
        { now: start },
      );

      const offlineRemoteThread: UnifiedThread = {
        ...makePendingThread(),
        executorOnline: false,
        running: false,
        model: 'grok-4',
        providerId: 'xai',
        agentDeviceId: 'dev-2',
      };

      act(() => {
        root.render(
          <I18nProvider initialLocale="en">
            <ThreadView
              accountScope={accountScope}
              featureTabs={[]}
              activeTabId="chat"
              activeThread={offlineRemoteThread}
              messages={[]}
              streaming={EMPTY_STREAMING}
              pendingInteractions={[]}
              inputProjection={{
                pendingQueue: [],
                queuePaused: false,
                turnInProgress: false,
                error: null,
                errorRetryText: null,
              }}
              inTurn={false}
              loadingMessages={false}
              shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
              onSelectTab={() => undefined}
              onCloseTab={() => undefined}
              onSend={async () => undefined}
              onAbort={async () => undefined}
              onRemoveQueuedInput={async () => undefined}
              onResumeQueuedInput={async () => undefined}
              onSteerQueuedInput={async () => undefined}
              onWithdrawQueuedInput={async () => ({ removed: false, inputProjection: null })}
              onGetQueuedInputReceipt={async () => ({ state: 'unknown', inputProjection: null })}
              onSetQueuedInputEditLock={async () => null}
              onReplyInteraction={async () => undefined}
              onOpenFiles={() => undefined}
              onOpenTerminal={() => undefined}
              onOpenBrowser={() => undefined}
              onArchive={async () => undefined}
              onUnarchive={async () => undefined}
              onTogglePin={async () => undefined}
              onRename={async () => undefined}
            />
          </I18nProvider>,
        );
      });

      const trigger = container.querySelector<HTMLButtonElement>('.nara-model-pill');
      expect(trigger?.textContent).toContain('Grok 4');

      act(() => {
        vi.advanceTimersByTime(REMOTE_MODEL_NAME_TRUST_TTL_MS + 100);
      });

      expect(trigger?.textContent).toContain('grok-4');
      expect(trigger?.textContent).not.toContain('Grok 4');
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the connections of a provider-only change from the catalog of each computer', () => {
    const meta: RunnerMetaResponse = {
      ...makeRunnerMeta(),
      remoteCatalogs: [
        {
          deviceId: 'dev-2',
          deviceName: 'Studio',
          providers: [{ id: 'work-key', name: 'Work key' }],
          pluginEngines: [],
        },
      ],
    };
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta,
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope="cn:u-route"
            featureTabs={[]}
            activeTabId="chat"
            activeThread={{ ...makePendingThread(), running: false }}
            messages={[
              {
                id: 'mc',
                role: 'assistant',
                content: '',
                agentMeta: {
                  modelChange: {
                    fromModel: 'claude-opus-5-5',
                    toModel: 'claude-opus-5-5',
                    modelOnly: true,
                    fromProviderId: 'anthropic',
                    toProviderId: 'work-key',
                    fromProviderDeviceId: 'dev-1',
                    toProviderDeviceId: 'dev-2',
                  },
                },
              },
            ]}
            streaming={EMPTY_STREAMING}
            pendingInteractions={[]}
            inputProjection={null}
            inTurn={false}
            loadingMessages={false}
            shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
            onSelectTab={() => undefined}
            onCloseTab={() => undefined}
            onSend={async () => undefined}
            onAbort={async () => undefined}
            onArchiveToggle={async () => undefined}
            onResolveInteraction={async () => undefined}
            modelSwitchIntent={null}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('.nara-route-divider')?.getAttribute('aria-label')).toBe(
      'Anthropic · claude-opus-5-5 → Work key · claude-opus-5-5',
    );
  });
});
