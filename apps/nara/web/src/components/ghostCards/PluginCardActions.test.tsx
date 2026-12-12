// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GHOST_CARD_PENDING_LEGACY_MS } from '@cindy/maker-shared/ghost-card-action';
import {
  GHOST_RESOURCE_RETRY_DELAYS_MS,
  PLUGIN_PENDING_RECONCILE_MS,
  createGhostCardStore,
  type GhostCardStore,
} from '../../ghostCards/ghostCardCache';
import { usePluginResultCard } from '../../ghostCards/useGhostCard';
import { I18nProvider } from '../../i18n';
import { api } from '../../api';
import * as runnerCatalogModule from '../../useRunnerModelCatalog';
import { GhostCardPolledModelPicker } from './GhostCardPopovers';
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
    expect(text).toContain('No open review threads');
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

    expect(container?.querySelector('.nara-gcard-badge.is-pending')).not.toBeNull();

    const btn = container!.querySelector('button')!;
    await act(async () => {
      btn.click();
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 80));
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
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 80));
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
    store.dispose();
  });

  it('queues multiple preview intents from a single poll and acknowledges each individually', async () => {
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
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 80));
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
});
