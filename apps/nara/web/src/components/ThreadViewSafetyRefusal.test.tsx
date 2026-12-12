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

import { PROVIDER_SAFETY_REFUSAL_REASON } from '@cindy/maker-shared/error-redaction';
import { api } from '../api';
import { I18nProvider } from '../i18n';
import { en } from '../i18n/en';
import { EMPTY_STREAMING } from '../streamingReconcile';
import type {
  SwitchThreadModelPayload,
  SwitchThreadModelResult,
  ThreadInputProjection,
  ThreadModelSwitchIntent,
  UnifiedThread,
} from '../types';
import { ThreadView } from './ThreadView';
import { clearSafetyRefusalEpisodeMemory } from './thread/useSafetyRefusalRecovery';

function installJsdomPolyfills(): void {
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () =>
      ({
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        toJSON() {},
      }) as DOMRect;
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
    id: 'dev-1::s-safety',
    sessionId: 's-safety',
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: 'Safety refusal thread',
    preview: null,
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'codex',
    model: 'gpt-5.4',
    providerId: 'openai',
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

function makeSafetyProjection(
  overrides: Partial<ThreadInputProjection> = {},
): ThreadInputProjection {
  return {
    pendingQueue: [],
    queuePaused: false,
    turnInProgress: false,
    error: 'This content was flagged for possible cybersecurity risk.',
    errorReason: PROVIDER_SAFETY_REFUSAL_REASON,
    errorRetryText: 'Explain the issue',
    errorInstanceId: 'inst-1',
    recoveryClientId: 'rec-1',
    recoveryKind: 'active-turn',
    tailRecovery: { id: 'tr-1', action: 'retry', targetClientId: 'rec-1' },
    ...overrides,
  };
}

function makeDeviceSnapshot(withModels = true) {
  return {
    primaryLoaded: true,
    coreReady: true,
    hasStalePrimary: false,
    remoteCatalogsFresh: true,
    hasStaleWorkdirs: false,
    meta: {
      agents: [
        { id: 'codex', name: 'Codex' },
        { id: 'claude-code', name: 'Claude Code' },
      ],
      providers: withModels
        ? [
            {
              id: 'openai',
              name: 'OpenAI',
              connected: true,
              agents: ['codex'],
              routing: { codex: { wireProtocol: 'openai-responses' } },
              models: {
                codex: [
                  { id: 'gpt-5.4', name: 'GPT-5.4', group: 'gpt', efforts: [] },
                  { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', group: 'gpt', efforts: [] },
                ],
              },
            },
            {
              id: 'openai-alt',
              name: 'OpenAI Mirror',
              connected: true,
              agents: ['codex'],
              routing: { codex: { wireProtocol: 'openai-responses' } },
              models: {
                codex: [
                  { id: 'codex/gpt-5.4', name: 'GPT-5.4 Mirror', group: 'gpt-budget', efforts: [] },
                ],
              },
            },
            {
              id: 'anthropic',
              name: 'Anthropic',
              connected: true,
              agents: ['claude-code'],
              routing: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
              models: {
                'claude-code': [
                  {
                    id: 'claude-sonnet-4-5',
                    name: 'Claude Sonnet 4.5',
                    group: 'anthropic',
                    efforts: [],
                  },
                ],
              },
            },
          ]
        : [],
      workdirs: ['/work/cindy'],
    },
  } as ReturnType<typeof api.getDeviceConfigSnapshot>;
}

const NO_MESSAGES: never[] = [];
const NO_INTERACTIONS: never[] = [];
const SHORTCUTS = { sendMessage: '⌘↩', closeTab: '⌘W' };
const noop = () => undefined;
const noopAsync = async () => undefined;

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('ThreadView safety refusal switch-model-and-retry recovery', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    installJsdomPolyfills();
    localStorage.clear();
    sessionStorage.clear();
    clearSafetyRefusalEpisodeMemory();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(makeDeviceSnapshot(true));
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'listSlashCommands').mockResolvedValue({ commands: [] });
    vi.spyOn(api, 'saveExecutorComposerPrefs').mockResolvedValue(undefined);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    clearSafetyRefusalEpisodeMemory();
    vi.restoreAllMocks();
  });

  function renderView(opts: {
    thread?: UnifiedThread;
    inputProjection?: ThreadInputProjection | null;
    modelSwitchIntent?: ThreadModelSwitchIntent | null;
    inTurn?: boolean;
    awaitingTurnStart?: boolean;
    covered?: boolean;
    onSwitchModel?: (
      threadId: string,
      payload: SwitchThreadModelPayload,
    ) => Promise<SwitchThreadModelResult>;
    onRetryInputError?: (
      confirmedRecoveryClientId: string | null,
      expectedTailRecoveryId?: string,
    ) => Promise<void>;
    onClearInputError?: (expectedTailRecoveryId?: string) => Promise<void>;
  }) {
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope="user-1"
            featureTabs={[]}
            activeTabId="chat"
            activeThread={opts.thread ?? makeThread()}
            messages={NO_MESSAGES}
            streaming={EMPTY_STREAMING}
            pendingInteractions={NO_INTERACTIONS}
            inputProjection={
              opts.inputProjection === undefined ? makeSafetyProjection() : opts.inputProjection
            }
            modelSwitchIntent={opts.modelSwitchIntent ?? null}
            inTurn={opts.inTurn ?? false}
            awaitingTurnStart={opts.awaitingTurnStart ?? false}
            covered={opts.covered ?? false}
            loadingMessages={false}
            shortcuts={SHORTCUTS}
            onSelectTab={noop}
            onCloseTab={noop}
            onSwitchModel={opts.onSwitchModel}
            onSend={noopAsync}
            onAbort={noopAsync}
            onRetryInputError={opts.onRetryInputError}
            onClearInputError={opts.onClearInputError ?? noopAsync}
            onArchiveToggle={noopAsync}
            onResolveInteraction={noopAsync}
          />
        </I18nProvider>,
      );
    });
  }

  function findSwitchPill(): HTMLButtonElement | null {
    return container.querySelector<HTMLButtonElement>('.nara-input-error-pill');
  }

  function findPlainRetryButton(): HTMLButtonElement | null {
    return container.querySelector<HTMLButtonElement>(
      `button[aria-label="${en['thread.inputRetry']}"]`,
    );
  }

  function findCompanionChooserButton(): HTMLButtonElement | null {
    return container.querySelector<HTMLButtonElement>(
      `button[aria-label="${en['thread.companionModelChoose']}"]`,
    );
  }

  function findModelPopover(): HTMLElement | null {
    return container.querySelector<HTMLElement>('.nara-model-popover');
  }

  function findModelOptionByText(label: string): HTMLButtonElement | null {
    const options = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    return options.find((el) => el.textContent?.includes(label)) ?? null;
  }

  function findModelTrigger(): HTMLButtonElement | null {
    return container.querySelector<HTMLButtonElement>('.nara-model-pill');
  }

  it('hides plain Retry and renders localized copy with Switch model & retry pill on provider safety refusal', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      onSwitchModel,
      onRetryInputError,
      inputProjection: makeSafetyProjection({ errorReason: null }),
    });
    await flushMicrotasks();

    expect(container.querySelector('.nara-input-error-text')?.textContent).toContain(
      en['thread.error.providerSafetyRefusal'],
    );
    expect(findSwitchPill()?.textContent).toContain(en['thread.switchModelAndRetry']);
    expect(findPlainRetryButton()).toBeNull();
  });

  it('opens ModelPicker, closes it, and auto-retries with captured recovery ids after set-model switch', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({ onSwitchModel, onRetryInputError });

    act(() => {
      findSwitchPill()?.click();
    });
    expect(findModelPopover()).not.toBeNull();

    const targetOption = findModelOptionByText('GPT-5.3 Codex');
    expect(targetOption).not.toBeNull();

    act(() => {
      targetOption?.click();
    });
    await flushMicrotasks();

    expect(onSwitchModel).toHaveBeenCalledWith(
      'dev-1::s-safety',
      expect.objectContaining({ model: 'gpt-5.3-codex', targetAgentKind: 'codex' }),
    );
    expect(onRetryInputError).toHaveBeenCalledTimes(1);
    expect(onRetryInputError).toHaveBeenCalledWith('rec-1', 'tr-1');
    expect(findModelPopover()).toBeNull();
  });

  it('auto-retries with captured recovery ids after deferred switch-agent switch', async () => {
    const deferredIntent: ThreadModelSwitchIntent = {
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-4-5',
      providerId: 'anthropic',
      preparation: 'preparing',
    };
    const onSwitchModel = vi.fn(async () => ({
      deferred: true,
      kind: 'switch-agent' as const,
      intent: deferredIntent,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({ onSwitchModel, onRetryInputError });

    act(() => {
      findSwitchPill()?.click();
    });
    expect(findModelPopover()).not.toBeNull();

    const claudeOption = findModelOptionByText('Claude Sonnet 4.5');
    expect(claudeOption).not.toBeNull();

    act(() => {
      claudeOption?.click();
    });
    await flushMicrotasks();

    expect(onSwitchModel).toHaveBeenCalledWith(
      'dev-1::s-safety',
      expect.objectContaining({ model: 'claude-sonnet-4-5', targetAgentKind: 'claude-code' }),
    );
    expect(onRetryInputError).toHaveBeenCalledTimes(1);
    expect(onRetryInputError).toHaveBeenCalledWith('rec-1', 'tr-1');
    expect(findModelPopover()).toBeNull();
  });

  it('refuses to auto-retry and keeps picker open when picking the same canonical model on another provider', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({ onSwitchModel, onRetryInputError });

    act(() => {
      findSwitchPill()?.click();
    });
    expect(findModelPopover()).not.toBeNull();

    const mirrorOption = findModelOptionByText('GPT-5.4 Mirror');
    expect(mirrorOption).not.toBeNull();

    act(() => {
      mirrorOption?.click();
    });
    await flushMicrotasks();

    expect(onSwitchModel).toHaveBeenCalledWith(
      'dev-1::s-safety',
      expect.objectContaining({ model: 'codex/gpt-5.4', providerId: 'openai-alt' }),
    );
    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findModelPopover()).not.toBeNull();
    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();

    const differentOption = findModelOptionByText('GPT-5.3 Codex');
    act(() => {
      differentOption?.click();
    });
    await flushMicrotasks();

    expect(onRetryInputError).toHaveBeenCalledTimes(1);
    expect(onRetryInputError).toHaveBeenCalledWith('rec-1', 'tr-1');
    expect(findModelPopover()).toBeNull();
  });

  it('disarms auto-retry when picker closes without switching so a later manual switch only unlocks Retry', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({ onSwitchModel, onRetryInputError });

    act(() => {
      findSwitchPill()?.click();
    });
    expect(findModelPopover()).not.toBeNull();

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushMicrotasks();
    expect(findModelPopover()).toBeNull();

    act(() => {
      findModelTrigger()?.click();
    });
    expect(findModelPopover()).not.toBeNull();

    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findSwitchPill()).toBeNull();
    expect(findPlainRetryButton()).not.toBeNull();
  });

  it('unlocks plain Retry after manual switch and re-locks when switching back to the refused model', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({ onSwitchModel, onRetryInputError });

    act(() => {
      findModelTrigger()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findSwitchPill()).toBeNull();
    expect(findPlainRetryButton()).not.toBeNull();

    act(() => {
      findModelOptionByText('GPT-5.4')?.click();
    });
    await flushMicrotasks();

    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('re-locks Retry if host asynchronously switches back to the refused model after confirming a switch', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({ onSwitchModel, onRetryInputError });

    act(() => {
      findModelTrigger()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()).not.toBeNull();

    renderView({
      thread: makeThread({ model: 'gpt-5.3-codex' }),
      onSwitchModel,
      onRetryInputError,
    });
    expect(findPlainRetryButton()).not.toBeNull();

    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      onSwitchModel,
      onRetryInputError,
    });
    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('does not falsely unlock or auto-retry when activeThread.model hydrates from null to the refused model', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({ model: null }),
      onSwitchModel,
      onRetryInputError,
    });

    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();

    act(() => {
      findSwitchPill()?.click();
    });
    expect(findModelPopover()).not.toBeNull();

    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('starts a fresh episode and re-locks Retry on multi-hop consecutive refusals', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      inputProjection: makeSafetyProjection({ errorInstanceId: 'inst-1' }),
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findModelTrigger()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()).not.toBeNull();

    renderView({
      thread: makeThread({ model: 'gpt-5.3-codex' }),
      inputProjection: makeSafetyProjection({ errorInstanceId: 'inst-2' }),
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('hides both Switch model & retry pill and plain Retry when the thread cannot switch models or catalog is empty', async () => {
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({ source: 'review' }),
      onSwitchModel: vi.fn(async () => ({ deferred: false, kind: 'set-model' as const, intent: null })),
      onRetryInputError,
    });
    await flushMicrotasks();
    expect(findSwitchPill()).toBeNull();
    expect(findPlainRetryButton()).toBeNull();

    renderView({
      thread: makeThread({ id: 'dev-1::s-no-handler', sessionId: 's-no-handler' }),
      onSwitchModel: undefined,
      onRetryInputError,
    });
    await flushMicrotasks();
    expect(findSwitchPill()).toBeNull();
    expect(findPlainRetryButton()).toBeNull();

    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(makeDeviceSnapshot(false));
    renderView({
      thread: makeThread({
        id: 'dev-empty::s-empty-catalog',
        executorId: 'dev-empty',
        sessionId: 's-empty-catalog',
      }),
      onSwitchModel: vi.fn(async () => ({ deferred: false, kind: 'set-model' as const, intent: null })),
      onRetryInputError,
    });
    await flushMicrotasks();
    expect(findSwitchPill()).toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('gives companion model refusal precedence and never renders duplicate choosers', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      inputProjection: makeSafetyProjection({
        error: '[PRECONDITION_FAILED] 请先选择已开启的伙伴模型',
        errorReason: PROVIDER_SAFETY_REFUSAL_REASON,
      }),
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(container.querySelector('.nara-input-error-text')?.textContent).toContain(
      en['thread.companionModelRequired'],
    );
    expect(findCompanionChooserButton()).not.toBeNull();
    expect(findSwitchPill()).toBeNull();
    expect(findPlainRetryButton()).not.toBeNull();
  });

  it('disarms pending auto-retry when going offline and waits for the final selection when rapid switches supersede each other', async () => {
    let resolveFirst: ((res: SwitchThreadModelResult) => void) | null = null;
    let callCount = 0;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve) => {
          callCount += 1;
          if (callCount === 1) {
            resolveFirst = resolve;
          } else {
            resolve({ deferred: false, kind: 'set-model', intent: null });
          }
        }),
    );
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({ onSwitchModel, onRetryInputError });

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.4 Mirror')?.click();
    });

    act(() => {
      resolveFirst?.({ deferred: false, kind: 'set-model', intent: null });
    });
    await flushMicrotasks();

    expect(onSwitchModel).toHaveBeenCalledTimes(2);
    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findSwitchPill()).not.toBeNull();

    renderView({
      thread: makeThread({ executorOnline: false }),
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    renderView({
      thread: makeThread({ executorOnline: true, model: 'gpt-5.3-codex' }),
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findPlainRetryButton()).not.toBeNull();
  });

  it('does not auto-retry when an external modelSwitchIntent loads while the armed picker is open', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({ onSwitchModel, onRetryInputError });

    act(() => {
      findSwitchPill()?.click();
    });
    expect(findModelPopover()).not.toBeNull();

    renderView({
      modelSwitchIntent: {
        targetAgentKind: 'claude-code',
        model: 'claude-sonnet-4-5',
        providerId: 'anthropic',
      },
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findModelPopover()).not.toBeNull();
    expect(findPlainRetryButton()).not.toBeNull();
  });

  it('cancels auto-retry when a queued final model switch fails after an earlier switch succeeded', async () => {
    let resolveFirst: ((res: SwitchThreadModelResult) => void) | null = null;
    let callCount = 0;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve, reject) => {
          callCount += 1;
          if (callCount === 1) {
            resolveFirst = resolve;
          } else {
            reject(new Error('model switch failed'));
          }
        }),
    );
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({ onSwitchModel, onRetryInputError });

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    act(() => {
      findModelOptionByText('Claude Sonnet 4.5')?.click();
    });

    act(() => {
      resolveFirst?.({ deferred: false, kind: 'set-model', intent: null });
    });
    await flushMicrotasks();

    expect(onSwitchModel).toHaveBeenCalledTimes(2);
    expect(onRetryInputError).not.toHaveBeenCalled();
  });

  it('disables plain Retry while a model switch is pending and marks Retry busy while retrying', async () => {
    let resolveSecondSwitch: ((res: SwitchThreadModelResult) => void) | null = null;
    let resolveRetry: (() => void) | null = null;
    let switchCall = 0;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve) => {
          switchCall += 1;
          if (switchCall === 2) {
            resolveSecondSwitch = resolve;
          } else {
            resolve({ deferred: false, kind: 'set-model', intent: null });
          }
        }),
    );
    const onRetryInputError = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRetry = resolve;
        }),
    );

    renderView({ onSwitchModel, onRetryInputError });

    act(() => {
      findModelTrigger()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();

    const retryBtn = findPlainRetryButton();
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.disabled).toBe(false);

    act(() => {
      findModelOptionByText('GPT-5.4')?.click();
    });

    expect(findPlainRetryButton()?.disabled).toBe(true);
    act(() => {
      findPlainRetryButton()?.click();
    });
    expect(onRetryInputError).not.toHaveBeenCalled();

    act(() => {
      resolveSecondSwitch?.({ deferred: false, kind: 'set-model', intent: null });
    });
    await flushMicrotasks();
    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();

    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();

    const unlockedRetry = findPlainRetryButton();
    expect(unlockedRetry?.disabled).toBe(false);
    act(() => {
      unlockedRetry?.click();
    });

    const busyRetry = findPlainRetryButton();
    expect(busyRetry?.disabled).toBe(true);
    expect(busyRetry?.classList.contains('is-retrying')).toBe(true);
    expect(busyRetry?.getAttribute('aria-busy')).toBe('true');

    act(() => {
      resolveRetry?.();
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()?.classList.contains('is-retrying')).toBe(false);
  });

  it('distinguishes consecutive refusals without errorInstanceId via tailRecovery.id while preserving late errorPersistId', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      inputProjection: makeSafetyProjection({
        errorInstanceId: null,
        errorPersistId: null,
        tailRecovery: { id: 'tr-a', action: 'retry', targetClientId: 'rec-1' },
      }),
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findModelTrigger()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()).not.toBeNull();

    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      inputProjection: makeSafetyProjection({
        errorInstanceId: null,
        errorPersistId: 'msg-a',
        tailRecovery: { id: 'tr-a', action: 'retry', targetClientId: 'rec-1' },
      }),
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()).not.toBeNull();

    renderView({
      thread: makeThread({ model: 'gpt-5.3-codex' }),
      inputProjection: makeSafetyProjection({
        errorInstanceId: null,
        errorPersistId: null,
        tailRecovery: { id: 'tr-b', action: 'retry', targetClientId: 'rec-2' },
      }),
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('disarms auto-retry when a replacement refusal changes recoveryClientId while the armed picker is open', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      inputProjection: makeSafetyProjection({
        errorInstanceId: null,
        errorPersistId: null,
        tailRecovery: null,
        recoveryClientId: undefined,
      }),
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findSwitchPill()?.click();
    });
    expect(findModelPopover()).not.toBeNull();

    renderView({
      inputProjection: makeSafetyProjection({
        errorInstanceId: null,
        errorPersistId: null,
        tailRecovery: null,
        recoveryClientId: 'rec-replacement',
      }),
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findPlainRetryButton()).not.toBeNull();
  });

  it('still auto-retries when the user double-clicks the same alternative model and the second switch returns noop', async () => {
    let resolveFirst: ((res: SwitchThreadModelResult) => void) | null = null;
    let callCount = 0;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve) => {
          callCount += 1;
          if (callCount === 1) {
            resolveFirst = resolve;
          } else {
            resolve({ deferred: false, kind: 'noop', intent: null });
          }
        }),
    );
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({ onSwitchModel, onRetryInputError });

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });

    act(() => {
      resolveFirst?.({ deferred: false, kind: 'set-model', intent: null });
    });
    await flushMicrotasks();

    expect(onSwitchModel).toHaveBeenCalledTimes(2);
    expect(onRetryInputError).toHaveBeenCalledTimes(1);
    expect(onRetryInputError).toHaveBeenCalledWith('rec-1', 'tr-1');
    expect(findModelPopover()).toBeNull();
  });

  it('retains the refused canonical model across thread navigation without retaining pending auto-retry', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);
    const refusalProjection = makeSafetyProjection({ errorInstanceId: 'inst-nav' });

    renderView({
      thread: makeThread({ id: 'dev-1::s-1', sessionId: 's-1', model: 'gpt-5.4' }),
      inputProjection: refusalProjection,
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findModelTrigger()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()).not.toBeNull();

    renderView({
      thread: makeThread({ id: 'dev-1::s-2', sessionId: 's-2', model: 'gpt-5.4' }),
      inputProjection: { pendingQueue: [], queuePaused: false, error: null, errorRetryText: null },
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    renderView({
      thread: makeThread({ id: 'dev-1::s-1', sessionId: 's-1', model: 'gpt-5.3-codex' }),
      inputProjection: refusalProjection,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(findSwitchPill()).toBeNull();
    expect(findPlainRetryButton()).not.toBeNull();

    const gpt54Option = findModelOptionByText('GPT-5.4');
    if (!gpt54Option) {
      act(() => {
        findModelTrigger()?.click();
      });
    }
    const reopenedGpt54 = findModelOptionByText('GPT-5.4');
    expect(reopenedGpt54).not.toBeNull();
    act(() => {
      reopenedGpt54?.click();
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('hides Switch model & retry when the catalog only contains aliases of the refused model or offline models', async () => {
    const onRetryInputError = vi.fn(async () => undefined);
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        agents: [{ id: 'codex', name: 'Codex' }],
        providers: [
          {
            id: 'openai',
            name: 'OpenAI',
            connected: true,
            agents: ['codex'],
            routing: { codex: { wireProtocol: 'openai-responses' } },
            models: {
              codex: [{ id: 'gpt-5.4', name: 'GPT-5.4', group: 'gpt', efforts: [] }],
            },
          },
          {
            id: 'openai-alt',
            name: 'OpenAI Mirror',
            connected: true,
            agents: ['codex'],
            routing: { codex: { wireProtocol: 'openai-responses' } },
            models: {
              codex: [{ id: 'codex/gpt-5.4', name: 'GPT-5.4 Mirror', group: 'gpt-budget', efforts: [] }],
            },
          },
        ],
        workdirs: ['/work/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);

    renderView({
      thread: makeThread({ id: 'dev-alias-only::s-1', executorId: 'dev-alias-only', sessionId: 's-1', model: 'gpt-5.4' }),
      onSwitchModel: vi.fn(async () => ({ deferred: false, kind: 'set-model' as const, intent: null })),
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(findSwitchPill()).toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('preserves remembered refused model across transient null inputProjection on return navigation', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);
    const refusalProjection = makeSafetyProjection({ errorInstanceId: 'inst-transient-nav' });

    renderView({
      thread: makeThread({ id: 'dev-1::s-1', sessionId: 's-1', model: 'gpt-5.4' }),
      inputProjection: refusalProjection,
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findModelTrigger()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()).not.toBeNull();

    renderView({
      thread: makeThread({ id: 'dev-1::s-2', sessionId: 's-2', model: 'gpt-5.4' }),
      inputProjection: { pendingQueue: [], queuePaused: false, error: null, errorRetryText: null },
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    renderView({
      thread: makeThread({ id: 'dev-1::s-1', sessionId: 's-1', model: 'gpt-5.3-codex' }),
      inputProjection: null,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    renderView({
      thread: makeThread({ id: 'dev-1::s-1', sessionId: 's-1', model: 'gpt-5.3-codex' }),
      inputProjection: refusalProjection,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(findSwitchPill()).toBeNull();
    expect(findPlainRetryButton()).not.toBeNull();

    const gpt54Option = findModelOptionByText('GPT-5.4');
    if (!gpt54Option) {
      act(() => {
        findModelTrigger()?.click();
      });
    }
    const reopenedGpt54 = findModelOptionByText('GPT-5.4');
    expect(reopenedGpt54).not.toBeNull();
    act(() => {
      reopenedGpt54?.click();
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('disarms pending auto-retry on transient null inputProjection without wiping the episode', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);
    const refusalProjection = makeSafetyProjection({ errorInstanceId: 'inst-transient-armed' });

    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      inputProjection: refusalProjection,
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findSwitchPill()?.click();
    });
    expect(findModelPopover()).not.toBeNull();

    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      inputProjection: null,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    renderView({
      thread: makeThread({ model: 'gpt-5.3-codex' }),
      inputProjection: refusalProjection,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findSwitchPill()).toBeNull();
    expect(findPlainRetryButton()).not.toBeNull();

    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findPlainRetryButton()).not.toBeNull();
  });

  it('clears the remembered episode once a non-null inputProjection confirms error is null after transient null', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);
    const refusalProjection = makeSafetyProjection({ errorInstanceId: 'inst-clear-after-null' });

    renderView({
      thread: makeThread({ id: 'dev-1::s-1', sessionId: 's-1', model: 'gpt-5.4' }),
      inputProjection: refusalProjection,
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findModelTrigger()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()).not.toBeNull();

    renderView({
      thread: makeThread({ id: 'dev-1::s-1', sessionId: 's-1', model: 'gpt-5.3-codex' }),
      inputProjection: null,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    renderView({
      thread: makeThread({ id: 'dev-1::s-1', sessionId: 's-1', model: 'gpt-5.3-codex' }),
      inputProjection: { pendingQueue: [], queuePaused: false, error: null, errorRetryText: null },
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    renderView({
      thread: makeThread({ id: 'dev-1::s-1', sessionId: 's-1', model: 'gpt-5.3-codex' }),
      inputProjection: refusalProjection,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('re-locks Retry when host restores the refused model while navigated away on another thread', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);
    const refusalProjection = makeSafetyProjection({ errorInstanceId: 'inst-host-restored' });

    renderView({
      thread: makeThread({ id: 'dev-1::s-1', sessionId: 's-1', model: 'gpt-5.4' }),
      inputProjection: refusalProjection,
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findModelTrigger()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();

    renderView({
      thread: makeThread({ id: 'dev-1::s-1', sessionId: 's-1', model: 'gpt-5.3-codex' }),
      inputProjection: refusalProjection,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()).not.toBeNull();

    renderView({
      thread: makeThread({ id: 'dev-1::s-2', sessionId: 's-2', model: 'gpt-5.4' }),
      inputProjection: { pendingQueue: [], queuePaused: false, error: null, errorRetryText: null },
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    renderView({
      thread: makeThread({ id: 'dev-1::s-1', sessionId: 's-1', model: 'gpt-5.4' }),
      inputProjection: refusalProjection,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('disarms pending auto-retry synchronously when Dismiss is clicked while a model switch is in flight', async () => {
    let resolveSwitch: ((res: SwitchThreadModelResult) => void) | null = null;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const onRetryInputError = vi.fn(async () => undefined);
    const onClearInputError = vi.fn(() => new Promise<void>(() => undefined));

    renderView({ onSwitchModel, onRetryInputError, onClearInputError });

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });

    const dismissBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${en['thread.inputDismiss']}"]`,
    );
    expect(dismissBtn).not.toBeNull();
    act(() => {
      dismissBtn?.click();
    });
    expect(onClearInputError).toHaveBeenCalledTimes(1);

    act(() => {
      resolveSwitch?.({ deferred: false, kind: 'set-model', intent: null });
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
  });

  it('tracks in-flight manual retries independently per thread across navigation', async () => {
    let resolveRetryA: (() => void) | null = null;
    let resolveRetryB: (() => void) | null = null;
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(
      (confirmedId: string | null) =>
        new Promise<void>((resolve) => {
          if (confirmedId === 'rec-a') resolveRetryA = resolve;
          else resolveRetryB = resolve;
        }),
    );
    const threadA = makeThread({ id: 'dev-1::s-a', sessionId: 's-a', model: 'gpt-5.4' });
    const threadB = makeThread({ id: 'dev-1::s-b', sessionId: 's-b', model: 'gpt-5.4' });
    const projA = makeSafetyProjection({
      errorInstanceId: 'inst-a',
      recoveryClientId: 'rec-a',
      tailRecovery: { id: 'tr-a', action: 'retry', targetClientId: 'rec-a' },
    });
    const projB = makeSafetyProjection({
      errorInstanceId: 'inst-b',
      recoveryClientId: 'rec-b',
      tailRecovery: { id: 'tr-b', action: 'retry', targetClientId: 'rec-b' },
    });

    renderView({ thread: threadA, inputProjection: projA, onSwitchModel, onRetryInputError });
    act(() => {
      findModelTrigger()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();
    act(() => {
      findPlainRetryButton()?.click();
    });
    expect(findPlainRetryButton()?.disabled).toBe(true);
    expect(findPlainRetryButton()?.classList.contains('is-retrying')).toBe(true);

    renderView({ thread: threadB, inputProjection: projB, onSwitchModel, onRetryInputError });
    await flushMicrotasks();
    act(() => {
      findModelTrigger()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()?.disabled).toBe(false);
    act(() => {
      findPlainRetryButton()?.click();
    });
    expect(findPlainRetryButton()?.disabled).toBe(true);

    renderView({
      thread: { ...threadA, model: 'gpt-5.3-codex' },
      inputProjection: projA,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()?.disabled).toBe(true);
    expect(findPlainRetryButton()?.classList.contains('is-retrying')).toBe(true);

    act(() => {
      resolveRetryB?.();
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()?.disabled).toBe(true);

    act(() => {
      resolveRetryA?.();
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()?.disabled).toBe(false);
    expect(findPlainRetryButton()?.classList.contains('is-retrying')).toBe(false);
  });

  it('rejects stale switch results and does not auto-retry when hostPatchedDuringSwitch already restored the refused model', async () => {
    let resolveSwitch: ((res: SwitchThreadModelResult) => void) | null = null;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });

    renderView({
      thread: makeThread({ model: 'gpt-5.3-codex' }),
      onSwitchModel,
      onRetryInputError,
    });
    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      resolveSwitch?.({
        deferred: false,
        hostPatchedDuringSwitch: true,
        kind: 'set-model',
        intent: null,
      });
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('preserves refusal identity across transient busy states without losing the switched model', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);
    const refusalProjection = makeSafetyProjection({ errorInstanceId: 'inst-transient-busy' });

    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      inputProjection: refusalProjection,
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findModelTrigger()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()).not.toBeNull();

    renderView({
      thread: makeThread({ model: 'gpt-5.3-codex' }),
      inputProjection: refusalProjection,
      awaitingTurnStart: true,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();
    expect(findSwitchPill()).toBeNull();

    renderView({
      thread: makeThread({ model: 'gpt-5.3-codex' }),
      inputProjection: refusalProjection,
      awaitingTurnStart: false,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(findSwitchPill()).toBeNull();
    expect(findPlainRetryButton()).not.toBeNull();

    const gpt54Option = findModelOptionByText('GPT-5.4');
    if (!gpt54Option) {
      act(() => {
        findModelTrigger()?.click();
      });
    }
    const reopenedGpt54 = findModelOptionByText('GPT-5.4');
    expect(reopenedGpt54).not.toBeNull();
    act(() => {
      reopenedGpt54?.click();
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('auto-retries when host patch to the new model and switch success with authoritativeRoute arrive before React re-renders', async () => {
    let resolveSwitch: ((res: SwitchThreadModelResult) => void) | null = null;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });

    act(() => {
      resolveSwitch?.({
        deferred: false,
        hostPatchedDuringSwitch: true,
        authoritativeRoute: {
          model: 'gpt-5.3-codex',
          providerId: 'openai',
          agentDeviceId: null,
          agentKind: 'codex',
        },
        kind: 'set-model',
        intent: null,
      });
    });
    await flushMicrotasks();

    expect(onRetryInputError).toHaveBeenCalledTimes(1);
    expect(onRetryInputError).toHaveBeenCalledWith('rec-1', 'tr-1');
    expect(findModelPopover()).toBeNull();

    renderView({
      thread: makeThread({ model: 'gpt-5.3-codex' }),
      onSwitchModel,
      onRetryInputError,
    });
    expect(findPlainRetryButton()).not.toBeNull();

    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      onSwitchModel,
      onRetryInputError,
    });
    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('auto-retries when host patch setState to the new model and switch success without authoritativeRoute arrive in the same update', async () => {
    let resolveSwitch: ((res: SwitchThreadModelResult) => void) | null = null;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const onRetryInputError = vi.fn(async () => undefined);
    let setThreadState: React.Dispatch<React.SetStateAction<UnifiedThread>> | null = null;

    function StatefulHost() {
      const [thread, setThread] = React.useState(() => makeThread({ model: 'gpt-5.4' }));
      setThreadState = setThread;
      return (
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope="user-1"
            featureTabs={[]}
            activeTabId="chat"
            activeThread={thread}
            messages={NO_MESSAGES}
            streaming={EMPTY_STREAMING}
            pendingInteractions={NO_INTERACTIONS}
            inputProjection={makeSafetyProjection()}
            modelSwitchIntent={null}
            inTurn={false}
            awaitingTurnStart={false}
            loadingMessages={false}
            shortcuts={SHORTCUTS}
            onSelectTab={noop}
            onCloseTab={noop}
            onSwitchModel={onSwitchModel}
            onSend={noopAsync}
            onAbort={noopAsync}
            onRetryInputError={onRetryInputError}
            onClearInputError={noopAsync}
            onArchiveToggle={noopAsync}
            onResolveInteraction={noopAsync}
          />
        </I18nProvider>
      );
    }

    act(() => {
      root.render(<StatefulHost />);
    });

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });

    await act(async () => {
      setThreadState?.(makeThread({ model: 'gpt-5.3-codex' }));
      resolveSwitch?.({
        deferred: false,
        hostPatchedDuringSwitch: true,
        kind: 'set-model',
        intent: null,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onRetryInputError).toHaveBeenCalledTimes(1);
    expect(onRetryInputError).toHaveBeenCalledWith('rec-1', 'tr-1');
    expect(findModelPopover()).toBeNull();
  });

  it('rejects and disarms auto-retry when authoritativeRoute confirms host restored the refused model', async () => {
    let resolveSwitch: ((res: SwitchThreadModelResult) => void) | null = null;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });

    act(() => {
      resolveSwitch?.({
        deferred: false,
        hostPatchedDuringSwitch: true,
        authoritativeRoute: {
          model: 'gpt-5.4',
          providerId: 'openai',
          agentDeviceId: null,
          agentKind: 'codex',
        },
        kind: 'set-model',
        intent: null,
      });
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('hides Switch model & retry when legacy deepseek-v4-flash is refused on official DeepSeek and only preferred deepseek-flash exists', async () => {
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        agents: [{ id: 'codex', name: 'Codex' }],
        providers: [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            connected: true,
            agents: ['codex'],
            routing: {
              codex: {
                upstream: 'https://api.deepseek.com',
                wireProtocol: 'openai-chat',
              },
            },
            models: {
              codex: [
                {
                  id: 'deepseek-flash',
                  name: 'DeepSeek V4.1 Flash',
                  group: 'deepseek',
                  efforts: [],
                },
              ],
            },
          },
        ],
        workdirs: ['/work/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);

    renderView({
      thread: makeThread({
        id: 'dev-ds-only::s-ds-only',
        executorId: 'dev-ds-only',
        sessionId: 's-ds-only',
        agentKind: 'codex',
        providerId: 'deepseek',
        model: 'deepseek-v4-flash',
      }),
      onSwitchModel: vi.fn(async () => ({ deferred: false, kind: 'set-model' as const, intent: null })),
      onRetryInputError: vi.fn(async () => undefined),
    });
    await flushMicrotasks();

    expect(findSwitchPill()).toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('does not auto-retry or unlock when switching legacy deepseek-v4-flash to preferred deepseek-flash on official DeepSeek', async () => {
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        agents: [{ id: 'codex', name: 'Codex' }],
        providers: [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            connected: true,
            agents: ['codex'],
            routing: {
              codex: {
                upstream: 'https://api.deepseek.com',
                wireProtocol: 'openai-chat',
              },
            },
            models: {
              codex: [
                {
                  id: 'deepseek-flash',
                  name: 'DeepSeek V4.1 Flash',
                  group: 'deepseek',
                  efforts: [],
                },
                {
                  id: 'deepseek-v4-pro',
                  name: 'DeepSeek V4 Pro',
                  group: 'deepseek',
                  efforts: [],
                },
              ],
            },
          },
        ],
        workdirs: ['/work/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);

    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({
        id: 'dev-ds-switch::s-ds-switch',
        executorId: 'dev-ds-switch',
        sessionId: 's-ds-switch',
        agentKind: 'codex',
        providerId: 'deepseek',
        model: 'deepseek-v4-flash',
      }),
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('DeepSeek V4.1 Flash')?.click();
    });
    await flushMicrotasks();

    expect(onSwitchModel).toHaveBeenCalledWith(
      'dev-ds-switch::s-ds-switch',
      expect.objectContaining({ model: 'deepseek-flash', providerId: 'deepseek' }),
    );
    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findModelPopover()).not.toBeNull();
    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();

    act(() => {
      findModelOptionByText('DeepSeek V4 Pro')?.click();
    });
    await flushMicrotasks();

    expect(onRetryInputError).toHaveBeenCalledTimes(1);
    expect(onRetryInputError).toHaveBeenCalledWith('rec-1', 'tr-1');
    expect(findModelPopover()).toBeNull();
  });

  it('refines refused legacy deepseek-v4-flash when official DeepSeek catalog loads asynchronously without falsely unlocking Retry', async () => {
    const emptySnapshot = makeDeviceSnapshot(false);
    const loadedSnapshot = {
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        agents: [{ id: 'codex', name: 'Codex' }],
        providers: [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            connected: true,
            agents: ['codex'],
            routing: {
              codex: {
                upstream: 'https://api.deepseek.com',
                wireProtocol: 'openai-chat',
              },
            },
            models: {
              codex: [
                {
                  id: 'deepseek-flash',
                  name: 'DeepSeek V4.1 Flash',
                  group: 'deepseek',
                  efforts: [],
                },
              ],
            },
          },
        ],
        workdirs: ['/work/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>;

    const snapshotSpy = vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(emptySnapshot);
    const listeners = new Set<(ev: { type: string; data?: Record<string, unknown> }) => void>();
    vi.spyOn(api, 'subscribeEvents').mockImplementation((listener) => {
      const fn = listener as unknown as (ev: {
        type: string;
        data?: Record<string, unknown>;
      }) => void;
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    });

    const thread = makeThread({
      id: 'dev-ds-async::s-ds-async',
      executorId: 'dev-ds-async',
      sessionId: 's-ds-async',
      agentKind: 'codex',
      providerId: 'deepseek',
      model: 'deepseek-v4-flash',
    });

    renderView({
      thread,
      onSwitchModel: vi.fn(async () => ({ deferred: false, kind: 'set-model' as const, intent: null })),
      onRetryInputError: vi.fn(async () => undefined),
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()).toBeNull();
    expect(findSwitchPill()).toBeNull();

    snapshotSpy.mockReturnValue(loadedSnapshot);
    act(() => {
      for (const listener of listeners) {
        listener({
          type: 'device-config',
          data: { deviceId: 'dev-ds-async' },
        });
      }
    });
    await flushMicrotasks();

    act(() => {
      findModelTrigger()?.click();
    });
    expect(findModelOptionByText('DeepSeek V4.1 Flash')).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
    expect(findSwitchPill()).toBeNull();
  });

  it('keeps deepseek-v4-flash and deepseek-flash distinct on third-party proxy routes', async () => {
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        agents: [{ id: 'codex', name: 'Codex' }],
        providers: [
          {
            id: 'custom-proxy',
            name: 'Custom Proxy',
            connected: true,
            agents: ['codex'],
            routing: {
              codex: {
                upstream: 'https://proxy.example/v1',
                wireProtocol: 'openai-chat',
              },
            },
            models: {
              codex: [
                {
                  id: 'deepseek-v4-flash',
                  name: 'Proxy DeepSeek V4 Flash',
                  group: 'deepseek',
                  efforts: [],
                },
                {
                  id: 'deepseek-flash',
                  name: 'Proxy DeepSeek Flash',
                  group: 'deepseek',
                  efforts: [],
                },
              ],
            },
          },
        ],
        workdirs: ['/work/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);

    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({
        id: 'dev-proxy::s-proxy',
        executorId: 'dev-proxy',
        sessionId: 's-proxy',
        agentKind: 'codex',
        providerId: 'custom-proxy',
        model: 'deepseek-v4-flash',
      }),
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(findSwitchPill()).not.toBeNull();
    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('Proxy DeepSeek Flash')?.click();
    });
    await flushMicrotasks();

    expect(onRetryInputError).toHaveBeenCalledTimes(1);
    expect(onRetryInputError).toHaveBeenCalledWith('rec-1', 'tr-1');
  });

  it('rejects and disarms auto-retry when a deferred switch is superseded by a conflicting authoritativeRoute', async () => {
    let resolveSwitch: ((res: SwitchThreadModelResult) => void) | null = null;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('Claude Sonnet 4.5')?.click();
    });

    act(() => {
      resolveSwitch?.({
        deferred: true,
        hostPatchedDuringSwitch: true,
        authoritativeRoute: {
          model: 'gpt-5.4',
          providerId: 'openai',
          agentDeviceId: null,
          agentKind: 'codex',
        },
        kind: 'switch-agent',
        intent: {
          targetAgentKind: 'claude-code',
          model: 'claude-sonnet-4-5',
          providerId: 'anthropic',
        },
      });
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findSwitchPill()).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('disarms armed retry when closing the picker during a pending switch and reopening the ordinary model picker', async () => {
    let resolveFirst: ((res: SwitchThreadModelResult) => void) | null = null;
    let callCount = 0;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve) => {
          callCount += 1;
          if (callCount === 1) {
            resolveFirst = resolve;
          } else {
            resolve({ deferred: false, kind: 'set-model', intent: null });
          }
        }),
    );
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({ onSwitchModel, onRetryInputError });

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushMicrotasks();
    expect(findModelPopover()).toBeNull();

    act(() => {
      findModelTrigger()?.click();
    });
    await flushMicrotasks();
    expect(findModelPopover()).not.toBeNull();

    act(() => {
      findModelOptionByText('Claude Sonnet 4.5')?.click();
    });
    act(() => {
      resolveFirst?.({ deferred: false, kind: 'set-model', intent: null });
    });
    await flushMicrotasks();

    expect(onSwitchModel).toHaveBeenCalledTimes(2);
    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findPlainRetryButton()).not.toBeNull();
  });

  it('preserves switched model and armed retry when host publishes a late errorInstanceId for the same tailRecovery', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);
    const initialProjection = makeSafetyProjection({
      errorInstanceId: null,
      errorPersistId: null,
      recoveryClientId: 'rec-late',
      tailRecovery: { id: 'tr-late', action: 'retry', targetClientId: 'rec-late' },
    });
    const persistedProjection = makeSafetyProjection({
      errorInstanceId: 'inst-late-1',
      errorPersistId: 'msg-err-late-1',
      recoveryClientId: 'rec-late',
      tailRecovery: { id: 'tr-late', action: 'retry', targetClientId: 'rec-late' },
    });

    renderView({
      thread: makeThread({ id: 'dev-1::s-late-manual', sessionId: 's-late-manual', model: 'gpt-5.4' }),
      inputProjection: initialProjection,
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findModelTrigger()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()).not.toBeNull();

    renderView({
      thread: makeThread({
        id: 'dev-1::s-late-manual',
        sessionId: 's-late-manual',
        model: 'gpt-5.3-codex',
      }),
      inputProjection: persistedProjection,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()).not.toBeNull();
    expect(findSwitchPill()).toBeNull();

    renderView({
      thread: makeThread({ id: 'dev-1::s-late-armed', sessionId: 's-late-armed', model: 'gpt-5.4' }),
      inputProjection: initialProjection,
      onSwitchModel,
      onRetryInputError,
    });
    act(() => {
      findSwitchPill()?.click();
    });
    expect(findModelPopover()).not.toBeNull();

    renderView({
      thread: makeThread({ id: 'dev-1::s-late-armed', sessionId: 's-late-armed', model: 'gpt-5.4' }),
      inputProjection: persistedProjection,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();

    expect(onRetryInputError).toHaveBeenCalledTimes(1);
    expect(onRetryInputError).toHaveBeenCalledWith('rec-late', 'tr-late');
  });

  it('refines the refused route when providerId hydrates later on unchanged deepseek-v4-flash without unlocking Retry', async () => {
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        agents: [{ id: 'codex', name: 'Codex' }],
        providers: [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            connected: true,
            agents: ['codex'],
            routing: {
              codex: {
                upstream: 'https://api.deepseek.com',
                wireProtocol: 'openai-chat',
              },
            },
            models: {
              codex: [
                {
                  id: 'deepseek-flash',
                  name: 'DeepSeek V4.1 Flash',
                  group: 'deepseek',
                  efforts: [],
                },
              ],
            },
          },
        ],
        workdirs: ['/work/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);

    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({
        id: 'dev-ds-hydrate::s-ds-hydrate',
        executorId: 'dev-ds-hydrate',
        sessionId: 's-ds-hydrate',
        agentKind: null,
        providerId: null,
        model: 'deepseek-v4-flash',
      }),
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()).toBeNull();

    renderView({
      thread: makeThread({
        id: 'dev-ds-hydrate::s-ds-hydrate',
        executorId: 'dev-ds-hydrate',
        sessionId: 's-ds-hydrate',
        agentKind: 'codex',
        providerId: 'deepseek',
        model: 'deepseek-v4-flash',
      }),
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(findPlainRetryButton()).toBeNull();
    expect(findSwitchPill()).toBeNull();
  });

  it('disarms auto-retry when authoritativeRoute matches model id but differs on device or provider', async () => {
    let resolveSwitch: ((res: SwitchThreadModelResult) => void) | null = null;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });

    act(() => {
      resolveSwitch?.({
        deferred: false,
        hostPatchedDuringSwitch: true,
        authoritativeRoute: {
          model: 'gpt-5.3-codex',
          providerId: 'openai',
          agentDeviceId: 'dev-remote',
          agentKind: 'codex',
        },
        kind: 'set-model',
        intent: null,
      });
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
  });

  it('does not record an in-flight switch destination as the refused model when activeThread.model started null', async () => {
    let resolveSwitch: ((res: SwitchThreadModelResult) => void) | null = null;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({ model: null }),
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });

    renderView({
      thread: makeThread({ model: 'gpt-5.3-codex' }),
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      resolveSwitch?.({
        deferred: false,
        hostPatchedDuringSwitch: true,
        authoritativeRoute: {
          model: 'gpt-5.3-codex',
          providerId: 'openai',
          agentDeviceId: null,
          agentKind: 'codex',
        },
        kind: 'set-model',
        intent: null,
      });
    });
    await flushMicrotasks();

    expect(onRetryInputError).toHaveBeenCalledTimes(1);
    expect(onRetryInputError).toHaveBeenCalledWith('rec-1', 'tr-1');
  });

  it('preserves verified official DeepSeek alias identity when the thread becomes covered mid-switch', async () => {
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        agents: [{ id: 'codex', name: 'Codex' }],
        providers: [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            connected: true,
            agents: ['codex'],
            routing: {
              codex: {
                upstream: 'https://api.deepseek.com',
                wireProtocol: 'openai-chat',
              },
            },
            models: {
              codex: [
                {
                  id: 'deepseek-flash',
                  name: 'DeepSeek V4.1 Flash',
                  group: 'deepseek',
                  efforts: [],
                },
                {
                  id: 'deepseek-v4-pro',
                  name: 'DeepSeek V4 Pro',
                  group: 'deepseek',
                  efforts: [],
                },
              ],
            },
          },
        ],
        workdirs: ['/work/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);

    let resolveSwitch: ((res: SwitchThreadModelResult) => void) | null = null;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const onRetryInputError = vi.fn(async () => undefined);
    const thread = makeThread({
      id: 'dev-ds-cover::s-ds-cover',
      executorId: 'dev-ds-cover',
      sessionId: 's-ds-cover',
      agentKind: 'codex',
      providerId: 'deepseek',
      model: 'deepseek-v4-flash',
    });

    renderView({
      thread,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('DeepSeek V4.1 Flash')?.click();
    });

    renderView({
      thread,
      covered: true,
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      resolveSwitch?.({ deferred: false, kind: 'set-model', intent: null });
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();

    renderView({
      thread,
      covered: false,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findPlainRetryButton()).toBeNull();
    expect(findSwitchPill()).not.toBeNull();
  });

  it('keeps plain Retry locked when a remote official DeepSeek share goes offline while the local catalog remains non-empty', async () => {
    const localProviders = [
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        routing: { codex: { wireProtocol: 'openai-responses' } },
        models: {
          codex: [{ id: 'gpt-5.4', name: 'GPT-5.4', group: 'gpt', efforts: [] }],
        },
      },
    ];
    const remoteOnlineSnapshot = {
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        deviceId: 'dev-local-remote-test',
        agents: [{ id: 'codex', name: 'Codex' }],
        providers: localProviders,
        remoteCatalogs: [
          {
            deviceId: 'dev-remote-ds',
            deviceName: 'Remote DeepSeek Share',
            isShare: true,
            offline: false,
            agents: [{ id: 'codex', name: 'Codex' }],
            providers: [
              {
                id: 'deepseek',
                name: 'DeepSeek',
                connected: true,
                remoteInvocationEnabled: true,
                agents: ['codex'],
                routing: {
                  codex: {
                    upstream: 'https://api.deepseek.com',
                    wireProtocol: 'openai-chat',
                  },
                },
                models: {
                  codex: [
                    {
                      id: 'deepseek-flash',
                      name: 'DeepSeek V4.1 Flash',
                      group: 'deepseek',
                      efforts: [],
                    },
                  ],
                },
              },
            ],
          },
        ],
        workdirs: ['/work/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>;
    const remoteOfflineSnapshot = {
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        deviceId: 'dev-local-remote-test',
        agents: [{ id: 'codex', name: 'Codex' }],
        providers: localProviders,
        remoteCatalogs: [
          {
            deviceId: 'dev-remote-ds',
            deviceName: 'Remote DeepSeek Share',
            isShare: true,
            offline: true,
            agents: [{ id: 'codex', name: 'Codex' }],
            providers: [],
          },
        ],
        workdirs: ['/work/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>;

    const snapshotSpy = vi
      .spyOn(api, 'getDeviceConfigSnapshot')
      .mockReturnValue(remoteOnlineSnapshot);
    const listeners = new Set<(ev: { type: string; data?: Record<string, unknown> }) => void>();
    vi.spyOn(api, 'subscribeEvents').mockImplementation((listener) => {
      const fn = listener as unknown as (ev: {
        type: string;
        data?: Record<string, unknown>;
      }) => void;
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    });

    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);
    const thread = makeThread({
      id: 'dev-local-remote-test::s-remote-ds',
      executorId: 'dev-local-remote-test',
      sessionId: 's-remote-ds',
      agentKind: 'codex',
      providerId: 'deepseek',
      agentDeviceId: 'dev-remote-ds',
      model: 'deepseek-v4-flash',
    });

    renderView({
      thread,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(findPlainRetryButton()).toBeNull();
    expect(findSwitchPill()).not.toBeNull();

    act(() => {
      findSwitchPill()?.click();
    });
    expect(findModelOptionByText('DeepSeek V4.1 Flash')).not.toBeNull();

    snapshotSpy.mockReturnValue(remoteOfflineSnapshot);
    act(() => {
      for (const listener of listeners) {
        listener({
          type: 'device-config',
          data: { deviceId: 'dev-local-remote-test' },
        });
      }
    });
    await flushMicrotasks();

    expect(findModelOptionByText('DeepSeek V4.1 Flash')).toBeNull();
    expect(findModelOptionByText('GPT-5.4')).not.toBeNull();
    expect(findPlainRetryButton()).toBeNull();
    expect(findSwitchPill()).not.toBeNull();

    snapshotSpy.mockReturnValue(remoteOnlineSnapshot);
    act(() => {
      for (const listener of listeners) {
        listener({
          type: 'device-config',
          data: { deviceId: 'dev-local-remote-test' },
        });
      }
    });
    await flushMicrotasks();

    const remoteFlashOption = findModelOptionByText('DeepSeek V4.1 Flash');
    expect(remoteFlashOption).not.toBeNull();
    act(() => {
      remoteFlashOption?.click();
    });
    await flushMicrotasks();
    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findPlainRetryButton()).toBeNull();
  });

  it('cancels auto-retry when a conflicting host modelSwitchIntent arrives in the same update as a matching authoritativeRoute', async () => {
    let resolveSwitch: ((res: SwitchThreadModelResult) => void) | null = null;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const onRetryInputError = vi.fn(async () => undefined);
    let setIntentState: React.Dispatch<React.SetStateAction<ThreadModelSwitchIntent | null>> | null =
      null;

    function StatefulHost() {
      const [intent, setIntent] = React.useState<ThreadModelSwitchIntent | null>(null);
      setIntentState = setIntent;
      return (
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope="user-1"
            featureTabs={[]}
            activeTabId="chat"
            activeThread={makeThread({ model: 'gpt-5.4' })}
            messages={NO_MESSAGES}
            streaming={EMPTY_STREAMING}
            pendingInteractions={NO_INTERACTIONS}
            inputProjection={makeSafetyProjection()}
            modelSwitchIntent={intent}
            inTurn={false}
            awaitingTurnStart={false}
            loadingMessages={false}
            shortcuts={SHORTCUTS}
            onSelectTab={noop}
            onCloseTab={noop}
            onSwitchModel={onSwitchModel}
            onSend={noopAsync}
            onAbort={noopAsync}
            onRetryInputError={onRetryInputError}
            onClearInputError={noopAsync}
            onArchiveToggle={noopAsync}
            onResolveInteraction={noopAsync}
          />
        </I18nProvider>
      );
    }

    act(() => {
      root.render(<StatefulHost />);
    });

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });

    await act(async () => {
      resolveSwitch?.({
        deferred: false,
        hostPatchedDuringSwitch: true,
        authoritativeRoute: {
          model: 'gpt-5.3-codex',
          providerId: 'openai',
          agentDeviceId: null,
          agentKind: 'codex',
        },
        kind: 'set-model',
        intent: null,
      });
      setIntentState?.({
        targetAgentKind: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findPlainRetryButton()).toBeNull();
    expect(findSwitchPill()).not.toBeNull();
  });

  it('preserves established local execution device when moving between local official DeepSeek and a remote proxy sharing providerId', async () => {
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        deviceId: 'dev-local-ds',
        agents: [{ id: 'codex', name: 'Codex' }],
        providers: [
          {
            id: 'deepseek',
            name: 'DeepSeek Official',
            connected: true,
            agents: ['codex'],
            routing: {
              codex: {
                upstream: 'https://api.deepseek.com',
                wireProtocol: 'openai-chat',
              },
            },
            models: {
              codex: [
                {
                  id: 'deepseek-flash',
                  name: 'Local DeepSeek V4.1 Flash',
                  group: 'deepseek',
                  efforts: [],
                },
              ],
            },
          },
        ],
        remoteCatalogs: [
          {
            deviceId: 'dev-remote-proxy',
            deviceName: 'Remote Proxy',
            isShare: true,
            offline: false,
            agents: [{ id: 'codex', name: 'Codex' }],
            providers: [
              {
                id: 'deepseek',
                name: 'Remote DeepSeek Proxy',
                connected: true,
                remoteInvocationEnabled: true,
                agents: ['codex'],
                routing: {
                  codex: {
                    upstream: 'https://proxy.example/v1',
                    wireProtocol: 'openai-chat',
                  },
                },
                models: {
                  codex: [
                    {
                      id: 'deepseek-v4-flash',
                      name: 'Remote Proxy DeepSeek V4 Flash',
                      group: 'deepseek',
                      efforts: [],
                    },
                  ],
                },
              },
            ],
          },
        ],
        workdirs: ['/work/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);

    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);
    const localThread = makeThread({
      id: 'dev-local-ds::s-local-vs-proxy',
      executorId: 'dev-local-ds',
      sessionId: 's-local-vs-proxy',
      agentKind: 'codex',
      providerId: 'deepseek',
      agentDeviceId: null,
      model: 'deepseek-v4-flash',
    });

    renderView({
      thread: localThread,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()).toBeNull();
    expect(findSwitchPill()).not.toBeNull();

    renderView({
      thread: { ...localThread, agentDeviceId: 'dev-remote-proxy' },
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    renderView({
      thread: localThread,
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(findPlainRetryButton()).toBeNull();
    expect(findSwitchPill()).not.toBeNull();
  });

  it('disarms armed auto-retry when an identity-less refusal projection is replaced by a different request while the picker is open', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      inputProjection: makeSafetyProjection({
        errorInstanceId: null,
        errorPersistId: null,
        recoveryClientId: null,
        tailRecovery: undefined,
        errorRetryText: 'Original prompt',
      }),
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findSwitchPill()?.click();
    });
    expect(findModelPopover()).not.toBeNull();

    renderView({
      inputProjection: makeSafetyProjection({
        errorInstanceId: null,
        errorPersistId: null,
        recoveryClientId: null,
        tailRecovery: undefined,
        errorRetryText: 'Replacement prompt from another client',
      }),
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
    expect(findPlainRetryButton()).not.toBeNull();
  });

  it('disarms unverified hostPatchedDuringSwitch when the rendered fallback matches model id on a different provider', async () => {
    let resolveSwitch: ((res: SwitchThreadModelResult) => void) | null = null;
    const onSwitchModel = vi.fn(
      () =>
        new Promise<SwitchThreadModelResult>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({ model: 'gpt-5.4', providerId: 'openai' }),
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findSwitchPill()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });

    renderView({
      thread: makeThread({ model: 'gpt-5.3-codex', providerId: 'openai-alt' }),
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      resolveSwitch?.({
        deferred: false,
        hostPatchedDuringSwitch: true,
        kind: 'set-model',
        intent: null,
      });
    });
    await flushMicrotasks();

    expect(onRetryInputError).not.toHaveBeenCalled();
  });

  it('resets an identity-less refusal episode and re-locks Retry when a subsequent refusal has different errorRetryText', async () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({ model: 'gpt-5.4' }),
      inputProjection: makeSafetyProjection({
        errorInstanceId: null,
        errorPersistId: null,
        recoveryClientId: null,
        tailRecovery: undefined,
        errorRetryText: 'First prompt',
      }),
      onSwitchModel,
      onRetryInputError,
    });

    act(() => {
      findModelTrigger()?.click();
    });
    act(() => {
      findModelOptionByText('GPT-5.3 Codex')?.click();
    });
    await flushMicrotasks();
    expect(findPlainRetryButton()).not.toBeNull();

    renderView({
      thread: makeThread({ model: 'gpt-5.3-codex' }),
      inputProjection: makeSafetyProjection({
        errorInstanceId: null,
        errorPersistId: null,
        recoveryClientId: null,
        tailRecovery: undefined,
        errorRetryText: 'Second prompt refused on new model',
      }),
      onSwitchModel,
      onRetryInputError,
    });
    await flushMicrotasks();

    expect(findPlainRetryButton()).toBeNull();
    expect(findSwitchPill()).not.toBeNull();
  });
});
