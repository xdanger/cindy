// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { GHOST_CARD_PENDING_LEGACY_MS } from '@cindy/maker-shared/ghost-card-action';
import {
  GHOST_RESOURCE_RETRY_DELAYS_MS,
  MAX_PENDING_RECONCILE_ATTEMPTS,
  PLUGIN_PENDING_RECONCILE_MS,
  PLUGIN_RESOURCE_PR_REFRESH_MS,
  createGhostCardStore,
  type GhostCardStore,
} from '../../ghostCards/ghostCardCache';
import {
  clearGhostCardCache,
  ghostCardStore,
  usePluginIdentity,
  usePluginResultCard,
} from '../../ghostCards/useGhostCard';
import {
  GhostCardRegistryProvider,
  useGhostCardDisplayRecords,
} from '../../ghostCards/ghostCardRegistry';
import { I18nProvider } from '../../i18n';
import { BuddyLookupContext } from '../../messageLinks';
import { api } from '../../api';
import { NaraLinkNavigationProvider } from '../NaraLink';
import * as runnerCatalogModule from '../../useRunnerModelCatalog';
import { GhostCardPolledModelPicker } from './GhostCardPopovers';
import { GhostToolCard } from './GhostToolCard';
import { PluginCardActions } from './PluginCardActions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('PluginCardActions lifecycle and badges', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function mount(node: React.ReactNode) {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    act(() => {
      root!.render(<I18nProvider>{node}</I18nProvider>);
    });
  }

  it('keeps hook ordering stable across valid and invalid card data updates', () => {
    const validData = {
      pluginId: 'github',
      revision: 'rev-1',
      items: [{ id: 'act:1', label: 'Refresh', disabled: false }],
    };

    mount(
      <PluginCardActions
        data={validData}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-1"
        online
        visible
        fallbackText="Deploy Staging"
      />,
    );
    expect(container?.textContent).toContain('Deploy Staging');

    mount(
      <PluginCardActions
        data={null}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-1"
        online
        visible
        fallbackText="Deploy Staging"
      />,
    );
    expect(container?.textContent).toBe('');

    mount(
      <PluginCardActions
        data={validData}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-1"
        online
        visible
        fallbackText="Deploy Staging"
      />,
    );
    expect(container?.textContent).toContain('Refresh');
  });

  it('keeps actions locked while remote invocation is in flight past the legacy timeout', async () => {
    vi.useFakeTimers();
    const invokeDeferred = createDeferred<{ effects: never[] }>();
    const invokeSpy = vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_d, req) => {
      if (req.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-slow' } };
      }
      if (req.collectionId === 'plugin-results') {
        return invokeDeferred.promise;
      }
      return { effects: [], result: { events: [], notifications: [], confirms: [] } };
    });

    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-1',
          items: [{ id: 'act:run', label: 'Re-run', disabled: false }],
        }}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-1"
        online
        visible
        fallbackText="Release Check"
      />,
    );

    const button = container!.querySelector('button')!;
    expect(button.disabled).toBe(false);

    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    expect(button.disabled).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(GHOST_CARD_PENDING_LEGACY_MS + 5_000);
    });
    expect(button.disabled).toBe(true);

    await act(async () => {
      invokeDeferred.resolve({ effects: [] });
      await Promise.resolve();
    });
    expect(button.disabled).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(GHOST_CARD_PENDING_LEGACY_MS + 100);
    });
    expect(button.disabled).toBe(false);
    expect(invokeSpy.mock.calls.filter((c) => c[1].collectionId === 'plugin-results')).toHaveLength(
      1,
    );
  });

  it('distinguishes resolved review comments from merge readiness and reports unconfirmed actions separately from failures', () => {
    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-2',
          items: [],
          prStatus: [
            {
              key: 'makecindy/cindy#482',
              fallback: [],
              status: {
                ok: true,
                owner: 'makecindy',
                repo: 'cindy',
                prNumber: 482,
                title: 'PR #482',
                htmlUrl: 'https://github.com/makecindy/cindy/pull/482',
                branch: 'feat/test',
                status: 'open',
                unresolvedCount: 0,
                mergeState: 'DIRTY',
                checks: null,
              },
            },
          ],
          pending: {
            clickId: 'click-12345678',
            actionId: 'act:merge',
            phase: 'unconfirmed',
          },
        }}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-pr"
        online
        visible
        fallbackText="#482 PR title"
      />,
    );

    const text = container?.textContent ?? '';
    expect(container!.querySelector('.nara-pr-signal')!.textContent).toBe('Has conflicts');
    expect(container!.querySelector('.nara-gcard-pr-row')!.textContent).not.toContain('review');
    expect(text).not.toContain('Ready to merge');
    expect(text).toContain('Last click unconfirmed. Try again.');
    expect(text).not.toContain('Action failed');
  });

  it('dismisses prompt modal when card revision changes so stale input cannot submit', () => {
    const baseData = {
      pluginId: 'github',
      revision: 'rev-1',
      items: [{ id: 'act:comment', label: 'Comment', prompt: 'Add note', disabled: false }],
    };

    mount(
      <PluginCardActions
        data={baseData}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-prompt"
        online
        visible
        fallbackText="PR #482"
      />,
    );

    const openBtn = container!.querySelector('button')!;
    act(() => {
      openBtn.click();
    });
    expect(document.body.querySelector('input[type="text"]')).not.toBeNull();

    mount(
      <PluginCardActions
        data={{ ...baseData, revision: 'rev-2' }}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-prompt"
        online
        visible
        fallbackText="PR #482"
      />,
    );
    expect(document.body.querySelector('input[type="text"]')).toBeNull();
  });

  it('renders URL-backed structured rows as links without remote invoke and respects disabled state', () => {
    const invokeSpy = vi.spyOn(api, 'remoteResourceInvoke');
    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-1',
          items: [
            {
              id: 'link:session',
              label: 'Open worker thread',
              url: 'cindy://session/sess-child',
              disabled: false,
              zone: 'details',
            },
            {
              id: 'link:disabled',
              label: 'Archived run',
              url: 'https://github.com/makecindy/cindy/actions/runs/1',
              disabled: true,
              zone: 'details',
            },
          ],
          structured: {
            status: 'success',
            details: [
              { row: { level: 1, lines: ['Open worker thread'], action: 'link:session' } },
              { row: { level: 1, lines: ['Archived run'], action: 'link:disabled' } },
            ],
          },
        }}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-links"
        online
        visible
        fallbackText="Workflow"
      />,
    );

    const link = container!.querySelector('a.nara-gcard-row-link') as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toContain('/threads/dev-1/sess-child');
    const disabledRow = container!.querySelector('[aria-disabled="true"]');
    expect(disabledRow?.textContent).toContain('Archived run');
    expect(invokeSpy).not.toHaveBeenCalled();
  });

  it('suppresses duplicate mail body when external body exists, ticks countdown live, and avoids false auto-archive claims', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-12T00:00:00.000Z').getTime();
    vi.setSystemTime(now);
    const onRevalidate = vi.fn();

    mount(
      <PluginCardActions
        data={{
          pluginId: 'mail',
          revision: 'rev-mail',
          items: [],
          taskArchive: { auto: true },
          mail: {
            accountId: 'acc-1',
            draftId: 'draft-1',
            key: '11111111-1111-1111-1111-111111111111',
            state: 'sending',
            status: 'Sending…',
            sendLabel: 'Send',
            fromLabel: 'From',
            from: 'sender@example.com',
            attachments: [],
            fields: [
              { name: 'to', label: 'To', kind: 'text', value: 'reader@example.com' },
              { name: 'cc', label: 'Cc', kind: 'text', value: '' },
              { name: 'bcc', label: 'Bcc', kind: 'text', value: '' },
              { name: 'subject', label: 'Subject', kind: 'text', value: 'Status update' },
              { name: 'body', label: 'Body', kind: 'textarea', value: 'Duplicate body text' },
            ],
            pendingSend: {
              deadline: now + 5_000,
              label: 'Sending in {seconds}s',
              cancelLabel: 'Undo',
              sendNowLabel: 'Send now',
            },
          },
        }}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-mail"
        online
        visible
        hasExternalBody
        onRevalidate={onRevalidate}
      />,
    );

    const initialText = container?.textContent ?? '';
    expect(initialText).not.toContain('Duplicate body text');
    expect(initialText).toContain('Ready to archive');
    expect(initialText).not.toContain('Auto-archiving');
    expect(initialText).toContain('5');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(container?.textContent).toContain('3');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect(onRevalidate).toHaveBeenCalledTimes(1);
  });

  it('honors allowRemote on plugin-requested model pickers', () => {
    vi.spyOn(runnerCatalogModule, 'useRunnerModelCatalog').mockReturnValue({
      loading: false,
      catalog: {
        primaryItems: [
          {
            id: 'local-1',
            displayName: 'Local Sonnet',
            providerId: 'anthropic',
            providerName: 'Anthropic',
            modelId: 'claude-sonnet-4-5',
            defaultHarness: 'claude-code',
            harnesses: [{ id: 'claude-code', wireModelId: 'claude-sonnet-4-5', efforts: ['medium', 'high'], defaultEffort: 'medium' }],
            offline: false,
          },
          {
            id: 'remote-1',
            displayName: 'Remote Opus',
            providerId: 'anthropic',
            providerName: 'Studio',
            modelId: 'claude-opus-4-6',
            defaultHarness: 'claude-code',
            harnesses: [{ id: 'claude-code', wireModelId: 'claude-opus-4-6', efforts: ['medium', 'high'], defaultEffort: 'medium' }],
            agentDeviceId: 'dev-remote',
            offline: false,
          },
        ],
        otherItems: [],
      },
    } as unknown as ReturnType<typeof runnerCatalogModule.useRunnerModelCatalog>);

    mount(
      <GhostCardPolledModelPicker
        deviceId="dev-1"
        request={{
          requestId: 'mp-local',
          pluginId: 'github',
          ghostName: 'GitHub',
          allowRemote: false,
          expiresAt: Date.now() + 60_000,
        }}
        onAnswer={vi.fn()}
      />,
    );
    expect(document.body.textContent).toContain('Local Sonnet');
    expect(document.body.textContent).not.toContain('Remote Opus');

    mount(
      <GhostCardPolledModelPicker
        deviceId="dev-1"
        request={{
          requestId: 'mp-remote',
          pluginId: 'github',
          ghostName: 'GitHub',
          allowRemote: true,
          expiresAt: Date.now() + 60_000,
        }}
        onAnswer={vi.fn()}
      />,
    );
    expect(document.body.textContent).toContain('Local Sonnet');
    expect(document.body.textContent).toContain('Remote Opus');
  });

  it('distinguishes same-model routes across devices, animates loading state, and guards prompt Enter during IME composition', () => {
    const invokeSpy = vi.spyOn(api, 'remoteResourceInvoke');
    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-1',
          items: [{ id: 'act:note', label: 'Add note', prompt: 'Note', disabled: false }],
        }}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-ime"
        online
        visible
        fallbackText="PR #482"
      />,
    );
    const openBtn = container!.querySelector('button')!;
    act(() => {
      openBtn.click();
    });
    const input = document.body.querySelector('input.nara-gcard-prompt-input') as HTMLInputElement;
    expect(input).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, '中文');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }),
      );
    });
    expect(invokeSpy).not.toHaveBeenCalled();

    vi.spyOn(runnerCatalogModule, 'useRunnerModelCatalog').mockReturnValue({
      loading: true,
      catalog: { primaryItems: [], otherItems: [] },
    } as unknown as ReturnType<typeof runnerCatalogModule.useRunnerModelCatalog>);

    mount(
      <GhostCardPolledModelPicker
        deviceId="dev-1"
        request={{
          requestId: 'mp-loading',
          pluginId: 'github',
          ghostName: 'GitHub',
          allowRemote: true,
          expiresAt: Date.now() + 60_000,
        }}
        onAnswer={vi.fn()}
      />,
    );
    expect(document.body.querySelector('.nara-gcard-model-empty.is-loading .nara-gcard-breathe-dot')).not.toBeNull();

    vi.spyOn(runnerCatalogModule, 'useRunnerModelCatalog').mockReturnValue({
      loading: false,
      catalog: {
        primaryItems: [
          {
            id: 'local-same',
            displayName: 'Claude Sonnet',
            providerId: 'anthropic',
            providerName: 'Anthropic',
            modelId: 'claude-sonnet-4-5',
            defaultHarness: 'claude-code',
            harnesses: [{ id: 'claude-code', wireModelId: 'claude-sonnet-4-5', efforts: ['medium', 'high'], defaultEffort: 'medium' }],
            offline: false,
          },
          {
            id: 'remote-same',
            displayName: 'Claude Sonnet',
            providerId: 'anthropic',
            providerName: 'Anthropic',
            modelId: 'claude-sonnet-4-5',
            defaultHarness: 'claude-code',
            harnesses: [{ id: 'claude-code', wireModelId: 'claude-sonnet-4-5', efforts: ['medium', 'high'], defaultEffort: 'medium' }],
            agentDeviceId: 'dev-studio',
            agentDeviceName: 'Studio Mac',
            offline: false,
          },
        ],
        otherItems: [],
      },
    } as unknown as ReturnType<typeof runnerCatalogModule.useRunnerModelCatalog>);

    mount(
      <GhostCardPolledModelPicker
        deviceId="dev-1"
        request={{
          requestId: 'mp-device-match',
          pluginId: 'github',
          ghostName: 'GitHub',
          allowRemote: true,
          initial: {
            agentKind: 'cc',
            providerId: 'anthropic',
            model: 'claude-sonnet-4-5',
            effort: 'medium',
            fastMode: false,
            agentDeviceId: 'dev-studio',
          },
          expiresAt: Date.now() + 60_000,
        }}
        onAnswer={vi.fn()}
      />,
    );
    const options = [...document.body.querySelectorAll('[role="option"]')];
    expect(options).toHaveLength(2);
    expect(options[0]?.getAttribute('aria-selected')).toBe('false');
    expect(options[1]?.getAttribute('aria-selected')).toBe('true');
    expect(options[1]?.textContent).toContain('Studio Mac');
  });

  it('revalidates on rejected action, reconciles unsupported effort to empty, and does not open loopback preview intents in browser', async () => {
    vi.useFakeTimers();
    const onRevalidate = vi.fn();
    const onToast = vi.fn();
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_d, req) => {
      if (req.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-rej' } };
      }
      if (req.collectionId === 'plugin-results') {
        throw new Error('INVALID_PARAMS: stale revision');
      }
      if (req.actionId === 'poll') {
        return {
          effects: [],
          result: {
            events: [],
            notifications: [],
            confirms: [],
            intents: [
              {
                id: 'int-local',
                pluginId: 'github',
                ghostName: 'GitHub',
                kind: 'preview',
                url: 'http://127.0.0.1:4321/preview',
              },
            ],
          },
        };
      }
      return { effects: [] };
    });

    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-stale',
          items: [{ id: 'act:stale', label: 'Refresh', disabled: false }],
          prStatus: [
            {
              key: 'makecindy/cindy#482',
              fallback: [],
              status: {
                ok: true,
                owner: 'makecindy',
                repo: 'cindy',
                prNumber: 482,
                title: 'PR #482',
                htmlUrl: 'https://github.com/makecindy/cindy/pull/482',
                branch: 'feat/test',
                status: 'open',
                unresolvedCount: 0,
                checks: { total: 2, failed: 0, passed: 1, pending: 1, skipped: 0 },
              },
            },
          ],
        }}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-stale"
        online
        visible
        fallbackText="#482 PR"
        onToast={onToast}
        onRevalidate={onRevalidate}
      />,
    );

    expect(container?.querySelector('.nara-pr-signal')?.textContent).toBe('1 check running');
    expect(container?.querySelector('.nara-pr-meter-part[data-kind="pending"]')).not.toBeNull();

    const btn = container!.querySelector('button')!;
    await act(async () => {
      btn.click();
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(onRevalidate).toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();

    const onAnswer = vi.fn();
    vi.spyOn(runnerCatalogModule, 'useRunnerModelCatalog').mockReturnValue({
      loading: false,
      catalog: {
        primaryItems: [
          {
            id: 'no-effort-model',
            displayName: 'Fast Model',
            providerId: 'openai',
            providerName: 'OpenAI',
            modelId: 'gpt-4o-mini',
            defaultHarness: 'codex',
            defaultEffort: '',
            harnesses: [
              {
                id: 'codex',
                label: 'Codex',
                wireModelId: 'gpt-4o-mini',
                efforts: [],
                defaultEffort: '',
                supportsFastMode: false,
                supportsUltrafastMode: false,
              },
            ],
            offline: false,
          },
        ],
        otherItems: [],
      },
    } as unknown as ReturnType<typeof runnerCatalogModule.useRunnerModelCatalog>);

    mount(
      <GhostCardPolledModelPicker
        deviceId="dev-1"
        request={{
          requestId: 'mp-effort',
          pluginId: 'github',
          ghostName: 'GitHub',
          allowRemote: false,
          initial: {
            agentKind: 'cc',
            providerId: 'anthropic',
            model: 'claude-opus-4-6',
            effort: 'high',
            fastMode: false,
          },
          expiresAt: Date.now() + 60_000,
        }}
        onAnswer={onAnswer}
      />,
    );
    const optionBtn = document.body.querySelector('[role="option"]') as HTMLButtonElement;
    act(() => {
      optionBtn.click();
    });
    expect(onAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gpt-4o-mini', effort: '' }),
    );
  });

  it('exposes PR model reset without modelSelect, preserves favorite effort/speed, and renders clickable preview link intents', async () => {
    vi.useFakeTimers();
    const acked: string[] = [];
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_d, req) => {
      if (req.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-pr-prev' } };
      }
      if (req.actionId === 'poll') {
        return {
          effects: [],
          result: {
            events: [],
            notifications: [],
            confirms: [],
            intents: [
              {
                id: 'int-web',
                pluginId: 'github',
                ghostName: 'GitHub',
                kind: 'preview',
                url: 'https://preview.example.com/run/912',
              },
            ],
          },
        };
      }
      if (req.actionId === 'intent:ack') {
        acked.push((req.input as { intentId?: string }).intentId ?? '');
      }
      return { effects: [] };
    });

    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-pr-set',
          items: [
            {
              id: 'prset:modelPick',
              label: 'Follow model',
              disabled: false,
              displayParts: ['Claude Opus'],
              clearAction: {
                id: 'prset:modelTask',
                label: 'Follow current task',
                selected: false,
              },
            },
          ],
          prSettings: { title: 'PR Settings', lines: [] },
        }}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-pr-model"
        online
        visible
        fallbackText="#482 PR"
      />,
    );

    expect(container?.querySelector('button[aria-label="Follow current task"]')).not.toBeNull();
    const pickerBtn = container?.querySelector('.nara-gcard-model-row button') as HTMLButtonElement;
    expect(pickerBtn).not.toBeNull();

    await act(async () => {
      pickerBtn.click();
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(openSpy).not.toHaveBeenCalled();
    const previewLink = container?.querySelector('.nara-gcard-preview-bar a') as HTMLAnchorElement | null;
    expect(previewLink).not.toBeNull();
    expect(previewLink?.getAttribute('href')).toBe('https://preview.example.com/run/912');

    act(() => {
      previewLink?.click();
    });
    expect(acked).toContain('int-web');

    const onAnswer = vi.fn();
    vi.spyOn(runnerCatalogModule, 'useRunnerModelCatalog').mockReturnValue({
      loading: false,
      catalog: {
        primaryItems: [
          {
            id: 'fav-fast-high',
            displayName: 'Opus Favorite',
            providerId: 'anthropic',
            providerName: 'Anthropic',
            modelId: 'claude-opus-4-6',
            defaultHarness: 'claude-code',
            defaultEffort: 'high',
            defaultSpeed: true,
            harnesses: [
              {
                id: 'claude-code',
                label: 'Claude Code',
                wireModelId: 'claude-opus-4-6',
                efforts: ['medium', 'high'],
                defaultEffort: 'medium',
                supportsFastMode: true,
                supportsUltrafastMode: false,
              },
            ],
            offline: false,
          },
        ],
        otherItems: [],
      },
    } as unknown as ReturnType<typeof runnerCatalogModule.useRunnerModelCatalog>);

    mount(
      <GhostCardPolledModelPicker
        deviceId="dev-1"
        request={{
          requestId: 'mp-fav',
          pluginId: 'github',
          ghostName: 'GitHub',
          allowRemote: false,
          expiresAt: Date.now() + 60_000,
        }}
        onAnswer={onAnswer}
      />,
    );
    const favBtn = document.body.querySelector('[role="option"]') as HTMLButtonElement;
    act(() => {
      favBtn.click();
    });
    expect(onAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'claude-opus-4-6', effort: 'high', fastMode: true }),
    );
  });

  it('distinguishes same-route model presets, submits clicked favorite effort/speed, and marks PR settings controls busy', () => {
    const onAnswer = vi.fn();
    vi.spyOn(runnerCatalogModule, 'useRunnerModelCatalog').mockReturnValue({
      loading: false,
      catalog: {
        primaryItems: [
          {
            id: 'fav-opus-high-fast',
            favoriteUid: 'fav-1',
            displayName: 'Opus Fast High',
            providerId: 'anthropic',
            providerName: 'Anthropic',
            modelId: 'claude-opus-4-6',
            defaultHarness: 'claude-code',
            defaultEffort: 'high',
            defaultSpeed: true,
            harnesses: [
              {
                id: 'claude-code',
                label: 'Claude Code',
                wireModelId: 'claude-opus-4-6',
                efforts: ['medium', 'high'],
                defaultEffort: 'medium',
                supportsFastMode: true,
                supportsUltrafastMode: false,
              },
            ],
            offline: false,
          },
          {
            id: 'default-opus-medium',
            displayName: 'Claude Opus',
            providerId: 'anthropic',
            providerName: 'Anthropic',
            modelId: 'claude-opus-4-6',
            defaultHarness: 'claude-code',
            defaultEffort: 'medium',
            defaultSpeed: false,
            harnesses: [
              {
                id: 'claude-code',
                label: 'Claude Code',
                wireModelId: 'claude-opus-4-6',
                efforts: ['medium', 'high'],
                defaultEffort: 'medium',
                supportsFastMode: true,
                supportsUltrafastMode: false,
              },
            ],
            offline: false,
          },
        ],
        otherItems: [],
      },
    } as unknown as ReturnType<typeof runnerCatalogModule.useRunnerModelCatalog>);

    mount(
      <GhostCardPolledModelPicker
        deviceId="dev-1"
        request={{
          requestId: 'mp-same-route',
          pluginId: 'github',
          ghostName: 'GitHub',
          allowRemote: false,
          initial: {
            agentKind: 'cc',
            providerId: 'anthropic',
            model: 'claude-opus-4-6',
            effort: 'medium',
            fastMode: false,
          },
          expiresAt: Date.now() + 60_000,
        }}
        onAnswer={onAnswer}
      />,
    );

    const options = Array.from(
      document.body.querySelectorAll('[role="option"]'),
    ) as HTMLButtonElement[];
    expect(options).toHaveLength(2);
    expect(options[0]?.getAttribute('aria-selected')).toBe('false');
    expect(options[1]?.getAttribute('aria-selected')).toBe('true');
    expect(options[0]?.textContent).toContain('High');
    expect(options[0]?.textContent).toContain('Fast');
    expect(options[1]?.textContent).toContain('Medium');
    expect(options[1]?.textContent).toContain('Standard');

    act(() => {
      options[0]?.click();
    });
    expect(onAnswer).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'claude-opus-4-6',
        effort: 'high',
        fastMode: true,
      }),
    );

    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-pr-busy',
          pending: {
            clickId: 'click-scope-1',
            actionId: 'prset:scope:repo',
            phase: 'pending',
            label: 'Switching...',
          },
          items: [
            {
              id: 'prset:scope:repo',
              label: 'This repo',
              disabled: false,
              selected: false,
            },
            {
              id: 'prset:modelPick',
              label: 'Follow model',
              disabled: false,
              displayParts: ['Claude Opus'],
              clearAction: {
                id: 'prset:modelTask',
                label: 'Follow current task',
                selected: false,
              },
            },
          ],
          prSettings: { title: 'PR Settings', lines: [] },
        }}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-pr-busy"
        online
        visible
        fallbackText="#482 PR"
      />,
    );

    const scopeTab = container?.querySelector('button[role="tab"]') as HTMLButtonElement;
    expect(scopeTab.classList.contains('is-busy')).toBe(true);
    expect(scopeTab.getAttribute('aria-busy')).toBe('true');
    expect(scopeTab.textContent).toContain('Switching...');

    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-pr-busy-2',
          pending: {
            clickId: 'click-clear-1',
            actionId: 'prset:modelTask',
            phase: 'pending',
          },
          items: [
            {
              id: 'prset:modelPick',
              label: 'Follow model',
              disabled: false,
              displayParts: ['Claude Opus'],
              clearAction: {
                id: 'prset:modelTask',
                label: 'Follow current task',
                selected: false,
              },
            },
          ],
          prSettings: { title: 'PR Settings', lines: [] },
        }}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-pr-busy-2"
        online
        visible
        fallbackText="#482 PR"
      />,
    );

    const clearBtn = container?.querySelector(
      'button[aria-label="Follow current task"]',
    ) as HTMLButtonElement;
    expect(clearBtn.classList.contains('is-busy')).toBe(true);
    expect(clearBtn.getAttribute('aria-busy')).toBe('true');
  });

  it('reconciles cached locking pending cards in the background after refresh retries are exhausted', async () => {
    vi.useFakeTimers();
    let emitEvent: ((ev: import('../../net/runtimeContract').NaraRuntimeEvent) => void) | null = null;
    let callCount = 0;
    const remoteResourceGet = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return {
          ref: {
            collectionId: 'plugin-results',
            kind: 'card',
            id: JSON.stringify(['sess-1', 'call-pending-rec']),
          },
          revision: 'rev-pending',
          blocks: [
            {
              id: 'actions',
              primitive: 'plugin-card-actions',
              fallbackMarkdown: '',
              data: {
                pluginId: 'github',
                revision: 'rev-pending',
                pending: {
                  clickId: 'click-reconcile-1',
                  actionId: 'actions:follow',
                  phase: 'pending',
                  label: 'Working...',
                },
                items: [{ id: 'actions:follow', label: 'Enable notifications', disabled: false }],
              },
            },
          ],
        };
      }
      if (callCount <= 1 + GHOST_RESOURCE_RETRY_DELAYS_MS.length + 1) {
        throw new Error('Temporary timeout');
      }
      return {
        ref: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify(['sess-1', 'call-pending-rec']),
        },
        revision: 'rev-clear',
        blocks: [
          {
            id: 'actions',
            primitive: 'plugin-card-actions',
            fallbackMarkdown: '',
            data: {
              pluginId: 'github',
              revision: 'rev-clear',
              items: [{ id: 'actions:follow', label: 'Enable notifications', disabled: false }],
            },
          },
        ],
      };
    });

    const store: GhostCardStore = createGhostCardStore({
      remoteResourceGet,
      remoteResourceList: vi.fn(async () => ({ items: [] })),
      subscribeEvents: (listener) => {
        emitEvent = listener;
        return () => {
          emitEvent = null;
        };
      },
    });

    function Probe() {
      const card = usePluginResultCard({
        deviceId: 'dev-1',
        sessionId: 'sess-1',
        callId: 'call-pending-rec',
        online: true,
        visible: true,
        store,
      });
      return <div data-rev={card.revision ?? ''} />;
    }

    mount(<Probe />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container?.querySelector('[data-rev="rev-pending"]')).not.toBeNull();

    await act(async () => {
      emitEvent?.({
        type: 'remote-resources-changed',
        data: { deviceId: 'dev-1', collectionId: 'plugin-results' },
      });
      await Promise.resolve();
    });

    for (const delay of GHOST_RESOURCE_RETRY_DELAYS_MS) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay + 10);
      });
    }
    expect(container?.querySelector('[data-rev="rev-pending"]')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PLUGIN_PENDING_RECONCILE_MS + 10);
    });
    expect(container?.querySelector('[data-rev="rev-clear"]')).not.toBeNull();
    mount(<div />);
    store.dispose();
  });

  it('queues multiple preview intents from a single poll and acknowledges each individually', async () => {
    vi.useFakeTimers();
    const acked: string[] = [];
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_d, req) => {
      if (req.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-multi-prev' } };
      }
      if (req.actionId === 'poll') {
        return {
          effects: [],
          result: {
            events: [],
            notifications: [],
            confirms: [],
            intents: [
              {
                id: 'int-a',
                pluginId: 'github',
                ghostName: 'GitHub',
                kind: 'preview',
                url: 'https://first.example.com/1',
              },
              {
                id: 'int-b',
                pluginId: 'github',
                ghostName: 'GitHub',
                kind: 'preview',
                url: 'https://second.example.com/2',
              },
            ],
          },
        };
      }
      if (req.actionId === 'intent:ack') {
        acked.push((req.input as { intentId?: string }).intentId ?? '');
      }
      return { effects: [] };
    });

    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-mp',
          items: [{ id: 'actions:open', label: 'Open previews', disabled: false }],
        }}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-mp"
        online
        visible
        fallbackText="Previews"
      />,
    );

    const btn = container?.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      btn.click();
      await vi.advanceTimersByTimeAsync(100);
    });

    const links = Array.from(
      container?.querySelectorAll('.nara-gcard-preview-bar a') ?? [],
    ) as HTMLAnchorElement[];
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      'https://first.example.com/1',
      'https://second.example.com/2',
    ]);

    act(() => {
      links[0]?.click();
    });
    expect(acked).toEqual(['int-a']);
    expect(container?.querySelectorAll('.nara-gcard-preview-bar a').length).toBe(1);

    const dismissSecond = container?.querySelector('.nara-gcard-preview-bar button') as HTMLButtonElement;
    act(() => {
      dismissSecond.click();
    });
    expect(acked).toEqual(['int-a', 'int-b']);
    expect(container?.querySelectorAll('.nara-gcard-preview-bar').length).toBe(0);
  });

  it('consumes stale on fetch start so invalidating an errored card respects retry backoff without storming', async () => {
    vi.useFakeTimers();
    let emitEvent: ((ev: import('../../net/runtimeContract').NaraRuntimeEvent) => void) | null = null;
    const remoteResourceGet = vi.fn(async () => {
      throw new Error('Persistent failure');
    });
    const store: GhostCardStore = createGhostCardStore({
      remoteResourceGet,
      remoteResourceList: vi.fn(async () => ({ items: [] })),
      subscribeEvents: (listener) => {
        emitEvent = listener;
        return () => {
          emitEvent = null;
        };
      },
    });

    function Probe() {
      const card = usePluginResultCard({
        deviceId: 'dev-storm',
        sessionId: 'sess-1',
        callId: 'call-storm',
        online: true,
        visible: true,
        store,
      });
      return <div data-err={card.error ? '1' : '0'} />;
    }

    mount(<Probe />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);

    remoteResourceGet.mockClear();
    await act(async () => {
      emitEvent?.({
        type: 'remote-resources-changed',
        data: { deviceId: 'dev-storm', collectionId: 'plugin-results' },
      });
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);
    mount(<div />);
    store.dispose();
  });

  it('renders status-only structured cards and disables model reset button when picker is disabled', () => {
    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-status-only',
          items: [],
          structured: { status: 'waiting' },
        }}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-status-only"
        online
        visible
        fallbackText=""
      />,
    );
    expect(container?.querySelector('.nara-gcard-head-glyph')).not.toBeNull();
    const statusRegion = container?.querySelector('.nara-gcard-head-glyph[role="status"]');
    expect(statusRegion?.getAttribute('aria-live')).toBe('polite');
    expect(statusRegion?.querySelector('.nara-sr-only')?.textContent).toBe('Waiting');

    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-disabled-model',
          items: [
            {
              id: 'prset:modelPick',
              label: 'Follow model',
              disabled: true,
              displayParts: ['Claude Opus'],
              clearAction: {
                id: 'prset:modelTask',
                label: 'Follow current task',
                selected: false,
              },
            },
          ],
          prSettings: { title: 'PR Settings', lines: [] },
        }}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-disabled-model"
        online
        visible
        fallbackText="#482 PR"
      />,
    );
    const clearBtn = container?.querySelector(
      'button[aria-label="Follow current task"]',
    ) as HTMLButtonElement;
    expect(clearBtn.disabled).toBe(true);
  });

  it('keeps local copy buttons enabled offline and clears prompt/model modals on hide, offline, or visibility hidden', () => {
    vi.spyOn(runnerCatalogModule, 'useRunnerModelCatalog').mockReturnValue({
      loading: false,
      catalog: { primaryItems: [], otherItems: [] },
    } as unknown as ReturnType<typeof runnerCatalogModule.useRunnerModelCatalog>);
    const data = {
      pluginId: 'github',
      revision: 'rev-local-copy',
      items: [
        {
          id: 'actions:copy-sha',
          label: 'Copy SHA',
          copy: 'c8f41a2',
          disabled: false,
          icon: 'copy',
        },
        {
          id: 'actions:copy-btn',
          label: 'Copy log',
          copy: 'log output',
          disabled: false,
          icon: 'copy',
        },
        {
          id: 'actions:copy-disabled',
          label: 'Disabled copy',
          copy: 'disabled',
          disabled: true,
        },
        {
          id: 'actions:comment',
          label: 'Add comment',
          prompt: 'Enter comment',
          disabled: false,
        },
        {
          id: 'actions:model',
          label: 'Choose model',
          modelSelect: true,
          disabled: false,
        },
      ],
      structured: {
        status: 'running',
        details: [
          { row: { level: 1, lines: ['Copy SHA row'], action: 'actions:copy-sha' } },
        ],
      },
    };

    mount(
      <PluginCardActions
        data={data}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-copy-offline"
        online={false}
        visible
        fallbackText="Deploy Staging"
      />,
    );

    const copyRowBtn = Array.from(container?.querySelectorAll('button') ?? []).find((btn) =>
      btn.textContent?.includes('Copy SHA row'),
    ) as HTMLButtonElement | undefined;
    expect(copyRowBtn?.disabled).toBe(false);
    const copyControlBtn = Array.from(container?.querySelectorAll('button') ?? []).find((btn) =>
      btn.textContent?.includes('Copy log'),
    ) as HTMLButtonElement | undefined;
    expect(copyControlBtn?.disabled).toBe(false);
    const disabledCopyBtn = Array.from(container?.querySelectorAll('button') ?? []).find((btn) =>
      btn.textContent?.includes('Disabled copy'),
    ) as HTMLButtonElement | undefined;
    expect(disabledCopyBtn?.disabled).toBe(true);
    const remotePromptBtn = Array.from(container?.querySelectorAll('button') ?? []).find((btn) =>
      btn.textContent?.includes('Add comment'),
    ) as HTMLButtonElement | undefined;
    expect(remotePromptBtn?.disabled).toBe(true);

    mount(
      <PluginCardActions
        data={data}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-copy-offline"
        online
        visible
        fallbackText="Deploy Staging"
      />,
    );
    const promptBtn = Array.from(container?.querySelectorAll('button') ?? []).find((btn) =>
      btn.textContent?.includes('Add comment'),
    ) as HTMLButtonElement;
    act(() => {
      promptBtn.click();
    });
    const promptInput = document.body.querySelector(
      '.nara-gcard-prompt-input',
    ) as HTMLInputElement | null;
    expect(promptInput).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(promptInput, 'Draft comment before tab switch');
      promptInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });

    mount(
      <PluginCardActions
        data={data}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-copy-offline"
        online
        visible={false}
        fallbackText="Deploy Staging"
      />,
    );
    expect(document.body.querySelector('.nara-gcard-prompt-input')).toBeNull();

    mount(
      <PluginCardActions
        data={data}
        deviceId="dev-1"
        sessionId="sess-1"
        callId="call-copy-offline"
        online
        visible
        fallbackText="Deploy Staging"
      />,
    );
    const reopenPromptBtn = Array.from(container?.querySelectorAll('button') ?? []).find((btn) =>
      btn.textContent?.includes('Add comment'),
    ) as HTMLButtonElement;
    act(() => {
      reopenPromptBtn.click();
    });
    const reopenedInput = document.body.querySelector(
      '.nara-gcard-prompt-input',
    ) as HTMLInputElement | null;
    expect(reopenedInput?.value).toBe('Draft comment before tab switch');
    const cancelPromptBtn = Array.from(document.body.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Cancel',
    ) as HTMLButtonElement | undefined;
    act(() => {
      cancelPromptBtn?.click();
    });
    expect(document.body.querySelector('.nara-gcard-prompt-input')).toBeNull();

    const modelBtn = Array.from(container?.querySelectorAll('button') ?? []).find((btn) =>
      btn.textContent?.includes('Choose model'),
    ) as HTMLButtonElement;
    act(() => {
      modelBtn.click();
    });
    expect(document.body.querySelector('.nara-gcard-model-list')).not.toBeNull();

    const originalVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    try {
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(document.body.querySelector('.nara-gcard-model-list')).toBeNull();
    } finally {
      if (originalVis) {
        Object.defineProperty(document, 'visibilityState', originalVis);
      } else {
        delete (document as { visibilityState?: string }).visibilityState;
      }
    }
  });

  it('defers hidden revalidations until visible and coalesces stale live PR restores into a single read', async () => {
    let emitEvent: ((ev: import('../../net/runtimeContract').NaraRuntimeEvent) => void) | null = null;
    let rev = 0;
    const remoteResourceGet = vi.fn(async () => {
      rev += 1;
      return {
        ref: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify(['sess-1', 'call-pr-coalesce']),
        },
        revision: `rev-${rev}`,
        blocks: [
          {
            id: 'actions',
            primitive: 'plugin-card-actions',
            fallbackMarkdown: '',
            data: {
              pluginId: 'github',
              revision: `rev-${rev}`,
              items: [
                {
                  id: 'link:0',
                  label: 'PR #482',
                  url: 'https://github.com/makecindy/cindy/pull/482',
                  prState: 'open',
                  disabled: false,
                },
              ],
            },
          },
        ],
      };
    });
    const store: GhostCardStore = createGhostCardStore({
      remoteResourceGet,
      remoteResourceList: vi.fn(async () => ({ items: [] })),
      subscribeEvents: (listener) => {
        emitEvent = listener;
        return () => {
          emitEvent = null;
        };
      },
    });

    let triggerRevalidate: (() => void) | null = null;
    function Probe({ visible }: { visible: boolean }) {
      const card = usePluginResultCard({
        deviceId: 'dev-pr',
        sessionId: 'sess-1',
        callId: 'call-pr-coalesce',
        online: true,
        visible,
        store,
      });
      triggerRevalidate = card.revalidate;
      return <div data-rev={card.revision ?? ''} />;
    }

    mount(<Probe visible />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);

    mount(<Probe visible={false} />);
    await act(async () => {
      emitEvent?.({
        type: 'remote-resources-changed',
        data: { deviceId: 'dev-pr', collectionId: 'plugin-results' },
      });
      triggerRevalidate?.();
      await Promise.resolve();
    });
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);

    mount(<Probe visible />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);
    mount(<div />);
    store.dispose();
  });

  it('preserves hidden revalidate across unmount so a remounted visible card refreshes silently', async () => {
    let rev = 0;
    const remoteResourceGet = vi.fn(async () => {
      rev += 1;
      return {
        ref: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify(['sess-1', 'call-unmount-reval']),
        },
        revision: `rev-${rev}`,
        blocks: [
          {
            id: 'actions',
            primitive: 'plugin-card-actions',
            fallbackMarkdown: '',
            data: {
              pluginId: 'github',
              revision: `rev-${rev}`,
              items: [],
            },
          },
        ],
      };
    });
    const store: GhostCardStore = createGhostCardStore({
      remoteResourceGet,
      remoteResourceList: vi.fn(async () => ({ items: [] })),
      subscribeEvents: () => () => undefined,
    });

    let triggerRevalidate: (() => void) | null = null;
    function Probe({ visible }: { visible: boolean }) {
      const card = usePluginResultCard({
        deviceId: 'dev-unmount',
        sessionId: 'sess-1',
        callId: 'call-unmount-reval',
        online: true,
        visible,
        store,
      });
      triggerRevalidate = card.revalidate;
      return <div data-rev={card.revision ?? ''} />;
    }

    mount(<Probe visible />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);
    expect(container?.querySelector('[data-rev]')?.getAttribute('data-rev')).toBe('rev-1');

    mount(<Probe visible={false} />);
    await act(async () => {
      triggerRevalidate?.();
      await Promise.resolve();
    });
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);

    mount(<div />);
    mount(<Probe visible />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);
    expect(container?.querySelector('[data-rev]')?.getAttribute('data-rev')).toBe('rev-2');
    mount(<div />);
    store.dispose();
  });

  it('coalesces shared plugin identity recovery reads across consumers on visibility restore without suppressing mid-flight invalidations', async () => {
    let emitEvent: ((ev: import('../../net/runtimeContract').NaraRuntimeEvent) => void) | null = null;
    const secondRead = createDeferred<import('@cindy/device-link').RemoteResource | null>();
    const thirdRead = createDeferred<import('@cindy/device-link').RemoteResource | null>();
    const remoteResourceGet = vi
      .fn(async (): Promise<import('@cindy/device-link').RemoteResource | null> => null)
      .mockRejectedValueOnce(new Error('Temporary identity failure'))
      .mockReturnValueOnce(secondRead.promise)
      .mockReturnValueOnce(thirdRead.promise)
      .mockResolvedValueOnce({
        ref: {
          collectionId: 'plugin-identities',
          kind: 'plugin',
          id: JSON.stringify(['sess-1', 'github']),
        },
        revision: 'rev-id-4',
        display: { title: 'GitHub Updated' },
        blocks: [],
      });
    const store: GhostCardStore = createGhostCardStore({
      remoteResourceGet,
      remoteResourceList: vi.fn(async () => ({ items: [] })),
      subscribeEvents: (listener) => {
        emitEvent = listener;
        return () => {
          emitEvent = null;
        };
      },
    });

    function IdentityProbe({ visible }: { visible: boolean }) {
      const identity = usePluginIdentity({
        deviceId: 'dev-id',
        sessionId: 'sess-1',
        pluginId: 'github',
        online: true,
        visible,
        store,
      });
      return <span data-name={identity.name ?? ''} />;
    }

    const originalVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let docVis: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => docVis,
    });
    try {
      mount(
        <>
          <IdentityProbe visible />
          <IdentityProbe visible />
        </>,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(remoteResourceGet).toHaveBeenCalledTimes(1);

      act(() => {
        docVis = 'hidden';
        document.dispatchEvent(new Event('visibilitychange'));
      });
      act(() => {
        docVis = 'visible';
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(remoteResourceGet).toHaveBeenCalledTimes(2);

      await act(async () => {
        secondRead.resolve({
          ref: {
            collectionId: 'plugin-identities',
            kind: 'plugin',
            id: JSON.stringify(['sess-1', 'github']),
          },
          revision: 'rev-id-2',
          display: { title: 'GitHub' },
          blocks: [],
        });
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(remoteResourceGet).toHaveBeenCalledTimes(2);

      await act(async () => {
        emitEvent?.({
          type: 'remote-resources-changed',
          data: { deviceId: 'dev-id', collectionId: 'plugin-identities' },
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(remoteResourceGet).toHaveBeenCalledTimes(3);

      await act(async () => {
        emitEvent?.({
          type: 'remote-resources-changed',
          data: { deviceId: 'dev-id', collectionId: 'plugin-identities' },
        });
        thirdRead.resolve({
          ref: {
            collectionId: 'plugin-identities',
            kind: 'plugin',
            id: JSON.stringify(['sess-1', 'github']),
          },
          revision: 'rev-id-3-mid',
          display: { title: 'GitHub Mid' },
          blocks: [],
        });
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(remoteResourceGet).toHaveBeenCalledTimes(4);
    } finally {
      mount(<div />);
      if (originalVis) {
        Object.defineProperty(document, 'visibilityState', originalVis);
      } else {
        delete (document as { visibilityState?: string }).visibilityState;
      }
      store.dispose();
    }
  });

  it('does not force PR reads or reset pending reconciliation budget when closing transient overlays', async () => {
    vi.useFakeTimers();
    const prGet = vi.fn(async () => ({
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify(['sess-1', 'call-pr-overlay']),
      },
      revision: 'rev-pr-1',
      blocks: [
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'github',
            revision: 'rev-pr-1',
            items: [
              {
                id: 'link:0',
                label: 'PR #482',
                url: 'https://github.com/makecindy/cindy/pull/482',
                prState: 'open',
                disabled: false,
              },
            ],
          },
        },
      ],
    }));
    const pendingGet = vi.fn(async () => ({
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify(['sess-1', 'call-pending-overlay']),
      },
      revision: 'rev-pend-1',
      blocks: [
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'github',
            revision: 'rev-pend-1',
            items: [{ id: 'actions:follow', label: 'Enable notifications', disabled: false }],
            pending: {
              clickId: 'click-overlay-1',
              actionId: 'actions:follow',
              phase: 'pending',
              label: 'Updating...',
            },
          },
        },
      ],
    }));
    const remoteResourceGet = vi.fn(
      async (_dev: string, req: import('@cindy/device-link').RemoteResourceGetRequest) =>
        req.ref.id.includes('call-pr-overlay') ? prGet() : pendingGet(),
    );
    const store: GhostCardStore = createGhostCardStore({
      remoteResourceGet,
      remoteResourceList: vi.fn(async () => ({ items: [] })),
      subscribeEvents: () => () => undefined,
    });

    function OverlayProbe({ visible }: { visible: boolean }) {
      const pr = usePluginResultCard({
        deviceId: 'dev-overlay',
        sessionId: 'sess-1',
        callId: 'call-pr-overlay',
        online: true,
        visible,
        store,
      });
      const pending = usePluginResultCard({
        deviceId: 'dev-overlay',
        sessionId: 'sess-1',
        callId: 'call-pending-overlay',
        online: true,
        visible,
        store,
      });
      return <div data-pr={pr.revision ?? ''} data-pending={pending.revision ?? ''} />;
    }

    mount(<OverlayProbe visible />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(prGet).toHaveBeenCalledTimes(1);
    expect(pendingGet).toHaveBeenCalledTimes(1);

    mount(<OverlayProbe visible={false} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    mount(<OverlayProbe visible />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(prGet).toHaveBeenCalledTimes(1);
    expect(pendingGet).toHaveBeenCalledTimes(1);

    for (let i = 0; i < MAX_PENDING_RECONCILE_ATTEMPTS; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PLUGIN_PENDING_RECONCILE_MS);
      });
    }
    expect(pendingGet).toHaveBeenCalledTimes(1 + MAX_PENDING_RECONCILE_ATTEMPTS);

    mount(<OverlayProbe visible={false} />);
    mount(<OverlayProbe visible />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PLUGIN_PENDING_RECONCILE_MS);
    });
    expect(pendingGet).toHaveBeenCalledTimes(1 + MAX_PENDING_RECONCILE_ATTEMPTS);

    const prCallsBeforeStaleClose = prGet.mock.calls.length;
    mount(<OverlayProbe visible={false} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PLUGIN_RESOURCE_PR_REFRESH_MS + 1_000);
    });
    mount(<OverlayProbe visible />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(prGet).toHaveBeenCalledTimes(prCallsBeforeStaleClose + 1);

    mount(<div />);
    store.dispose();
  });

  it('preserves hidden reconnects and resumes PR and pending polling with remaining intervals', async () => {
    vi.useFakeTimers();
    const prGet = vi.fn(async () => ({
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify(['sess-1', 'call-pr-rem']),
      },
      revision: 'rev-pr-rem',
      blocks: [
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'github',
            revision: 'rev-pr-rem',
            items: [
              {
                id: 'link:0',
                label: 'PR #482',
                url: 'https://github.com/makecindy/cindy/pull/482',
                prState: 'open',
                disabled: false,
              },
            ],
          },
        },
      ],
    }));
    const pendingGet = vi.fn(async () => ({
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify(['sess-1', 'call-pend-rem']),
      },
      revision: 'rev-pend-rem',
      blocks: [
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'github',
            revision: 'rev-pend-rem',
            items: [{ id: 'actions:follow', label: 'Enable notifications', disabled: false }],
            pending: {
              clickId: 'click-rem-1',
              actionId: 'actions:follow',
              phase: 'pending',
              label: 'Updating...',
            },
          },
        },
      ],
    }));
    const ordinaryGet = vi.fn(async () => ({
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify(['sess-1', 'call-reconnect']),
      },
      revision: 'rev-ord-1',
      blocks: [
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'github',
            revision: 'rev-ord-1',
            items: [],
          },
        },
      ],
    }));
    const store: GhostCardStore = createGhostCardStore({
      remoteResourceGet: vi.fn(
        async (_dev: string, req: import('@cindy/device-link').RemoteResourceGetRequest) => {
          if (req.ref.id.includes('call-pr-rem')) return prGet();
          if (req.ref.id.includes('call-pend-rem')) return pendingGet();
          return ordinaryGet();
        },
      ),
      remoteResourceList: vi.fn(async () => ({ items: [] })),
      subscribeEvents: () => () => undefined,
    });

    function ResumeProbe({ visible, online }: { visible: boolean; online: boolean }) {
      const pr = usePluginResultCard({
        deviceId: 'dev-rem',
        sessionId: 'sess-1',
        callId: 'call-pr-rem',
        online,
        visible,
        store,
      });
      const pending = usePluginResultCard({
        deviceId: 'dev-rem',
        sessionId: 'sess-1',
        callId: 'call-pend-rem',
        online,
        visible,
        store,
      });
      const ord = usePluginResultCard({
        deviceId: 'dev-rem',
        sessionId: 'sess-1',
        callId: 'call-reconnect',
        online,
        visible,
        store,
      });
      return (
        <div
          data-pr={pr.revision ?? ''}
          data-pending={pending.revision ?? ''}
          data-ord={ord.revision ?? ''}
        />
      );
    }

    mount(<ResumeProbe visible online />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(prGet).toHaveBeenCalledTimes(1);
    expect(pendingGet).toHaveBeenCalledTimes(1);
    expect(ordinaryGet).toHaveBeenCalledTimes(1);

    mount(<ResumeProbe visible={false} online />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PLUGIN_PENDING_RECONCILE_MS - 1_000);
    });
    mount(<ResumeProbe visible online />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pendingGet).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(pendingGet).toHaveBeenCalledTimes(2);

    mount(<ResumeProbe visible={false} online />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        PLUGIN_RESOURCE_PR_REFRESH_MS - PLUGIN_PENDING_RECONCILE_MS - 1_000,
      );
    });
    mount(<ResumeProbe visible online />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(prGet).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(prGet).toHaveBeenCalledTimes(2);

    mount(<ResumeProbe visible={false} online />);
    mount(<ResumeProbe visible={false} online={false} />);
    mount(<ResumeProbe visible={false} online />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ordinaryGet).toHaveBeenCalledTimes(1);

    mount(<ResumeProbe visible online />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ordinaryGet).toHaveBeenCalledTimes(2);

    mount(<div />);
    store.dispose();
  });

  it('discards pre-disconnect inflight reads on reconnect, reschedules PR polling after recovery, and avoids dirtying shared identity reconnect reads', async () => {
    vi.useFakeTimers();
    let emitEvent: ((ev: import('../../net/runtimeContract').NaraRuntimeEvent) => void) | null = null;
    const preDisconnectFlight = createDeferred<import('@cindy/device-link').RemoteResource | null>();
    const cardGet = vi
      .fn(async (): Promise<import('@cindy/device-link').RemoteResource | null> => ({
        ref: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify(['sess-1', 'call-inflight-recon']),
        },
        revision: 'rev-post-reconnect',
        blocks: [
          {
            id: 'actions',
            primitive: 'plugin-card-actions',
            fallbackMarkdown: '',
            data: { pluginId: 'github', revision: 'rev-post-reconnect', items: [] },
          },
        ],
      }))
      .mockReturnValueOnce(preDisconnectFlight.promise);

    let prRev = 0;
    const prGet = vi.fn(async () => {
      prRev += 1;
      return {
        ref: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify(['sess-1', 'call-pr-resched']),
        },
        revision: `rev-pr-${prRev}`,
        blocks: [
          {
            id: 'actions',
            primitive: 'plugin-card-actions',
            fallbackMarkdown: '',
            data: {
              pluginId: 'github',
              revision: `rev-pr-${prRev}`,
              items: [
                {
                  id: 'link:0',
                  label: 'PR #482',
                  url: 'https://github.com/makecindy/cindy/pull/482',
                  prState: 'open',
                  disabled: false,
                },
              ],
            },
          },
        ],
      };
    });

    const idGet = vi.fn(async () => ({
      ref: {
        collectionId: 'plugin-identities',
        kind: 'plugin',
        id: JSON.stringify(['sess-1', 'github']),
      },
      revision: 'rev-id-recon',
      display: { title: 'GitHub' },
      blocks: [],
    }));

    const store: GhostCardStore = createGhostCardStore({
      remoteResourceGet: vi.fn(
        async (_dev: string, req: import('@cindy/device-link').RemoteResourceGetRequest) => {
          if (req.ref.collectionId === 'plugin-identities') return idGet();
          if (req.ref.id.includes('call-pr-resched')) return prGet();
          return cardGet();
        },
      ),
      remoteResourceList: vi.fn(async () => ({ items: [] })),
      subscribeEvents: (listener) => {
        emitEvent = listener;
        return () => {
          emitEvent = null;
        };
      },
    });

    function CombinedProbe({
      online,
      prVisible,
      idSecondVisible,
    }: {
      online: boolean;
      prVisible: boolean;
      idSecondVisible: boolean;
    }) {
      const card = usePluginResultCard({
        deviceId: 'dev-recon',
        sessionId: 'sess-1',
        callId: 'call-inflight-recon',
        online,
        visible: true,
        store,
      });
      const pr = usePluginResultCard({
        deviceId: 'dev-pr-resched',
        sessionId: 'sess-1',
        callId: 'call-pr-resched',
        online: true,
        visible: prVisible,
        store,
      });
      const id1 = usePluginIdentity({
        deviceId: 'dev-recon',
        sessionId: 'sess-1',
        pluginId: 'github',
        online,
        visible: true,
        store,
      });
      const id2 = usePluginIdentity({
        deviceId: 'dev-recon',
        sessionId: 'sess-1',
        pluginId: 'github',
        online,
        visible: idSecondVisible,
        store,
      });
      return (
        <div
          data-card={card.revision ?? ''}
          data-pr={pr.revision ?? ''}
          data-id={`${id1.name ?? ''}:${id2.name ?? ''}`}
        />
      );
    }

    mount(<CombinedProbe online prVisible idSecondVisible={false} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(cardGet).toHaveBeenCalledTimes(1);
    expect(idGet).toHaveBeenCalledTimes(1);
    expect(prGet).toHaveBeenCalledTimes(1);

    mount(<CombinedProbe online={false} prVisible idSecondVisible={false} />);
    mount(<CombinedProbe online prVisible idSecondVisible={false} />);
    await act(async () => {
      preDisconnectFlight.resolve({
        ref: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify(['sess-1', 'call-inflight-recon']),
        },
        revision: 'rev-pre-disconnect',
        blocks: [
          {
            id: 'actions',
            primitive: 'plugin-card-actions',
            fallbackMarkdown: '',
            data: { pluginId: 'github', revision: 'rev-pre-disconnect', items: [] },
          },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(cardGet).toHaveBeenCalledTimes(2);
    expect(container?.querySelector('[data-card]')?.getAttribute('data-card')).toBe(
      'rev-post-reconnect',
    );
    expect(idGet).toHaveBeenCalledTimes(2);

    mount(<CombinedProbe online prVisible={false} idSecondVisible={false} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PLUGIN_RESOURCE_PR_REFRESH_MS - 1_000);
      emitEvent?.({
        type: 'remote-resources-changed',
        data: { deviceId: 'dev-pr-resched', collectionId: 'plugin-results' },
      });
      await Promise.resolve();
    });
    expect(prGet).toHaveBeenCalledTimes(1);

    mount(<CombinedProbe online prVisible idSecondVisible={false} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(prGet).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(prGet).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PLUGIN_RESOURCE_PR_REFRESH_MS - 2_000);
    });
    expect(prGet).toHaveBeenCalledTimes(3);

    mount(<div />);
    store.dispose();
  });

  it('does not loop invalidations when mounted cards on the same device disagree on online state', async () => {
    const remoteResourceGet = vi.fn(
      async (_dev: string, req: import('@cindy/device-link').RemoteResourceGetRequest) => ({
        ref: req.ref,
        revision: 'rev-stable',
        blocks: [
          {
            id: 'actions',
            primitive: 'plugin-card-actions',
            fallbackMarkdown: '',
            data: { pluginId: 'github', revision: 'rev-stable', items: [] },
          },
        ],
      }),
    );
    const store: GhostCardStore = createGhostCardStore({
      remoteResourceGet,
      remoteResourceList: vi.fn(async () => ({ items: [] })),
      subscribeEvents: () => () => undefined,
    });

    let renders = 0;
    function ConflictProbe({ workerOnline }: { workerOnline: boolean }) {
      renders += 1;
      const lead = usePluginResultCard({
        deviceId: 'dev-orca',
        sessionId: 'sess-lead',
        callId: 'call-lead',
        online: true,
        visible: true,
        store,
      });
      const worker = usePluginResultCard({
        deviceId: 'dev-orca',
        sessionId: 'sess-worker',
        callId: 'call-worker',
        online: workerOnline,
        visible: true,
        store,
      });
      return <div data-lead={lead.revision ?? ''} data-worker={worker.revision ?? ''} />;
    }

    mount(<ConflictProbe workerOnline />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);

    const rendersBefore = renders;
    mount(<ConflictProbe workerOnline={false} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(renders - rendersBefore).toBeLessThan(6);
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);

    mount(<div />);
    store.dispose();
  });

  it('invalidates an inflight pre-disconnect read when a card unmounts and remounts offline before reconnecting', async () => {
    const preDisconnectFlight = createDeferred<import('@cindy/device-link').RemoteResource | null>();
    const remoteResourceGet = vi
      .fn(async (): Promise<import('@cindy/device-link').RemoteResource | null> => ({
        ref: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify(['sess-1', 'call-remount-off']),
        },
        revision: 'rev-fresh-after-remount',
        blocks: [
          {
            id: 'actions',
            primitive: 'plugin-card-actions',
            fallbackMarkdown: '',
            data: { pluginId: 'github', revision: 'rev-fresh-after-remount', items: [] },
          },
        ],
      }))
      .mockReturnValueOnce(preDisconnectFlight.promise);
    const store: GhostCardStore = createGhostCardStore({
      remoteResourceGet,
      remoteResourceList: vi.fn(async () => ({ items: [] })),
      subscribeEvents: () => () => undefined,
    });

    function RemountProbe({ online }: { online: boolean }) {
      const card = usePluginResultCard({
        deviceId: 'dev-remount-off',
        sessionId: 'sess-1',
        callId: 'call-remount-off',
        online,
        visible: true,
        store,
      });
      return <div data-rev={card.revision ?? ''} />;
    }

    mount(<RemountProbe online />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);

    mount(<div />);
    mount(<RemountProbe online={false} />);
    mount(<RemountProbe online />);
    await act(async () => {
      preDisconnectFlight.resolve({
        ref: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify(['sess-1', 'call-remount-off']),
        },
        revision: 'rev-stale-pre-disconnect',
        blocks: [
          {
            id: 'actions',
            primitive: 'plugin-card-actions',
            fallbackMarkdown: '',
            data: { pluginId: 'github', revision: 'rev-stale-pre-disconnect', items: [] },
          },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);
    expect(container?.querySelector('[data-rev]')?.getAttribute('data-rev')).toBe(
      'rev-fresh-after-remount',
    );

    mount(<div />);
    store.dispose();
  });

  it('reconciles an overdue locking pending card immediately on first document visibility restore', async () => {
    vi.useFakeTimers();
    const firstRead = createDeferred<import('@cindy/device-link').RemoteResource | null>();
    const remoteResourceGet = vi
      .fn(async (): Promise<import('@cindy/device-link').RemoteResource | null> => ({
        ref: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify(['sess-1', 'call-hidden-pending']),
        },
        revision: 'rev-cleared-on-return',
        blocks: [
          {
            id: 'actions',
            primitive: 'plugin-card-actions',
            fallbackMarkdown: '',
            data: {
              pluginId: 'github',
              revision: 'rev-cleared-on-return',
              items: [{ id: 'actions:follow', label: 'Enable notifications', disabled: false }],
            },
          },
        ],
      }))
      .mockReturnValueOnce(firstRead.promise);
    const store: GhostCardStore = createGhostCardStore({
      remoteResourceGet,
      remoteResourceList: vi.fn(async () => ({ items: [] })),
      subscribeEvents: () => () => undefined,
    });

    function HiddenPendingProbe() {
      const card = usePluginResultCard({
        deviceId: 'dev-hid-pend',
        sessionId: 'sess-1',
        callId: 'call-hidden-pending',
        online: true,
        visible: true,
        store,
      });
      return <div data-rev={card.revision ?? ''} />;
    }

    const originalVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let docVis: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => docVis,
    });
    try {
      mount(<HiddenPendingProbe />);
      await act(async () => {
        await Promise.resolve();
      });
      expect(remoteResourceGet).toHaveBeenCalledTimes(1);

      act(() => {
        docVis = 'hidden';
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => {
        firstRead.resolve({
          ref: {
            collectionId: 'plugin-results',
            kind: 'card',
            id: JSON.stringify(['sess-1', 'call-hidden-pending']),
          },
          revision: 'rev-pending-hidden',
          blocks: [
            {
              id: 'actions',
              primitive: 'plugin-card-actions',
              fallbackMarkdown: '',
              data: {
                pluginId: 'github',
                revision: 'rev-pending-hidden',
                pending: {
                  clickId: 'click-hidden-1',
                  actionId: 'actions:follow',
                  phase: 'pending',
                  label: 'Working...',
                },
                items: [{ id: 'actions:follow', label: 'Enable notifications', disabled: false }],
              },
            },
          ],
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(remoteResourceGet).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(PLUGIN_PENDING_RECONCILE_MS + 1_000);
      });
      expect(remoteResourceGet).toHaveBeenCalledTimes(1);

      await act(async () => {
        docVis = 'visible';
        document.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(remoteResourceGet).toHaveBeenCalledTimes(2);
      expect(container?.querySelector('[data-rev]')?.getAttribute('data-rev')).toBe(
        'rev-cleared-on-return',
      );
    } finally {
      mount(<div />);
      if (originalVis) {
        Object.defineProperty(document, 'visibilityState', originalVis);
      } else {
        delete (document as { visibilityState?: string }).visibilityState;
      }
      store.dispose();
    }
  });

  it('keeps actions locked across mid-flight revision changes, refreshes overdue cached PR cards on remount, and filters empty-provider fallback models with busy indicator', async () => {
    vi.useFakeTimers();
    const invokeFlight = createDeferred<{ effects: never[] }>();
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_dev, req) => {
      if (req.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-lock-rev' } };
      }
      if (req.collectionId === 'plugin-results') {
        return invokeFlight.promise;
      }
      return { effects: [] };
    });

    const cardProps = (revision: string) => ({
      data: {
        pluginId: 'github',
        revision,
        items: [{ id: 'actions:follow', label: 'Enable notifications', disabled: false }],
      },
      deviceId: 'dev-lock-rev',
      sessionId: 'sess-1',
      callId: 'call-lock-rev',
      online: true,
      visible: true,
      fallbackText: 'Deploy Staging',
    });

    mount(<PluginCardActions {...cardProps('rev-1')} />);
    const btn = container?.querySelector('button') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);

    await act(async () => {
      btn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((container?.querySelector('button') as HTMLButtonElement).disabled).toBe(true);

    mount(<PluginCardActions {...cardProps('rev-2')} />);
    expect((container?.querySelector('button') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      invokeFlight.resolve({ effects: [] });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((container?.querySelector('button') as HTMLButtonElement).disabled).toBe(false);

    let prCalls = 0;
    const store: GhostCardStore = createGhostCardStore({
      remoteResourceGet: vi.fn(async () => {
        prCalls += 1;
        return {
          ref: {
            collectionId: 'plugin-results',
            kind: 'card',
            id: JSON.stringify(['sess-1', 'call-pr-reopen']),
          },
          revision: `rev-pr-${prCalls}`,
          blocks: [
            {
              id: 'actions',
              primitive: 'plugin-card-actions',
              fallbackMarkdown: '',
              data: {
                pluginId: 'github',
                revision: `rev-pr-${prCalls}`,
                items: [
                  {
                    id: 'link:0',
                    label: 'PR #482',
                    url: 'https://github.com/makecindy/cindy/pull/482',
                    prState: 'open',
                    disabled: false,
                  },
                ],
              },
            },
          ],
        };
      }),
      remoteResourceList: vi.fn(async () => ({ items: [] })),
      subscribeEvents: () => () => undefined,
    });

    function PrReopenProbe() {
      const card = usePluginResultCard({
        deviceId: 'dev-pr-reopen',
        sessionId: 'sess-1',
        callId: 'call-pr-reopen',
        online: true,
        visible: true,
        store,
      });
      return <div data-rev={card.revision ?? ''} />;
    }

    mount(<PrReopenProbe />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(prCalls).toBe(1);

    mount(<div />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PLUGIN_RESOURCE_PR_REFRESH_MS + 5_000);
    });
    mount(<PrReopenProbe />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(prCalls).toBe(2);

    let backoffCalls = 0;
    const backoffStore: GhostCardStore = createGhostCardStore({
      remoteResourceGet: vi.fn(async () => {
        backoffCalls += 1;
        if (backoffCalls === 1) {
          return {
            ref: {
              collectionId: 'plugin-results',
              kind: 'card',
              id: JSON.stringify(['sess-1', 'call-pr-backoff']),
            },
            revision: 'rev-pr-bo-1',
            blocks: [
              {
                id: 'actions',
                primitive: 'plugin-card-actions',
                fallbackMarkdown: '',
                data: {
                  pluginId: 'github',
                  revision: 'rev-pr-bo-1',
                  items: [
                    {
                      id: 'link:0',
                      label: 'PR #482',
                      url: 'https://github.com/makecindy/cindy/pull/482',
                      prState: 'open',
                      disabled: false,
                    },
                  ],
                },
              },
            ],
          };
        }
        throw new Error('Temporary PR error');
      }),
      remoteResourceList: vi.fn(async () => ({ items: [] })),
      subscribeEvents: () => () => undefined,
    });
    function PrBackoffProbe() {
      const card = usePluginResultCard({
        deviceId: 'dev-pr-backoff',
        sessionId: 'sess-1',
        callId: 'call-pr-backoff',
        online: true,
        visible: true,
        store: backoffStore,
      });
      return <div data-rev={card.revision ?? ''} />;
    }
    mount(<PrBackoffProbe />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(backoffCalls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PLUGIN_RESOURCE_PR_REFRESH_MS);
    });
    expect(backoffCalls).toBe(2);

    mount(<div />);
    mount(<PrBackoffProbe />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(backoffCalls).toBe(2);

    mount(<div />);
    store.dispose();
    backoffStore.dispose();

    vi.spyOn(runnerCatalogModule, 'useRunnerModelCatalog').mockReturnValue({
      loading: false,
      catalog: {
        primaryItems: [
          {
            id: 'fallback-empty-provider',
            displayName: 'Unknown Fallback',
            providerId: '',
            providerName: '',
            modelId: 'mystery-model',
            defaultHarness: 'claude-code',
            harnesses: [{ id: 'claude-code', label: 'Claude Code', wireModelId: 'mystery-model' }],
            offline: false,
          },
          {
            id: 'real-provider',
            displayName: 'Claude Sonnet',
            providerId: 'anthropic',
            providerName: 'Anthropic',
            modelId: 'claude-sonnet-4-6',
            defaultHarness: 'claude-code',
            harnesses: [
              { id: 'claude-code', label: 'Claude Code', wireModelId: 'claude-sonnet-4-6' },
            ],
            offline: false,
          },
        ],
        otherItems: [],
      },
    } as unknown as ReturnType<typeof runnerCatalogModule.useRunnerModelCatalog>);

    mount(
      <GhostCardPolledModelPicker
        deviceId="dev-1"
        request={{
          requestId: 'mp-busy',
          pluginId: 'github',
          ghostName: 'GitHub',
          allowRemote: false,
          expiresAt: Date.now() + 60_000,
        }}
        busy
        onAnswer={vi.fn()}
      />,
    );
    const options = Array.from(document.body.querySelectorAll('[role="option"]'));
    expect(options.length).toBe(1);
    expect(options[0]?.textContent).toContain('Claude Sonnet');
    expect(document.body.querySelector('.nara-gcard-modal-busy[role="status"]')).not.toBeNull();
  });

  it('shows card-level running progress when a mid-flight revision replaces the clicked action', async () => {
    const invokeFlight = createDeferred<{ effects: never[] }>();
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_dev, req) => {
      if (req.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-orphan-busy' } };
      }
      if (req.collectionId === 'plugin-results') {
        return invokeFlight.promise;
      }
      return { effects: [] };
    });

    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-1',
          items: [{ id: 'actions:follow', label: 'Enable notifications', disabled: false }],
        }}
        deviceId="dev-orphan-busy"
        sessionId="sess-1"
        callId="call-orphan-busy"
        online
        visible
        fallbackText="Deploy Staging"
      />,
    );

    const btn = container?.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      btn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container?.querySelector('.nara-gcard-pending-bar')).toBeNull();

    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-2',
          items: [{ id: 'actions:other', label: 'Different action', disabled: false }],
        }}
        deviceId="dev-orphan-busy"
        sessionId="sess-1"
        callId="call-orphan-busy"
        online
        visible
        fallbackText="Deploy Staging"
      />,
    );

    const pendingBar = container?.querySelector('.nara-gcard-pending-bar[role="status"]');
    expect(pendingBar).not.toBeNull();
    expect(pendingBar?.querySelector('.nara-gcard-breathe-dot')).not.toBeNull();
    expect((container?.querySelector('button') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      invokeFlight.resolve({ effects: [] });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container?.querySelector('.nara-gcard-pending-bar')).toBeNull();
    expect((container?.querySelector('button') as HTMLButtonElement).disabled).toBe(false);

    const clearFlight = createDeferred<{ effects: never[] }>();
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_dev, req) => {
      if (req.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-clear-hide' } };
      }
      if (req.collectionId === 'plugin-results') {
        return clearFlight.promise;
      }
      return { effects: [] };
    });

    const modelCardData = (revision: string, clearSelected: boolean) => ({
      pluginId: 'github',
      revision,
      prSettings: { title: 'PR Settings', lines: [] },
      items: [
        {
          id: 'prset:modelPick',
          label: 'Follow model',
          disabled: false,
          displayParts: ['Claude Opus'],
          clearAction: {
            id: 'prset:modelTask',
            label: 'Follow current task',
            selected: clearSelected,
          },
        },
      ],
    });

    mount(
      <PluginCardActions
        data={modelCardData('rev-clr-1', false)}
        deviceId="dev-orphan-busy"
        sessionId="sess-1"
        callId="call-clear-hide"
        online
        visible
        fallbackText="#482 PR"
      />,
    );
    const clearBtn = container?.querySelector(
      'button[aria-label="Follow current task"]',
    ) as HTMLButtonElement;
    expect(clearBtn).not.toBeNull();

    await act(async () => {
      clearBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container?.querySelector('.nara-gcard-pending-bar')).toBeNull();

    mount(
      <PluginCardActions
        data={modelCardData('rev-clr-2', true)}
        deviceId="dev-orphan-busy"
        sessionId="sess-1"
        callId="call-clear-hide"
        online
        visible
        fallbackText="#482 PR"
      />,
    );
    expect(container?.querySelector('button[aria-label="Follow current task"]')).toBeNull();
    const clearPendingBar = container?.querySelector('.nara-gcard-pending-bar[role="status"]');
    expect(clearPendingBar).not.toBeNull();
    expect(clearPendingBar?.querySelector('.nara-gcard-breathe-dot')).not.toBeNull();

    await act(async () => {
      clearFlight.resolve({ effects: [] });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container?.querySelector('.nara-gcard-pending-bar')).toBeNull();

    vi.useFakeTimers();
    const ackFlight = createDeferred<{ effects: never[] }>();
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_dev, req) => {
      if (req.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-ack-midflight' } };
      }
      if (req.collectionId === 'plugin-results') {
        return ackFlight.promise;
      }
      return { effects: [] };
    });

    const ackCardProps = (pending?: {
      clickId: string;
      actionId: string;
      phase: 'pending';
    }) => ({
      data: {
        pluginId: 'github',
        revision: 'rev-same',
        ...(pending ? { pending } : {}),
        items: [{ id: 'actions:follow', label: 'Enable notifications', disabled: false }],
      },
      deviceId: 'dev-orphan-busy',
      sessionId: 'sess-1',
      callId: 'call-ack-midflight',
      online: true,
      visible: true,
      fallbackText: 'Deploy Staging',
    });

    mount(<PluginCardActions {...ackCardProps()} />);
    const ackBtn = container?.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      ackBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((container?.querySelector('button') as HTMLButtonElement).disabled).toBe(true);

    mount(
      <PluginCardActions
        {...ackCardProps({
          clickId: 'click-ack-mid-1',
          actionId: 'actions:follow',
          phase: 'pending',
        })}
      />,
    );
    mount(<PluginCardActions {...ackCardProps()} />);
    expect((container?.querySelector('button') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      ackFlight.resolve({ effects: [] });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((container?.querySelector('button') as HTMLButtonElement).disabled).toBe(false);

    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-loose-picker',
          pending: {
            clickId: 'click-loose-clr-1',
            actionId: 'prset:modelTask',
            phase: 'pending',
          },
          structured: {
            status: 'running',
          },
          items: [
            {
              id: 'prset:modelPick',
              label: 'Follow model',
              disabled: false,
              modelSelect: true,
              displayParts: ['Claude Opus'],
              clearAction: {
                id: 'prset:modelTask',
                label: 'Follow current task',
                selected: false,
              },
            },
          ],
        }}
        deviceId="dev-orphan-busy"
        sessionId="sess-1"
        callId="call-loose-picker"
        online
        visible
        fallbackText="Deploy Staging"
      />,
    );
    expect(container?.querySelector('.nara-gcard-structured')).not.toBeNull();
    const looseClearBtn = container?.querySelector(
      'button[aria-label="Follow current task"]',
    ) as HTMLButtonElement;
    expect(looseClearBtn).not.toBeNull();
    expect(looseClearBtn.classList.contains('is-busy')).toBe(true);
    expect(container?.querySelector('.nara-gcard-pending-bar')).toBeNull();
  });

  it('preserves distinct anchored media, fallback suppression, and collapses empty spawn wrappers without unmounting', async () => {
    clearGhostCardCache();
    const rootUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const anchoredUrl = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    const spawnUrl = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    let spawnFetchCount = 0;

    vi.spyOn(api, 'subscribeEvents').mockImplementation(() => () => undefined);
    vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async () => ({
      url: 'blob:test-anchored',
      mimeType: 'image/png',
      size: 12,
    }));
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async (_dev, req) => {
      const collectionId = req.ref?.collectionId ?? req.collectionId;
      const id = req.ref?.id ?? req.id ?? '';
      if (collectionId === 'plugin-identities') {
        return {
          ref: { collectionId: 'plugin-identities', kind: 'plugin', id },
          revision: 'id-1',
          blocks: [{ id: 'name', primitive: 'text', fallbackMarkdown: 'Media' }],
        };
      }
      if (id === JSON.stringify(['sess-dedupe', 'call-root-media'])) {
        return {
          ref: { collectionId: 'plugin-results', kind: 'card', id },
          revision: 'rev-root',
          blocks: [
            {
              id: 'img-root',
              primitive: 'image',
              fallbackMarkdown: '',
              data: { url: rootUrl },
            },
          ],
        };
      }
      if (id === JSON.stringify(['sess-dedupe', 'call-root-media::sp:1'])) {
        spawnFetchCount += 1;
        return {
          ref: { collectionId: 'plugin-results', kind: 'card', id },
          revision: 'rev-spawn',
          blocks: [
            {
              id: 'spawn-img',
              primitive: 'image',
              fallbackMarkdown: '',
              data: { url: spawnUrl },
            },
          ],
        };
      }
      return null;
    });
    vi.spyOn(api, 'remoteResourceList').mockImplementation(async () => ({
      items: [
        {
          ref: {
            collectionId: 'plugin-results',
            kind: 'card',
            id: JSON.stringify(['sess-dedupe', 'call-root-media::sp:1']),
          },
          revision: 'rev-spawn',
          blocks: [],
        },
      ],
    }));

    const mediaContext = {
      executorId: 'dev-dedupe',
      executorOnline: true,
      sessionId: 'sess-dedupe',
    };

    function RegistryProbe() {
      const records = useGhostCardDisplayRecords(['call-root-media']);
      const rec = records['call-root-media'];
      return (
        <div
          data-probe-state={rec?.state ?? 'none'}
          data-probe-media={rec ? [...rec.mediaUrls].join(',') : ''}
        />
      );
    }

    const renderTree = (assistantRenderedMediaUrls: string[]) => (
      <GhostCardRegistryProvider scopeKey="sess-dedupe">
        <GhostToolCard
          item={{
            kind: 'ghost_card',
            key: 'gc-dedupe',
            callId: 'call-root-media',
            pluginId: 'media',
            placement: 'inline',
            anchoredMedia: [{ kind: 'image', url: anchoredUrl }],
            assistantRenderedMediaUrls,
          }}
          executorId="dev-dedupe"
          executorOnline
          sessionId="sess-dedupe"
          visible
          mediaContext={mediaContext}
          onPreviewImage={vi.fn()}
        />
        <RegistryProbe />
      </GhostCardRegistryProvider>
    );

    try {
      mount(renderTree([rootUrl]));
      await act(async () => {
        for (let i = 0; i < 20; i += 1) {
          await Promise.resolve();
        }
      });

      expect(container?.querySelector('.nara-gcard-anchored-media')).not.toBeNull();
      expect(container?.querySelector('.nara-gcard-root .nara-gcard-surface')).toBeNull();
      expect(container?.querySelector('.nara-gcard-anchor')?.classList.contains('is-empty')).toBe(
        false,
      );
      const spawnBefore = container?.querySelector('.nara-gcard-spawn-child');
      expect(spawnBefore).not.toBeNull();
      expect(spawnFetchCount).toBe(1);

      mount(renderTree([rootUrl, anchoredUrl]));
      await act(async () => {
        for (let i = 0; i < 20; i += 1) {
          await Promise.resolve();
        }
      });

      expect(container?.querySelector('.nara-gcard-root')).toBeNull();
      const spawnAfter = container?.querySelector('.nara-gcard-spawn-child');
      expect(spawnAfter).toBe(spawnBefore);
      expect(spawnFetchCount).toBe(1);
      expect(container?.querySelector('.nara-gcard-anchor')?.classList.contains('is-empty')).toBe(
        false,
      );
      const probe = container?.querySelector('[data-probe-state]');
      expect(probe?.getAttribute('data-probe-state')).toBe('none');
      expect(probe?.getAttribute('data-probe-media')).toBe(rootUrl);

      mount(renderTree([rootUrl, anchoredUrl, spawnUrl]));
      await act(async () => {
        for (let i = 0; i < 20; i += 1) {
          await Promise.resolve();
        }
      });

      expect(container?.querySelector('.nara-gcard-spawn-child')).toBeNull();
      expect(container?.querySelector('.nara-gcard-anchor')?.classList.contains('is-empty')).toBe(
        true,
      );
      expect(spawnFetchCount).toBe(1);

      mount(renderTree([rootUrl, anchoredUrl]));
      await act(async () => {
        for (let i = 0; i < 20; i += 1) {
          await Promise.resolve();
        }
      });

      expect(container?.querySelector('.nara-gcard-spawn-child')).not.toBeNull();
      expect(container?.querySelector('.nara-gcard-anchor')?.classList.contains('is-empty')).toBe(
        false,
      );
      expect(spawnFetchCount).toBe(1);
    } finally {
      mount(<div />);
      clearGhostCardCache();
    }
  });

  it('keeps PluginCardActions mounted across mid-flight revisions that empty actions on a deduplicated media card', async () => {
    clearGhostCardCache();
    const rootUrl = `cindy-media://blobs/${'d'.repeat(64)}.png`;
    let cardRevision: 'rev-1' | 'rev-2' | 'rev-3' = 'rev-1';
    const invokeFlight = createDeferred<{ effects: never[] }>();
    const closedPages: string[] = [];
    let emitDelayedConfirm = false;

    vi.spyOn(api, 'subscribeEvents').mockImplementation(() => () => undefined);
    vi.spyOn(api, 'remoteResourceList').mockImplementation(async () => ({ items: [] }));
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_dev, req) => {
      if (req.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-keep-alive' } };
      }
      if (req.actionId === 'poll') {
        return {
          effects: [],
          result: {
            events: [],
            notifications: [],
            confirms: emitDelayedConfirm
              ? [
                  {
                    id: 'cfm-delayed',
                    pluginId: 'media',
                    title: 'Confirm upscale',
                    message: 'Proceed with render?',
                  },
                ]
              : [],
          },
        };
      }
      if (req.actionId === 'close') {
        closedPages.push((req.input as { pageId?: string }).pageId ?? '');
        return { effects: [] };
      }
      if (req.collectionId === 'plugin-results') {
        return invokeFlight.promise;
      }
      return { effects: [] };
    });
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async (_dev, req) => {
      const collectionId = req.ref?.collectionId ?? req.collectionId;
      const id = req.ref?.id ?? req.id ?? '';
      if (collectionId === 'plugin-identities') {
        return {
          ref: { collectionId: 'plugin-identities', kind: 'plugin', id },
          revision: 'id-1',
          blocks: [{ id: 'name', primitive: 'text', fallbackMarkdown: 'Media' }],
        };
      }
      if (id === JSON.stringify(['sess-keep', 'call-keep'])) {
        const items =
          cardRevision === 'rev-1'
            ? [{ id: 'media:upscale', label: 'Upscale', disabled: false }]
            : cardRevision === 'rev-2'
              ? []
              : [{ id: 'media:download', label: 'Download', disabled: false }];
        return {
          ref: { collectionId: 'plugin-results', kind: 'card', id },
          revision: cardRevision,
          blocks: [
            { id: 'img-1', primitive: 'image', fallbackMarkdown: '', data: { url: rootUrl } },
            {
              id: 'actions',
              primitive: 'plugin-card-actions',
              fallbackMarkdown: '',
              data: { pluginId: 'media', revision: cardRevision, items },
            },
          ],
        };
      }
      return null;
    });

    try {
      mount(
        <GhostToolCard
          item={{
            kind: 'ghost_card',
            key: 'gc-keep',
            callId: 'call-keep',
            pluginId: 'media',
            placement: 'inline',
            assistantRenderedMediaUrls: [rootUrl],
          }}
          executorId="dev-keep"
          executorOnline
          sessionId="sess-keep"
          visible
          mediaContext={{ executorId: 'dev-keep', executorOnline: true, sessionId: 'sess-keep' }}
          onPreviewImage={vi.fn()}
        />,
      );
      await act(async () => {
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
      });

      const upscaleBtn = container?.querySelector('button.nara-gcard-btn') as HTMLButtonElement;
      expect(upscaleBtn).not.toBeNull();

      await act(async () => {
        upscaleBtn.click();
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      });
      expect(closedPages).toEqual([]);

      cardRevision = 'rev-2';
      await act(async () => {
        ghostCardStore.handleRemoteResourcesChanged('dev-keep', 'plugin-results');
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
      });

      expect(container?.querySelector('.nara-gcard-surface')).not.toBeNull();
      expect(container?.querySelector('button.nara-gcard-btn')).toBeNull();
      expect(container?.querySelector('.nara-gcard-pending-bar[role="status"]')).not.toBeNull();
      expect(closedPages).toEqual([]);

      emitDelayedConfirm = true;
      await act(async () => {
        invokeFlight.resolve({ effects: [] });
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
      });
      expect(closedPages).toEqual([]);
      expect(container?.querySelector('.nara-gcard-pill')).toBeNull();
      expect(container?.querySelector('.nara-gcard-anchor')?.classList.contains('is-empty')).toBe(
        true,
      );
      expect(
        container?.querySelector('.nara-gcard-root')?.classList.contains('is-lease-only'),
      ).toBe(true);
      expect(document.body.textContent).toContain('Confirm upscale');

      cardRevision = 'rev-3';
      await act(async () => {
        ghostCardStore.handleRemoteResourcesChanged('dev-keep', 'plugin-results');
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
      });
      const downloadBtn = container?.querySelector('button.nara-gcard-btn') as HTMLButtonElement;
      expect(downloadBtn).not.toBeNull();
      expect(downloadBtn.disabled).toBe(false);
    } finally {
      mount(<div />);
      clearGhostCardCache();
    }
  });

  it('resolves cross-device and bare session links without external icon or RPC in generic and structured cards', () => {
    const invokeSpy = vi.spyOn(api, 'remoteResourceInvoke');
    const onNavigate = vi.fn();

    mount(
      <NaraLinkNavigationProvider onNavigate={onNavigate}>
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision: 'rev-1',
            items: [
              {
                id: 'link:remote',
                label: 'Open remote follow-up',
                url: 'cindy://session/remote-task?device=studio',
                disabled: false,
              },
              {
                id: 'link:local',
                label: 'Open local follow-up',
                url: 'cindy://session/local-task',
                disabled: false,
              },
            ],
          }}
          deviceId="macbook"
          sessionId="sess-1"
          callId="call-generic-links"
          online
          visible
          fallbackText="#18176 PR"
        />
      </NaraLinkNavigationProvider>,
    );

    const genericLinks = [...container!.querySelectorAll<HTMLAnchorElement>('a.nara-gcard-btn')];
    expect(genericLinks).toHaveLength(2);
    expect(genericLinks[0]?.getAttribute('href')).toBe('/threads/studio/remote-task');
    expect(genericLinks[0]?.getAttribute('target')).toBeNull();
    expect(genericLinks[0]?.querySelector('svg')).toBeNull();
    expect(genericLinks[1]?.getAttribute('href')).toBe('/threads/macbook/local-task');
    expect(genericLinks[1]?.getAttribute('target')).toBeNull();
    expect(genericLinks[1]?.querySelector('svg')).toBeNull();

    act(() => {
      genericLinks[0]!.click();
    });
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(invokeSpy).not.toHaveBeenCalled();

    mount(
      <NaraLinkNavigationProvider onNavigate={onNavigate}>
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision: 'rev-2',
            items: [
              {
                id: 'link:row-remote',
                label: 'Remote worker',
                url: 'cindy://session/remote-task?device=studio',
                disabled: false,
                zone: 'details',
              },
              {
                id: 'link:row-local',
                label: 'Local worker',
                url: 'cindy://session/local-task',
                disabled: false,
                zone: 'details',
              },
            ],
            structured: {
              status: 'success',
              details: [
                { row: { level: 1, lines: ['Remote worker'], action: 'link:row-remote' } },
                { row: { level: 1, lines: ['Local worker'], action: 'link:row-local' } },
              ],
            },
          }}
          deviceId="macbook"
          sessionId="sess-1"
          callId="call-struct-links"
          online
          visible
          fallbackText="Workflow"
        />
      </NaraLinkNavigationProvider>,
    );

    const rowLinks = [...container!.querySelectorAll<HTMLAnchorElement>('a.nara-gcard-row-link')];
    expect(rowLinks).toHaveLength(2);
    expect(rowLinks[0]?.getAttribute('href')).toBe('/threads/studio/remote-task');
    expect(rowLinks[0]?.getAttribute('target')).toBeNull();
    expect(rowLinks[0]?.querySelector('svg.lucide-external-link')).toBeNull();
    expect(rowLinks[0]?.querySelector('.nara-gcard-row-chevron')).not.toBeNull();
    expect(rowLinks[1]?.getAttribute('href')).toBe('/threads/macbook/local-task');
    expect(rowLinks[1]?.getAttribute('target')).toBeNull();
    expect(invokeSpy).not.toHaveBeenCalled();
  });

  it('disables invalid card session links without falling through to raw cindy hrefs or remote RPC', () => {
    const invokeSpy = vi.spyOn(api, 'remoteResourceInvoke');
    const hostPeer = sharedTaskHostPeer('st-1', 'macbook');
    const invalidUrls = [
      ['local-reserved', 'cindy://session/remote-task?device=local'],
      ['scoped-device', `cindy://session/remote-task?device=${hostPeer}`],
      ['extra-query', 'cindy://session/remote-task?run=1'],
      ['extra-query-with-device', 'cindy://session/remote-task?device=studio&run=1'],
    ] as const;

    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-1',
          items: invalidUrls.map(([id, url]) => ({
            id: `link:${id}`,
            label: id,
            url,
            disabled: false,
          })),
        }}
        deviceId="macbook"
        sessionId="sess-1"
        callId="call-invalid-generic"
        online
        visible
        fallbackText="Invalid links"
      />,
    );

    expect(container!.querySelectorAll('a')).toHaveLength(0);
    const buttons = [...container!.querySelectorAll<HTMLButtonElement>('button.nara-gcard-btn')];
    expect(buttons).toHaveLength(invalidUrls.length);
    for (const button of buttons) {
      expect(button.disabled).toBe(true);
      act(() => {
        button.click();
      });
    }
    expect(invokeSpy).not.toHaveBeenCalled();

    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-2',
          items: invalidUrls.map(([id, url]) => ({
            id: `link:${id}`,
            label: id,
            url,
            disabled: false,
            zone: 'details',
          })),
          structured: {
            status: 'success',
            details: invalidUrls.map(([id]) => ({
              row: { level: 1, lines: [id], action: `link:${id}` },
            })),
          },
        }}
        deviceId="macbook"
        sessionId="sess-1"
        callId="call-invalid-struct"
        online
        visible
        fallbackText="Invalid rows"
      />,
    );

    expect(container!.querySelectorAll('a')).toHaveLength(0);
    const staticRows = [
      ...container!.querySelectorAll<HTMLElement>('.nara-gcard-row-static.is-disabled'),
    ];
    expect(staticRows).toHaveLength(invalidUrls.length);
    for (const row of staticRows) {
      expect(row.getAttribute('aria-disabled')).toBe('true');
      expect(row.querySelector('.nara-gcard-row-chevron')).toBeNull();
    }
    expect(invokeSpy).not.toHaveBeenCalled();
  });

  it('guards bare links and task intents on scoped peers while still resolving explicit target devices', async () => {
    vi.useFakeTimers();
    const hostPeer = sharedTaskHostPeer('st-1', 'macbook');
    const onNavigate = vi.fn();
    const onToast = vi.fn();
    const acked: string[] = [];
    const viewerBuddy = {
      id: 'viewer-mac::tap',
      botId: 'tap',
      executorId: 'viewer-mac',
      executorName: 'Viewer Mac',
      executorOnline: true,
      name: 'Tap',
      description: null,
      avatar: null,
      avatarColor: null,
      status: 'active',
      canonicalSessionId: 'local-task',
      canonicalThreadId: 'viewer-mac::local-task',
      sessionIds: ['local-task'],
      lastActivityAt: 200,
      running: false,
      needsYou: false,
    };

    const invokeSpy = vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_d, req) => {
      if (req.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-scoped' } };
      }
      if (req.actionId === 'poll') {
        return {
          effects: [],
          result: {
            events: [],
            notifications: [],
            confirms: [],
            intents: [
              {
                id: 'int-task-scoped',
                pluginId: 'github',
                ghostName: 'GitHub',
                kind: 'task',
                taskId: 'local-task',
              },
            ],
          },
        };
      }
      if (req.actionId === 'intent:ack') {
        acked.push((req.input as { intentId?: string }).intentId ?? '');
      }
      return { effects: [] };
    });

    mount(
      <BuddyLookupContext.Provider value={[viewerBuddy]}>
        <NaraLinkNavigationProvider onNavigate={onNavigate}>
          <PluginCardActions
            data={{
              pluginId: 'github',
              revision: 'rev-1',
              items: [
                {
                  id: 'link:bare',
                  label: 'Host local task',
                  url: 'cindy://session/local-task',
                  disabled: false,
                  zone: 'details',
                },
                {
                  id: 'link:explicit',
                  label: 'Explicit studio task',
                  url: 'cindy://session/remote-task?device=studio',
                  disabled: false,
                  zone: 'details',
                },
                {
                  id: 'act:open-task',
                  label: 'Open via intent',
                  disabled: false,
                },
              ],
              structured: {
                status: 'success',
                details: [
                  { row: { level: 1, lines: ['Host local task'], action: 'link:bare' } },
                  { row: { level: 1, lines: ['Explicit studio task'], action: 'link:explicit' } },
                ],
              },
            }}
            deviceId={hostPeer}
            sessionId="sess-shared"
            callId="call-scoped"
            online
            visible
            fallbackText="Shared card"
            onToast={onToast}
          />
        </NaraLinkNavigationProvider>
      </BuddyLookupContext.Provider>,
    );

    const disabledBareRow = container!.querySelector<HTMLElement>(
      '.nara-gcard-row-static.is-disabled',
    );
    expect(disabledBareRow?.textContent).toContain('Host local task');
    expect(disabledBareRow?.getAttribute('aria-disabled')).toBe('true');
    expect(disabledBareRow?.querySelector('.nara-gcard-row-chevron')).toBeNull();

    const explicitLink = container!.querySelector<HTMLAnchorElement>('a.nara-gcard-row-link');
    expect(explicitLink?.textContent).toContain('Explicit studio task');
    expect(explicitLink?.getAttribute('href')).toBe('/threads/studio/remote-task');

    const intentBtn = container!.querySelector<HTMLButtonElement>('button.nara-gcard-btn')!;
    expect(intentBtn.textContent).toContain('Open via intent');
    await act(async () => {
      intentBtn.click();
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(onNavigate).not.toHaveBeenCalled();
    expect(acked.filter((id) => id === 'int-task-scoped')).toHaveLength(1);
    expect(onToast).toHaveBeenCalledWith('Available in desktop app', 'info');
    expect(
      invokeSpy.mock.calls.filter(
        ([, req]) => req.collectionId === 'plugin-results' && req.actionId === 'link:bare',
      ),
    ).toHaveLength(0);

    mount(
      <BuddyLookupContext.Provider value={[viewerBuddy]}>
        <NaraLinkNavigationProvider onNavigate={onNavigate}>
          <PluginCardActions
            data={{
              pluginId: 'github',
              revision: 'rev-2',
              items: [
                {
                  id: 'link:bare-generic',
                  label: 'Host local button',
                  url: 'cindy://session/local-task',
                  disabled: false,
                },
                {
                  id: 'link:explicit-generic',
                  label: 'Explicit studio button',
                  url: 'cindy://session/remote-task?device=studio',
                  disabled: false,
                },
              ],
            }}
            deviceId={hostPeer}
            sessionId="sess-shared"
            callId="call-scoped-generic"
            online
            visible
            fallbackText="Shared generic card"
          />
        </NaraLinkNavigationProvider>
      </BuddyLookupContext.Provider>,
    );

    const genericDisabled = container!.querySelector<HTMLButtonElement>('button.nara-gcard-btn');
    expect(genericDisabled?.textContent).toContain('Host local button');
    expect(genericDisabled?.disabled).toBe(true);
    const genericExplicit = container!.querySelector<HTMLAnchorElement>('a.nara-gcard-btn');
    expect(genericExplicit?.textContent).toContain('Explicit studio button');
    expect(genericExplicit?.getAttribute('href')).toBe('/threads/studio/remote-task');
    expect(genericExplicit?.getAttribute('target')).toBeNull();
  });

  it('acknowledges task intents once when navigating or falling back to desktop toast', async () => {
    vi.useFakeTimers();
    const onNavigate = vi.fn();
    const onToast = vi.fn();
    const acked: string[] = [];

    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_d, req) => {
      if (req.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-task-intent' } };
      }
      if (req.actionId === 'poll') {
        return {
          effects: [],
          result: {
            events: [],
            notifications: [],
            confirms: [],
            intents: [
              {
                id: 'int-task-ok',
                pluginId: 'github',
                ghostName: 'GitHub',
                kind: 'task',
                taskId: 'sess-next',
              },
            ],
          },
        };
      }
      if (req.actionId === 'intent:ack') {
        acked.push((req.input as { intentId?: string }).intentId ?? '');
      }
      return { effects: [] };
    });

    mount(
      <NaraLinkNavigationProvider onNavigate={onNavigate}>
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision: 'rev-1',
            items: [{ id: 'act:go', label: 'Open task', disabled: false }],
          }}
          deviceId="macbook"
          sessionId="sess-1"
          callId="call-intent-nav"
          online
          visible
          fallbackText="Task intent"
          onToast={onToast}
        />
      </NaraLinkNavigationProvider>,
    );

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button.nara-gcard-btn')!.click();
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(acked.filter((id) => id === 'int-task-ok')).toHaveLength(1);
    expect(onToast).not.toHaveBeenCalled();

    acked.length = 0;
    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'rev-2',
          items: [{ id: 'act:go', label: 'Open task', disabled: false }],
        }}
        deviceId="macbook"
        sessionId="sess-1"
        callId="call-intent-fallback"
        online
        visible
        fallbackText="Task intent fallback"
        onToast={onToast}
      />,
    );

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button.nara-gcard-btn')!.click();
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(acked.filter((id) => id === 'int-task-ok')).toHaveLength(1);
    expect(onToast).toHaveBeenCalledWith('Available in desktop app', 'info');
  });

  it('keeps URL-backed session links out of segmented action groups when IDs share a prefix', () => {
    const invokeSpy = vi.spyOn(api, 'remoteResourceInvoke');
    const onNavigate = vi.fn();

    mount(
      <NaraLinkNavigationProvider onNavigate={onNavigate}>
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision: 'rev-1',
            items: [
              {
                id: 'link:current',
                label: 'Current',
                selected: true,
                disabled: false,
                zone: 'details',
              },
              {
                id: 'link:1',
                label: 'Open remote follow-up',
                url: 'cindy://session/remote-task?device=studio',
                disabled: false,
                zone: 'details',
              },
              {
                id: 'link:2',
                label: 'Invalid local link',
                url: 'cindy://session/bad?device=local',
                disabled: false,
                zone: 'details',
              },
            ],
            structured: {
              status: 'success',
              details: [
                { action: 'link:current' },
                { action: 'link:1' },
                { action: 'link:2' },
              ],
            },
          }}
          deviceId="macbook"
          sessionId="sess-1"
          callId="call-segment-link"
          online
          visible
          fallbackText="Grouped links"
        />
      </NaraLinkNavigationProvider>,
    );

    expect(container!.querySelector('.nara-gcard-segmented')).toBeNull();
    const remoteLink = container!.querySelector<HTMLAnchorElement>('a.nara-gcard-btn');
    expect(remoteLink?.textContent).toContain('Open remote follow-up');
    expect(remoteLink?.getAttribute('href')).toBe('/threads/studio/remote-task');
    expect(remoteLink?.getAttribute('target')).toBeNull();
    act(() => {
      remoteLink!.click();
    });
    expect(onNavigate).toHaveBeenCalledTimes(1);

    const buttons = [...container!.querySelectorAll<HTMLButtonElement>('button.nara-gcard-btn')];
    const invalidBtn = buttons.find((b) => b.textContent?.includes('Invalid local link'));
    expect(invalidBtn?.disabled).toBe(true);
    expect(invokeSpy).not.toHaveBeenCalled();
  });

  it('aligns mail pendingSend countdown to second boundaries, pauses while hidden, and revalidates once on return after expiry', async () => {
    vi.useFakeTimers();
    const start = new Date('2026-12-12T00:00:00.000Z').getTime();
    vi.setSystemTime(start);
    const onRevalidate = vi.fn();
    const originalVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const originalHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    const setVis = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
      Object.defineProperty(document, 'hidden', { value: state === 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };

    try {
      mount(
        <PluginCardActions
          data={{
            pluginId: 'mail',
            revision: 'rev-mail-vis',
            items: [],
            mail: {
              accountId: 'acc-1',
              draftId: 'draft-vis',
              key: '22222222-2222-2222-2222-222222222222',
              state: 'sending',
              status: 'Sending…',
              sendLabel: 'Send',
              fromLabel: 'From',
              from: 'sender@example.com',
              attachments: [],
              fields: [
                { name: 'to', label: 'To', kind: 'text', value: 'reader@example.com' },
                { name: 'cc', label: 'Cc', kind: 'text', value: '' },
                { name: 'bcc', label: 'Bcc', kind: 'text', value: '' },
                { name: 'subject', label: 'Subject', kind: 'text', value: 'Hidden tab check' },
                { name: 'body', label: 'Body', kind: 'textarea', value: 'Body text' },
              ],
              pendingSend: {
                deadline: start + 5_400,
                label: 'Sending in {seconds}s',
                cancelLabel: 'Undo',
                sendNowLabel: 'Send now',
              },
            },
          }}
          deviceId="dev-1"
          sessionId="sess-1"
          callId="call-mail-vis"
          online
          visible
          hasExternalBody
          onRevalidate={onRevalidate}
        />,
      );

      expect(container?.textContent).toContain('Sending in 6s');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(399);
      });
      expect(container?.textContent).toContain('Sending in 6s');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(container?.textContent).toContain('Sending in 5s');

      act(() => setVis('hidden'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(container?.textContent).toContain('Sending in 5s');
      expect(onRevalidate).not.toHaveBeenCalled();

      act(() => setVis('visible'));
      expect(container?.textContent).toContain('Sending in 0s');
      expect(onRevalidate).toHaveBeenCalledTimes(1);

      act(() => setVis('hidden'));
      act(() => setVis('visible'));
      expect(onRevalidate).toHaveBeenCalledTimes(1);
    } finally {
      if (originalVis) Object.defineProperty(document, 'visibilityState', originalVis);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      if (originalHidden) Object.defineProperty(document, 'hidden', originalHidden);
      else delete (document as { hidden?: unknown }).hidden;
      document.dispatchEvent(new Event('visibilitychange'));
      vi.useRealTimers();
    }
  });
});
