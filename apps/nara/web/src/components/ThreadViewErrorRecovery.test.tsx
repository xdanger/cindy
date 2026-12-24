// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ACP_MODEL_NOT_OFFERED_MESSAGE,
  formatUnavailableModelGroup,
} from '@cindy/maker-shared/error-redaction';
import { clearAccountCaches } from '../accountCacheReset';
import { api } from '../api';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../i18n';
import { en } from '../i18n/en';
import type { DeviceConfigSnapshot } from '../net/deviceConfig/types';
import { EMPTY_STREAMING } from '../streamingReconcile';
import type {
  RawMessage,
  SwitchThreadModelPayload,
  SwitchThreadModelResult,
  ThreadInputProjection,
  ThreadModelSwitchIntent,
  UnifiedThread,
} from '../types';
import { ThreadView } from './ThreadView';
import {
  hasAlternativeModelForError,
  normalizeAcpEngineIdentity,
} from './thread/errorModelRecovery';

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
    id: 'dev-1::s-err',
    sessionId: 's-err',
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: 'Error recovery thread',
    preview: null,
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'acp',
    model: 'premium',
    providerId: 'acp-plugin:demo:engine',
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

type SnapshotMode =
  | 'with-models'
  | 'empty'
  | 'offline-only'
  | 'only-current-codex'
  | 'same-engine-codex'
  | 'same-acp-plugin-other-model'
  | 'same-acp-plugin-variants'
  | 'remote-same-acp-plugin'
  | 'folded-duplicate-subscription'
  | 'acp-and-codex';

function makeDeviceSnapshot(mode: SnapshotMode = 'with-models'): DeviceConfigSnapshot {
  const codexModels =
    mode === 'only-current-codex' || mode === 'folded-duplicate-subscription'
      ? [
          {
            id: 'gpt-6.2-astra',
            name: 'GPT-6.2 Astra',
            group: 'gpt',
            efforts: ['high', 'persistent'],
            defaultEffort: 'high',
          },
        ]
      : [
          {
            id: 'gpt-6.2-astra',
            name: 'GPT-6.2 Astra',
            group: 'gpt',
            efforts: ['high', 'persistent'],
            defaultEffort: 'high',
          },
          {
            id: 'gpt-6.2-sol',
            name: 'GPT-6.2 Sol',
            group: 'gpt',
            efforts: ['medium'],
            defaultEffort: 'medium',
          },
        ];
  const providers =
    mode === 'with-models' ||
    mode === 'only-current-codex' ||
    mode === 'same-engine-codex' ||
    mode === 'folded-duplicate-subscription' ||
    mode === 'acp-and-codex'
      ? [
          {
            id: 'openai',
            name: 'OpenAI',
            connected: true,
            ...(mode === 'folded-duplicate-subscription'
              ? { subscriptionAccountKeys: ['openai:acct-1'] }
              : {}),
            agents: ['codex'],
            routing: { codex: { wireProtocol: 'openai-responses' } },
            models: { codex: codexModels },
          },
        ]
      : [];
  const pluginEngines =
    mode === 'same-acp-plugin-other-model'
      ? [
          {
            key: 'demo:engine',
            providerId: 'acp-plugin:demo:engine',
            name: 'Demo Engine',
            availability: { state: 'available' as const },
            models: [
              { id: 'premium', displayName: 'Premium', efforts: [] },
              { id: 'standard', displayName: 'Standard', efforts: [] },
            ],
            permissionModes: [],
            defaultPermissionMode: 'ask',
          },
        ]
      : mode === 'same-acp-plugin-variants'
        ? [
            {
              key: 'demo:engine~abcdefgh',
              providerId: 'acp-plugin:demo:engine~abcdefgh',
              name: 'Demo Engine Account',
              availability: { state: 'available' as const },
              models: [{ id: 'premium', displayName: 'Premium', efforts: [] }],
              permissionModes: [],
              defaultPermissionMode: 'ask',
            },
            {
              key: 'demo:engine@vendor',
              providerId: 'acp-plugin:demo:engine@vendor',
              name: 'Demo Engine Vendor',
              availability: { state: 'available' as const },
              models: [{ id: 'standard', displayName: 'Standard', efforts: [] }],
              permissionModes: [],
              defaultPermissionMode: 'ask',
            },
          ]
        : mode === 'remote-same-acp-plugin' || mode === 'acp-and-codex'
          ? [
              {
                key: 'demo:engine',
                providerId: 'acp-plugin:demo:engine',
                name: 'Demo Engine',
                availability: { state: 'available' as const },
                models: [{ id: 'premium', displayName: 'Premium', efforts: [] }],
                permissionModes: [],
                defaultPermissionMode: 'ask',
              },
            ]
          : [];
  const remoteCatalogs =
    mode === 'offline-only'
      ? [
          {
            deviceId: 'share:offline-1',
            deviceName: 'Offline Share',
            isShare: true,
            offline: true,
            providerLabel: 'Claude Max',
            providers: [],
            pluginEngines: [],
          },
        ]
      : mode === 'remote-same-acp-plugin'
        ? [
            {
              deviceId: 'dev-remote-2',
              deviceName: 'Linux Box',
              providers: [],
              pluginEngines: [
                {
                  key: 'demo:engine',
                  providerId: 'acp-plugin:demo:engine',
                  name: 'Demo Engine',
                  availability: { state: 'available' as const },
                  remoteUse: { supported: true, enabled: true },
                  models: [{ id: 'premium', displayName: 'Premium', efforts: [] }],
                  permissionModes: [],
                  defaultPermissionMode: 'ask',
                },
              ],
            },
          ]
        : mode === 'folded-duplicate-subscription'
          ? [
              {
                deviceId: 'dev-remote-2',
                deviceName: 'Linux Box',
                providers: [
                  {
                    id: 'openai',
                    name: 'OpenAI',
                    connected: true,
                    remoteInvocationEnabled: true,
                    subscriptionAccountKeys: ['openai:acct-1'],
                    agents: ['codex'],
                    routing: { codex: { wireProtocol: 'openai-responses' } },
                    models: { codex: codexModels },
                  },
                ],
                pluginEngines: [],
              },
            ]
          : [];
  return {
    deviceId: 'dev-1',
    primaryLoaded: true,
    coreReady: true,
    primaryLoading: false,
    workdirsLoading: false,
    remoteLoading: false,
    hasStalePrimary: false,
    remoteCatalogsFresh: true,
    hasStaleWorkdirs: false,
    hasStaleProjectAliases: false,
    meta: {
      agents: [{ id: 'codex', name: 'Codex' }],
      providers,
      pluginEngines,
      remoteCatalogs,
      workdirs: ['/work/cindy'],
    },
  };
}

const NO_INTERACTIONS: never[] = [];
const SHORTCUTS = { sendMessage: '⌘↩', closeTab: '⌘W' };
const noop = () => undefined;
const noopAsync = async () => undefined;

describe('ThreadView error localization and model-switch recovery', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    installJsdomPolyfills();
    localStorage.clear();
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    sessionStorage.clear();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(makeDeviceSnapshot('with-models'));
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
    clearAccountCaches();
    vi.restoreAllMocks();
  });

  function renderView(opts: {
    thread?: UnifiedThread;
    messages?: RawMessage[];
    inputProjection?: ThreadInputProjection | null;
    modelSwitchIntent?: ThreadModelSwitchIntent | null;
    inTurn?: boolean;
    onSwitchModel?: (
      threadId: string,
      payload: SwitchThreadModelPayload,
    ) => Promise<SwitchThreadModelResult>;
    onRetryInputError?: (
      confirmedRecoveryClientId: string | null,
      expectedTailRecoveryId?: string,
    ) => Promise<void>;
  }) {
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadView
            accountScope="user-1"
            featureTabs={[]}
            activeTabId="chat"
            activeThread={opts.thread ?? makeThread()}
            messages={opts.messages ?? []}
            streaming={EMPTY_STREAMING}
            pendingInteractions={NO_INTERACTIONS}
            inputProjection={opts.inputProjection ?? null}
            modelSwitchIntent={opts.modelSwitchIntent ?? null}
            inTurn={opts.inTurn ?? false}
            awaitingTurnStart={false}
            covered={false}
            loadingMessages={false}
            shortcuts={SHORTCUTS}
            onSelectTab={noop}
            onCloseTab={noop}
            onSwitchModel={opts.onSwitchModel}
            onSend={noopAsync}
            onAbort={noopAsync}
            onRetryInputError={opts.onRetryInputError}
            onClearInputError={noopAsync}
            onArchiveToggle={noopAsync}
            onResolveInteraction={noopAsync}
          />
        </I18nProvider>,
      );
    });
  }

  function findErrorPills(): HTMLButtonElement[] {
    return Array.from(container.querySelectorAll<HTMLButtonElement>('.nara-input-error-pill'));
  }

  function findRetryButton(): HTMLButtonElement | null {
    return container.querySelector<HTMLButtonElement>(
      `button[aria-label="${en['thread.inputRetry']}"]`,
    );
  }

  it('shows localized ACP model-not-offered error with Choose another model CTA while keeping Retry', () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);
    const projection: ThreadInputProjection = {
      pendingQueue: [{ clientId: 'cid-1', text: 'original prompt' }],
      queuePaused: true,
      turnInProgress: false,
      error: `LAZY_CREATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
      errorRetryText: 'original prompt',
      recoveryKind: 'queue-head',
      recoveryClientId: 'cid-1',
    };

    renderView({ inputProjection: projection, onSwitchModel, onRetryInputError });

    expect(container.querySelector('.nara-input-error-text')?.textContent).toBe(
      en['thread.error.acpModelNotOffered'],
    );
    const pills = findErrorPills();
    expect(pills).toHaveLength(1);
    expect(pills[0]?.textContent).toContain(en['thread.chooseAnotherModel']);
    expect(findRetryButton()).not.toBeNull();

    act(() => {
      pills[0]!.click();
    });
    expect(container.querySelector('.nara-model-popover')).not.toBeNull();
    expect(onRetryInputError).not.toHaveBeenCalled();

    act(() => {
      findRetryButton()!.click();
    });
    expect(onRetryInputError).toHaveBeenCalledOnce();
    expect(onRetryInputError).toHaveBeenCalledWith('cid-1', undefined);

    renderView({
      thread: makeThread({ executorOnline: false }),
      inputProjection: projection,
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(0);
    expect(findRetryButton()).toBeNull();

    renderView({
      thread: makeThread({ executorOnline: true }),
      inputProjection: projection,
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(1);
    expect(findRetryButton()).not.toBeNull();
  });

  it('marks the message a missing working folder stopped as not sent instead of queued', () => {
    const projection: ThreadInputProjection = {
      pendingQueue: [{ clientId: 'cid-1', text: 'original prompt' }],
      queuePaused: false,
      turnInProgress: false,
      error: 'WORKDIR_MISSING: working directory is missing for session s-err',
      errorRetryText: 'original prompt',
      recoveryKind: 'queue-head',
      recoveryClientId: 'cid-1',
    };
    const header = () => container.querySelector('.nara-input-queue-label')?.textContent;
    const marks = () =>
      [...container.querySelectorAll('.nara-input-queue-item')].map(
        (row) => row.querySelector('.nara-queue-blocked-mark')?.getAttribute('title') ?? null,
      );

    renderView({ inputProjection: projection });
    expect(container.querySelector('.nara-input-error-text')?.textContent).toBe(
      en['thread.error.workdirMissing'],
    );
    expect(header()).toBe(en['thread.unsentLabel']);
    expect(marks()).toEqual([en['thread.unsentLabel']]);

    renderView({
      inputProjection: {
        ...projection,
        pendingQueue: [...projection.pendingQueue, { clientId: 'cid-2', text: 'next' }],
      },
    });
    expect(header()).toBe('Queued (1)');
    expect(marks()).toEqual([en['thread.unsentLabel'], null]);

    renderView({ inputProjection: { ...projection, error: null } });
    expect(header()).toBe('Queued (1)');
    expect(marks()).toEqual([null]);
  });

  it('offers Choose another model for a Pi catalog miss at the queue head', () => {
    const onRetryInputError = vi.fn(async () => undefined);
    const projection: ThreadInputProjection = {
      pendingQueue: [{ clientId: 'cid-1', text: 'original prompt' }],
      queuePaused: false,
      turnInProgress: false,
      error: "LAZY_CREATE_FAILED: Model 'moonshot/kimi-k3' is unavailable in the current Pi catalog.",
      errorRetryText: 'original prompt',
      recoveryKind: 'queue-head',
      recoveryClientId: 'cid-1',
      tailRecovery: { id: 'tail-1', action: 'retry', targetClientId: 'cid-1' },
    };
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    renderView({
      thread: makeThread({ agentKind: 'pi', providerId: 'moonshot', model: 'moonshot/kimi-k3' }),
      inputProjection: projection,
      onSwitchModel,
      onRetryInputError,
    });
    expect(container.querySelector('.nara-input-error-text')?.textContent).toBe(
      'kimi-k3 is unavailable in Pi.',
    );
    const pills = findErrorPills();
    expect(pills.map((pill) => pill.textContent)).toEqual([en['thread.chooseAnotherModel']]);
    expect(findRetryButton()).not.toBeNull();
    act(() => {
      pills[0]!.click();
    });
    expect(container.querySelector('.nara-model-popover')).not.toBeNull();
    expect(onRetryInputError).not.toHaveBeenCalled();

    renderView({
      thread: makeThread({ agentKind: 'pi', providerId: 'moonshot', model: 'moonshot/kimi-k3' }),
      inputProjection: { ...projection, tailRecovery: null },
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(0);

    const piThread = makeThread({ agentKind: 'pi', providerId: 'moonshot', model: 'moonshot/kimi-k3' });
    const show = (
      thread: UnifiedThread,
      modelSwitchIntent: ThreadModelSwitchIntent | null = null,
      tailId = 'tail-1',
      failedModel = 'moonshot/kimi-k3',
    ) => {
      renderView({
        thread,
        inputProjection: {
          ...projection,
          error: `LAZY_CREATE_FAILED: Model '${failedModel}' is unavailable in the current Pi catalog.`,
          tailRecovery: { id: tailId, action: 'retry', targetClientId: 'cid-1' },
        },
        modelSwitchIntent,
        onSwitchModel,
        onRetryInputError,
      });
      return findErrorPills().length;
    };
    const intent: ThreadModelSwitchIntent = {
      targetAgentKind: 'codex',
      model: 'gpt-6.2-astra',
      providerId: 'openai',
      agentDeviceId: null,
      effort: 'high',
      fastMode: false,
    };
    expect(show(piThread)).toBe(1);
    expect(show(piThread, intent)).toBe(0);
    expect(findRetryButton()).not.toBeNull();
    expect(show(piThread, { ...intent, preparation: 'failed' })).toBe(1);
    const switched = makeThread({ agentKind: 'pi', providerId: 'moonshot', model: 'kimi-k2' });
    expect(show(switched)).toBe(0);
    expect(show({ ...switched, executorOnline: false })).toBe(0);
    expect(show(switched)).toBe(0);
    expect(show(switched, null, 'tail-2', 'kimi-k2')).toBe(1);

    act(() => root.unmount());
    root = createRoot(container);
    expect(show(switched)).toBe(0);
    const unset = makeThread({ agentKind: 'pi', providerId: null, model: 'moonshot/kimi-k3' });
    expect(show(unset, null, 'tail-3')).toBe(1);
    expect(show(piThread, null, 'tail-3')).toBe(0);

    act(() => root.unmount());
    root = createRoot(container);
    expect(show(piThread, null, 'tail-3')).toBe(0);

    const sameModelCodex = makeThread({
      agentKind: 'codex',
      providerId: 'moonshot',
      model: 'moonshot/kimi-k3',
    });
    expect(show(sameModelCodex, null, 'tail-4')).toBe(0);
    act(() => root.unmount());
    clearAccountCaches();
    root = createRoot(container);
    expect(show(sameModelCodex, null, 'tail-4')).toBe(0);

    expect(show(piThread, null, 'tail-3')).toBe(1);
  });

  it('renders localized MODEL_SELECTION_UNAVAILABLE reserve-floor error in the live error bar', () => {
    renderView({
      inputProjection: {
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: false,
        error: `[MODEL_SELECTION_UNAVAILABLE] ${formatUnavailableModelGroup('Daily', ['belowReserve'])}`,
        errorRetryText: null,
      },
    });

    const text = container.querySelector('.nara-input-error-text')?.textContent ?? '';
    expect(text).toContain('Daily');
    expect(text).toContain(en['thread.error.routeWhyBelowReserve']);
    expect(text).not.toContain('Route unavailable:');
    expect(text).not.toContain('belowReserve');
  });

  it('localizes TURN_PERMISSION_POLICY_UNSUPPORTED:agent:* in live banner, offers Choose another model, and hides dead Retry', () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);
    const projection: ThreadInputProjection = {
      pendingQueue: [],
      queuePaused: false,
      turnInProgress: false,
      error: 'raw backend unsupported policy text',
      errorReason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
      errorRetryText: 'original prompt',
    };

    renderView({ inputProjection: projection, onSwitchModel, onRetryInputError });

    expect(container.querySelector('.nara-input-error-text')?.textContent).toBe(
      en['thread.error.turnPolicyUnsupported'],
    );
    const pills = findErrorPills();
    expect(pills).toHaveLength(1);
    expect(pills[0]?.textContent).toContain(en['thread.chooseAnotherModel']);
    expect(findRetryButton()).toBeNull();

    act(() => {
      pills[0]!.click();
    });
    expect(container.querySelector('.nara-model-popover')).not.toBeNull();
    expect(onRetryInputError).not.toHaveBeenCalled();

    renderView({
      inputProjection: {
        ...projection,
        error: 'mode refused',
        errorReason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:mode:bypassPermissions',
      },
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(0);
    expect(findRetryButton()).not.toBeNull();

    const queuedPolicyProjection: ThreadInputProjection = {
      ...projection,
      recoveryClientId: 'cid-retry',
    };
    const secondEngineThread = makeThread({
      agentKind: 'acp',
      providerId: 'acp-plugin:other:engine',
      model: 'premium',
    });
    renderView({
      thread: makeThread(),
      inputProjection: queuedPolicyProjection,
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(1);
    renderView({
      thread: secondEngineThread,
      inputProjection: { ...queuedPolicyProjection, error: null, errorReason: null },
      onSwitchModel,
      onRetryInputError,
    });
    renderView({
      thread: secondEngineThread,
      inputProjection: queuedPolicyProjection,
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(1);
    expect(findRetryButton()).toBeNull();
  });

  it('offers Choose another model on a persisted tail turn-policy error row only when tail and idle', () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const tailError: RawMessage = {
      id: 'err-1',
      role: 'error',
      content: JSON.stringify({
        message: 'raw backend error',
        reason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
      }),
    };

    renderView({
      messages: [
        { id: 'u-1', role: 'user', content: 'hello' },
        tailError,
      ],
      onSwitchModel,
    });

    const row = container.querySelector('[data-transcript-key="err-1"]');
    expect(row?.textContent).toContain(en['thread.error.turnPolicyUnsupported']);
    const pill = row?.querySelector<HTMLButtonElement>('.nara-input-error-pill');
    expect(pill?.textContent).toContain(en['thread.chooseAnotherModel']);

    act(() => {
      pill!.click();
    });
    expect(container.querySelector('.nara-model-popover')).not.toBeNull();

    renderView({
      messages: [
        { id: 'u-1', role: 'user', content: 'hello' },
        tailError,
      ],
      inTurn: true,
      onSwitchModel,
    });
    expect(
      container.querySelector('[data-transcript-key="err-1"] .nara-input-error-pill'),
    ).toBeNull();

    renderView({
      messages: [
        { id: 'u-1', role: 'user', content: 'hello' },
        tailError,
        { id: 'u-2', role: 'user', content: 'newer message' },
      ],
      onSwitchModel,
    });
    expect(
      container.querySelector('[data-transcript-key="err-1"]')?.textContent,
    ).toBe(en['thread.error.turnPolicyUnsupported']);
    expect(
      container.querySelector('[data-transcript-key="err-1"] .nara-input-error-pill'),
    ).toBeNull();
  });

  it('suppresses historical tail turn-policy CTA while a newer live input error is active', () => {
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const tailError: RawMessage = {
      id: 'err-stale',
      role: 'error',
      content: JSON.stringify({
        message: 'raw backend error',
        reason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
      }),
    };

    renderView({
      messages: [
        { id: 'u-1', role: 'user', content: 'hello' },
        tailError,
      ],
      inputProjection: {
        pendingQueue: [{ clientId: 'cid-2', text: 'next prompt' }],
        queuePaused: true,
        turnInProgress: false,
        error: `LAZY_CREATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
        errorRetryText: 'next prompt',
        recoveryKind: 'queue-head',
        recoveryClientId: 'cid-2',
      },
      onSwitchModel,
    });

    expect(
      container.querySelector('[data-transcript-key="err-stale"] .nara-input-error-pill'),
    ).toBeNull();
    expect(findErrorPills()).toHaveLength(1);
    expect(container.querySelector('.nara-input-error-bar .nara-input-error-pill')?.textContent).toContain(
      en['thread.chooseAnotherModel'],
    );
  });

  it('hides Choose another model when the catalog only contains non-selectable offline placeholders', () => {
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(makeDeviceSnapshot('offline-only'));
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      inputProjection: {
        pendingQueue: [{ clientId: 'cid-1', text: 'original prompt' }],
        queuePaused: true,
        turnInProgress: false,
        error: `LAZY_CREATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
        errorRetryText: 'original prompt',
      },
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(0);
    expect(findRetryButton()).not.toBeNull();

    renderView({
      inputProjection: {
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: false,
        error: 'raw backend error',
        errorReason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
        errorRetryText: 'original prompt',
      },
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(0);
    expect(findRetryButton()).toBeNull();

    renderView({
      messages: [
        {
          id: 'err-offline',
          role: 'error',
          content: JSON.stringify({
            message: 'raw backend error',
            reason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
          }),
        },
      ],
      onSwitchModel,
    });
    expect(
      container.querySelector('[data-transcript-key="err-offline"] .nara-input-error-pill'),
    ).toBeNull();
  });

  it('hides Choose another model for ACP startup error when the catalog only contains the current route', () => {
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(
      makeDeviceSnapshot('only-current-codex'),
    );
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({
        agentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
      }),
      inputProjection: {
        pendingQueue: [{ clientId: 'cid-same', text: 'original' }],
        queuePaused: true,
        turnInProgress: false,
        error: `LAZY_CREATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
        errorRetryText: 'original',
      },
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(0);
    expect(findRetryButton()).not.toBeNull();
  });

  it('hides Choose another model for turn-policy errors when the catalog only has models on the same engine', () => {
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(
      makeDeviceSnapshot('same-engine-codex'),
    );
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({
        agentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
      }),
      inputProjection: {
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: false,
        error: 'raw backend error',
        errorReason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
        errorRetryText: 'original',
      },
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(0);
    expect(findRetryButton()).toBeNull();

    renderView({
      thread: makeThread({
        agentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
      }),
      messages: [
        {
          id: 'err-same-engine',
          role: 'error',
          content: JSON.stringify({
            message: 'raw backend error',
            reason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
          }),
        },
      ],
      onSwitchModel,
    });
    expect(
      container.querySelector('[data-transcript-key="err-same-engine"] .nara-input-error-pill'),
    ).toBeNull();
  });

  it('allows switching to another model on the same ACP plugin for ACP startup errors, but not for turn-policy errors', () => {
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(
      makeDeviceSnapshot('same-acp-plugin-other-model'),
    );
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({
        agentKind: 'acp',
        model: 'premium',
        providerId: 'acp-plugin:demo:engine',
      }),
      inputProjection: {
        pendingQueue: [{ clientId: 'cid-acp-2', text: 'retry me' }],
        queuePaused: true,
        turnInProgress: false,
        error: `LAZY_CREATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
        errorRetryText: 'retry me',
      },
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(1);
    expect(findRetryButton()).not.toBeNull();

    renderView({
      thread: makeThread({
        agentKind: 'acp',
        model: 'premium',
        providerId: 'acp-plugin:demo:engine',
      }),
      inputProjection: {
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: false,
        error: 'raw backend error',
        errorReason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
        errorRetryText: 'retry me',
      },
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(0);
    expect(findRetryButton()).toBeNull();
  });

  it('rejects same-device ~account and @provider ACP variants for turn-policy errors but allows them for ACP startup errors', () => {
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(
      makeDeviceSnapshot('same-acp-plugin-variants'),
    );
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({
        agentKind: 'acp',
        model: 'premium',
        providerId: 'acp-plugin:demo:engine',
      }),
      inputProjection: {
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: false,
        error: 'raw backend error',
        errorReason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
        errorRetryText: 'retry me',
      },
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(0);
    expect(findRetryButton()).toBeNull();

    renderView({
      thread: makeThread({
        agentKind: 'acp',
        model: 'premium',
        providerId: 'acp-plugin:demo:engine~abcdefgh',
      }),
      messages: [
        {
          id: 'err-variant-tail',
          role: 'error',
          content: JSON.stringify({
            message: 'raw backend error',
            reason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
          }),
        },
      ],
      onSwitchModel,
    });
    expect(
      container.querySelector('[data-transcript-key="err-variant-tail"] .nara-input-error-pill'),
    ).toBeNull();

    renderView({
      thread: makeThread({
        agentKind: 'acp',
        model: 'premium',
        providerId: 'acp-plugin:demo:engine~abcdefgh',
      }),
      inputProjection: {
        pendingQueue: [{ clientId: 'cid-acp-variant', text: 'retry me' }],
        queuePaused: true,
        turnInProgress: false,
        error: `LAZY_CREATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
        errorRetryText: 'retry me',
      },
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(1);
    expect(findRetryButton()).not.toBeNull();
  });

  it('offers Choose another model for turn-policy errors when the same ACP plugin is available on another online device', () => {
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(
      makeDeviceSnapshot('remote-same-acp-plugin'),
    );
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({
        agentKind: 'acp',
        model: 'premium',
        providerId: 'acp-plugin:demo:engine',
      }),
      inputProjection: {
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: false,
        error: 'raw backend error',
        errorReason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
        errorRetryText: 'retry me',
      },
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(1);
    expect(findRetryButton()).toBeNull();

    renderView({
      thread: makeThread({
        agentKind: 'acp',
        model: 'premium',
        providerId: 'acp-plugin:demo:engine',
      }),
      messages: [
        {
          id: 'err-remote-tail',
          role: 'error',
          content: JSON.stringify({
            message: 'raw backend error',
            reason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
          }),
        },
      ],
      onSwitchModel,
    });
    expect(
      container.querySelector('[data-transcript-key="err-remote-tail"] .nara-input-error-pill'),
    ).not.toBeNull();
  });

  it('ignores duplicate subscription copies that ModelPicker folds out of the visible catalog', () => {
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(
      makeDeviceSnapshot('folded-duplicate-subscription'),
    );
    const onSwitchModel = vi.fn(async () => ({
      deferred: false,
      kind: 'set-model' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);

    renderView({
      thread: makeThread({
        agentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
      }),
      inputProjection: {
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: false,
        error: 'raw backend error',
        errorReason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
        errorRetryText: 'retry me',
      },
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(0);
    expect(findRetryButton()).toBeNull();

    renderView({
      thread: makeThread({
        agentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
      }),
      messages: [
        {
          id: 'err-folded-tail',
          role: 'error',
          content: JSON.stringify({
            message: 'raw backend error',
            reason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
          }),
        },
      ],
      onSwitchModel,
    });
    expect(
      container.querySelector('[data-transcript-key="err-folded-tail"] .nara-input-error-pill'),
    ).toBeNull();

    renderView({
      thread: makeThread({
        agentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
      }),
      inputProjection: {
        pendingQueue: [{ clientId: 'cid-folded-acp', text: 'retry me' }],
        queuePaused: true,
        turnInProgress: false,
        error: `LAZY_CREATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
        errorRetryText: 'retry me',
      },
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(0);
    expect(findRetryButton()).not.toBeNull();

    renderView({
      thread: makeThread({
        agentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
        agentDeviceId: 'dev-remote-2',
      }),
      inputProjection: {
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: false,
        error: 'raw backend error',
        errorReason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
        errorRetryText: 'retry me',
      },
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(0);
    expect(findRetryButton()).toBeNull();

    renderView({
      thread: makeThread({
        agentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
        agentDeviceId: 'dev-remote-2',
      }),
      messages: [
        {
          id: 'err-folded-remote-tail',
          role: 'error',
          content: JSON.stringify({
            message: 'raw backend error',
            reason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
          }),
        },
      ],
      onSwitchModel,
    });
    expect(
      container.querySelector(
        '[data-transcript-key="err-folded-remote-tail"] .nara-input-error-pill',
      ),
    ).toBeNull();
  });

  it('retires turn-policy recovery CTA after switching to a different engine via deferred or immediate switch', () => {
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(makeDeviceSnapshot('acp-and-codex'));
    const onSwitchModel = vi.fn(async () => ({
      deferred: true,
      kind: 'switch-agent' as const,
      intent: null,
    }));
    const onRetryInputError = vi.fn(async () => undefined);
    const acpThread = makeThread({
      agentKind: 'acp',
      model: 'premium',
      providerId: 'acp-plugin:demo:engine',
    });
    const codexThread = makeThread({
      agentKind: 'codex',
      model: 'gpt-6.2-astra',
      providerId: 'openai',
    });
    const deferredCodexIntent: ThreadModelSwitchIntent = {
      targetAgentKind: 'codex',
      model: 'gpt-6.2-astra',
      providerId: 'openai',
      agentDeviceId: null,
      effort: 'high',
      fastMode: false,
    };
    const tailError: RawMessage = {
      id: 'err-retire-tail',
      role: 'error',
      content: JSON.stringify({
        message: 'raw backend error',
        reason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
      }),
    };

    renderView({
      thread: acpThread,
      messages: [tailError],
      onSwitchModel,
    });
    expect(
      container.querySelector('[data-transcript-key="err-retire-tail"] .nara-input-error-pill'),
    ).not.toBeNull();

    renderView({
      thread: acpThread,
      messages: [tailError],
      modelSwitchIntent: deferredCodexIntent,
      onSwitchModel,
    });
    expect(
      container.querySelector('[data-transcript-key="err-retire-tail"] .nara-input-error-pill'),
    ).toBeNull();

    renderView({
      thread: acpThread,
      messages: [tailError],
      modelSwitchIntent: { ...deferredCodexIntent, preparation: 'failed' },
      onSwitchModel,
    });
    expect(
      container.querySelector('[data-transcript-key="err-retire-tail"] .nara-input-error-pill'),
    ).not.toBeNull();

    renderView({
      thread: codexThread,
      messages: [tailError],
      onSwitchModel,
    });
    expect(
      container.querySelector('[data-transcript-key="err-retire-tail"] .nara-input-error-pill'),
    ).toBeNull();

    renderView({
      thread: acpThread,
      messages: [tailError],
      onSwitchModel,
    });
    expect(
      container.querySelector('[data-transcript-key="err-retire-tail"] .nara-input-error-pill'),
    ).not.toBeNull();

    const liveProjection: ThreadInputProjection = {
      pendingQueue: [],
      queuePaused: false,
      turnInProgress: false,
      error: 'raw backend error',
      errorReason: 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask',
      errorRetryText: 'retry me',
    };

    renderView({
      thread: acpThread,
      inputProjection: liveProjection,
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(1);
    expect(findRetryButton()).toBeNull();

    renderView({
      thread: acpThread,
      inputProjection: liveProjection,
      modelSwitchIntent: deferredCodexIntent,
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(0);
    expect(findRetryButton()).toBeNull();

    renderView({
      thread: codexThread,
      inputProjection: liveProjection,
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(0);
    expect(findRetryButton()).toBeNull();

    renderView({
      thread: acpThread,
      inputProjection: liveProjection,
      onSwitchModel,
      onRetryInputError,
    });
    expect(findErrorPills()).toHaveLength(1);
    expect(findRetryButton()).toBeNull();
  });
});

describe('errorModelRecovery helpers', () => {
  it('strips valid ~account and @provider ACP suffixes while preserving distinct engines and malformed ids', () => {
    expect(normalizeAcpEngineIdentity('acp-plugin:demo:engine')).toBe('acp-plugin:demo:engine');
    expect(normalizeAcpEngineIdentity('acp-plugin:demo:engine~abcd1234')).toBe(
      'acp-plugin:demo:engine',
    );
    expect(normalizeAcpEngineIdentity('acp-plugin:demo:engine@vendor')).toBe(
      'acp-plugin:demo:engine',
    );
    expect(normalizeAcpEngineIdentity('acp-plugin:demo:other@vendor')).toBe(
      'acp-plugin:demo:other',
    );
    expect(normalizeAcpEngineIdentity('demo:engine')).toBe('demo:engine');
    expect(normalizeAcpEngineIdentity('acp-plugin:demo:engine~bad')).toBe(
      'acp-plugin:demo:engine~bad',
    );
    expect(normalizeAcpEngineIdentity('acp-plugin:demo:engine~abcd1234@vendor')).toBe(
      'acp-plugin:demo:engine~abcd1234@vendor',
    );
    expect(normalizeAcpEngineIdentity('acp-plugin:demo:engine@bad host')).toBe(
      'acp-plugin:demo:engine@bad host',
    );
  });

  it('distinguishes execution devices and base ACP engine identities for different-engine recovery', () => {
    const baseItem = {
      id: 'plugin:acp-plugin:demo:engine:premium',
      section: 'other' as const,
      kind: 'plugin' as const,
      providerId: 'acp-plugin:demo:engine',
      providerName: 'Demo Engine',
      modelId: 'premium',
      displayName: 'Premium',
      iconKind: 'other' as const,
      harnesses: [
        {
          id: 'acp' as const,
          label: 'Demo Engine',
          wireModelId: 'premium',
          efforts: [],
          defaultEffort: '',
          supportsFastMode: false,
          supportsUltrafastMode: false,
        },
      ],
      defaultHarness: 'acp' as const,
      defaultEffort: '',
      defaultSpeed: false as const,
    };

    expect(
      hasAlternativeModelForError({
        items: [{ ...baseItem, agentDeviceId: 'dev-1' }],
        currentRoute: {
          agentKind: 'acp',
          model: 'premium',
          providerId: 'acp-plugin:demo:engine',
          agentDeviceId: null,
        },
        localDeviceId: 'dev-1',
        requirement: 'different-engine',
      }),
    ).toBe(false);

    expect(
      hasAlternativeModelForError({
        items: [{ ...baseItem, agentDeviceId: 'dev-2' }],
        currentRoute: {
          agentKind: 'acp',
          model: 'premium',
          providerId: 'acp-plugin:demo:engine~abcd1234',
          agentDeviceId: null,
        },
        localDeviceId: 'dev-1',
        requirement: 'different-engine',
      }),
    ).toBe(true);

    expect(
      hasAlternativeModelForError({
        items: [{ ...baseItem, providerId: 'acp-plugin:demo:engine@vendor' }],
        currentRoute: {
          agentKind: 'acp',
          model: 'premium',
          providerId: 'acp-plugin:demo:engine~abcd1234',
          agentDeviceId: null,
        },
        localDeviceId: 'dev-1',
        requirement: 'different-engine',
      }),
    ).toBe(false);

    expect(
      hasAlternativeModelForError({
        items: [{ ...baseItem, providerId: 'acp-plugin:other:engine@vendor' }],
        currentRoute: {
          agentKind: 'acp',
          model: 'premium',
          providerId: 'acp-plugin:demo:engine~abcd1234',
          agentDeviceId: null,
        },
        localDeviceId: 'dev-1',
        requirement: 'different-engine',
      }),
    ).toBe(true);
  });
});
