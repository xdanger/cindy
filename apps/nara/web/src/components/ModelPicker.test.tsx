// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import {
  buildModelPickerCatalog,
  selectionForItem,
  type ModelPickerCatalog,
  type ModelSelectionState,
} from '../modelPicker';
import type { RunnerMetaResponse } from '../types';
import { ModelPicker } from './ModelPicker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const claude = (overrides: Record<string, unknown> = {}) => ({
  id: 'anthropic',
  name: 'Claude',
  connected: true,
  subscriptionAccountKeys: ['anthropic:acct-1'],
  agents: ['claude-code'],
  routing: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
  models: {
    'claude-code': [
      {
        id: 'claude-opus-5-5',
        name: 'Opus 5.5',
        group: 'anthropic',
        efforts: ['medium'],
        defaultEffort: 'medium',
        contextWindow: 200_000,
      },
    ],
  },
  ...overrides,
});

const openai = {
  id: 'openai',
  name: 'OpenAI',
  connected: true,
  agents: ['codex'],
  routing: { codex: { wireProtocol: 'openai-responses' } },
  models: {
    codex: [
      {
        id: 'gpt-6.2-sol',
        name: 'GPT-6.2 Sol',
        group: 'gpt',
        efforts: ['medium'],
        defaultEffort: 'medium',
        contextWindow: 272_000,
      },
    ],
  },
};

const haiku = {
  id: 'claude-haiku-5',
  name: 'Haiku 5',
  group: 'anthropic',
  efforts: [],
  contextWindow: 200_000,
};

function catalogWith(
  localClaudeConnected: boolean,
  opts: { remoteExtraModel?: boolean; localClaude?: Record<string, unknown> } = {},
): ModelPickerCatalog {
  const remoteClaude = claude({ remoteInvocationEnabled: true });
  const remoteModels = remoteClaude.models as { 'claude-code': unknown[] };
  const meta: RunnerMetaResponse = {
    deviceId: 'studio',
    workdirs: [],
    agents: [
      { id: 'claude-code', name: 'Claude Code' },
      { id: 'codex', name: 'Codex' },
    ],
    providers: [
      claude(
        opts.localClaude ??
          (localClaudeConnected
            ? {}
            : { connected: false, subscriptionAccount: { source: 'oauth', reconnectRequired: true } }),
      ),
      openai,
    ],
    favorites: [],
    pluginEngines: [],
    remoteCatalogs: [
      {
        deviceId: 'macbook',
        deviceName: 'MacBook',
        providers: [
          opts.remoteExtraModel
            ? { ...remoteClaude, models: { 'claude-code': [...remoteModels['claude-code'], haiku] } }
            : remoteClaude,
        ],
        pluginEngines: [],
      },
    ],
  };
  return buildModelPickerCatalog(meta);
}

const REMOTE_COPY = 'remote:macbook:anthropic:claude-opus-5-5';

describe('ModelPicker lists another computer copy of a signed-out login with its reason', () => {
  let container: HTMLDivElement;
  let root: Root;
  let onSelect: ReturnType<typeof vi.fn>;

  const render = (
    catalog: ModelPickerCatalog,
    opts: {
      selection?: ModelSelectionState | null;
      currentSource?: { agentDeviceId: string | null; providerId: string } | null;
    } = {},
  ) => {
    const selection =
      opts.selection === undefined
        ? selectionForItem(catalog.allItems.find((item) => item.id === 'model:openai:gpt-6.2-sol')!)
        : opts.selection;
    act(() => {
      root.render(
        <I18nProvider>
          <ModelPicker
            catalog={catalog}
            selection={selection}
            loading={false}
            disabled={false}
            homeDeviceName="Studio"
            currentSource={opts.currentSource ?? null}
            onSelect={onSelect}
          />
        </I18nProvider>,
      );
    });
  };

  const rows = () => {
    if (!container.querySelector('[role="listbox"]')) {
      act(() => {
        container.querySelector<HTMLButtonElement>('.nara-model-pill')!.click();
      });
    }
    return Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]'));
  };
  const remoteRow = (model = 'Opus 5.5') =>
    rows().find((el) => el.textContent?.includes(model) && !el.textContent.includes('GPT'))!;
  const REASON = 'Claude on “Studio” isn’t available right now.';

  beforeEach(() => {
    if (!HTMLElement.prototype.scrollTo) {
      HTMLElement.prototype.scrollTo = () => {};
    }
    onSelect = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('lists one entry when both computers share the login', () => {
    render(catalogWith(true));
    const texts = rows().map((el) => el.textContent ?? '');
    expect(texts.filter((text) => text.includes('Opus 5.5'))).toHaveLength(1);
    expect(texts.some((text) => text.includes(REASON))).toBe(false);
  });

  it('shows why the other computer copy is listed and uses it directly', () => {
    render(catalogWith(false));
    const row = remoteRow();
    expect(row.querySelector('.nara-model-row-desc.is-wrapping')?.textContent).toBe(REASON);
    act(() => {
      row.click();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]![0]).toMatchObject({ itemId: REMOTE_COPY });
  });

  it('drops the reason once the task computer copy comes back', () => {
    render(catalogWith(false, { remoteExtraModel: true }));
    expect(remoteRow('Haiku 5').textContent).toContain(REASON);
    render(catalogWith(true, { remoteExtraModel: true }));
    expect(remoteRow('Haiku 5').textContent).not.toContain(REASON);
  });

  it('shows the reason for a signed-out slot the task still names', () => {
    const slot = { connected: false, source: 'builtin', subscriptionAccountKeys: undefined };
    render(catalogWith(false, { localClaude: slot }), { selection: null });
    expect(remoteRow().textContent).not.toContain(REASON);
    render(catalogWith(false, { localClaude: slot }), {
      selection: null,
      currentSource: { agentDeviceId: null, providerId: 'anthropic' },
    });
    expect(remoteRow().textContent).toContain(REASON);
  });

  it('keeps the reason for a draft whose chosen local model vanished after sign-out', () => {
    const before = catalogWith(true, { localClaude: { source: 'builtin' } });
    const chosen = selectionForItem(
      before.allItems.find((item) => item.id === 'model:anthropic:claude-opus-5-5')!,
    );
    render(before, { selection: chosen });
    const slot = { connected: false, source: 'builtin', subscriptionAccountKeys: undefined };
    render(catalogWith(false, { localClaude: slot }), { selection: chosen });
    expect(remoteRow().textContent).toContain(REASON);
  });
});
