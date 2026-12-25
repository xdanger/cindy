// @vitest-environment jsdom
import { OPEN_CODE_GO_REGION_GUIDANCE } from '@cindy/maker-shared/agent-input-projection';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../api';
import type { BackgroundToolWaitStatus } from '../backgroundToolWait';
import { I18nProvider, LOCALE_STORAGE_KEY, loadLocaleCatalog } from '../i18n';
import type { ModelRetryProgress } from '../modelRetry';
import { EMPTY_STREAMING } from '../streamingReconcile';
import type { UnifiedThread } from '../types';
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

function makeThread(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: 'dev-1::s-1',
    sessionId: 's-1',
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: 'Auto-continue test',
    preview: null,
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'codex',
    model: 'gpt-5',
    status: 'active',
    pinned: false,
    running: true,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

const NO_MESSAGES: never[] = [];
const NO_INTERACTIONS: never[] = [];
const SHORTCUTS = { sendMessage: '⌘↩', closeTab: '⌘W' };
const noop = () => undefined;
const noopAsync = async () => undefined;

describe('ThreadView retry row follow', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    installJsdomPolyfills();
    localStorage.clear();
    sessionStorage.clear();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        agents: [{ id: 'codex', name: 'Codex' }],
        providers: [],
        workdirs: ['/work/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'listSlashCommands').mockResolvedValue({ commands: [] });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  const streaming = {
    ...EMPTY_STREAMING,
    tools: [{ name: 'Read', input: { file_path: '/work/cindy/a.ts' } }],
    startedAtMs: Date.now(),
  };
  const thread = makeThread();
  const retrying: ModelRetryProgress = { recoveryAction: 'retry', attempt: 2, maxAttempts: 5 };

  function renderView(
    modelRetry: ModelRetryProgress | null,
    opts?: {
      backgroundToolWait?: BackgroundToolWaitStatus | null;
      inTurn?: boolean;
      locale?: 'en' | 'zh-CN';
    },
  ) {
    const locale = opts?.locale ?? 'en';
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    act(() => {
      root.render(
        <I18nProvider key={locale}>
          <ThreadView
            accountScope="user-1"
            featureTabs={[]}
            activeTabId="chat"
            activeThread={thread}
            messages={NO_MESSAGES}
            streaming={streaming}
            pendingInteractions={NO_INTERACTIONS}
            inputProjection={null}
            inTurn={opts?.inTurn ?? true}
            modelRetry={modelRetry}
            backgroundToolWait={opts?.backgroundToolWait ?? null}
            loadingMessages={false}
            shortcuts={SHORTCUTS}
            onSelectTab={noop}
            onCloseTab={noop}
            onSend={noopAsync}
            onAbort={noopAsync}
            onArchiveToggle={noopAsync}
            onResolveInteraction={noopAsync}
            modelSwitchIntent={null}
          />
        </I18nProvider>,
      );
    });
  }

  function mountScroller(scrollTop: number): HTMLDivElement {
    const el = container.querySelector<HTMLDivElement>('.nara-thread-scroll');
    if (!el) throw new Error('missing transcript scroller');
    Object.defineProperty(el, 'clientHeight', { value: 500, configurable: true });
    Object.defineProperty(el, 'scrollHeight', {
      configurable: true,
      get: () => (el.querySelector('.nara-turn-pulse.is-retrying') ? 1025 : 1000),
    });
    Object.defineProperty(el, 'scrollTop', { value: scrollTop, writable: true, configurable: true });
    return el;
  }

  it('keeps a reader pinned to the bottom when the retry row appears', () => {
    renderView(null);
    expect(container.querySelector('.nara-turn-pulse')).toBeNull();
    const el = mountScroller(500);
    renderView(retrying);
    expect(container.querySelector('.nara-turn-pulse.is-retrying')?.textContent).toContain('2/5');
    expect(el.scrollTop).toBe(525);
  });

  it('spells out provider guidance under the retry row', async () => {
    renderView({ ...retrying, providerGuidance: 'Select Global in Privacy settings.' });
    expect(container.querySelector('.nara-turn-guidance')?.textContent).toBe('Select Global in Privacy settings.');
    await loadLocaleCatalog('zh-CN');
    renderView({ ...retrying, providerGuidance: OPEN_CODE_GO_REGION_GUIDANCE }, { locale: 'zh-CN' });
    expect(container.querySelector('.nara-turn-guidance')?.textContent).toContain('请在 OpenCode 工作区');
    renderView(retrying);
    expect(container.querySelector('.nara-turn-guidance')).toBeNull();
  });

  it('leaves a reader who scrolled up where they are', () => {
    renderView(null);
    const el = mountScroller(500);
    el.scrollTop = 120;
    act(() => {
      el.dispatchEvent(new Event('scroll'));
    });
    renderView(retrying);
    expect(container.querySelector('.nara-turn-pulse.is-retrying')).not.toBeNull();
    expect(el.scrollTop).toBe(120);
  });

  it('renders localized waiting status when waiting for background tools during an active turn', async () => {
    renderView(null, { backgroundToolWait: { count: 1, tool: 'Bash' } });
    const enSingle = container.querySelector('.nara-turn-pulse.is-waiting');
    expect(enSingle?.textContent).toBe('Waiting for background tool: Bash');

    renderView(null, { backgroundToolWait: { count: 2, tool: 'Bash' } });
    expect(container.querySelector('.nara-turn-pulse.is-waiting')?.textContent).toBe(
      'Waiting for 2 background tools: Bash',
    );

    renderView(null, { backgroundToolWait: { count: 1, tool: null } });
    expect(container.querySelector('.nara-turn-pulse.is-waiting')?.textContent).toBe(
      'Waiting for background tool…',
    );

    await loadLocaleCatalog('zh-CN');
    renderView(null, { backgroundToolWait: { count: 1, tool: 'Bash' }, locale: 'zh-CN' });
    expect(container.querySelector('.nara-turn-pulse.is-waiting')?.textContent).toBe(
      '等待后台工具：Bash',
    );

    renderView(null, { backgroundToolWait: { count: 1, tool: 'Bash' }, inTurn: false });
    expect(container.querySelector('.nara-turn-pulse.is-waiting')).toBeNull();
  });
});
