// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

describe('ModelPicker asks before using another computer copy', () => {
  let container: HTMLDivElement;
  let root: Root;
  let onSelect: ReturnType<typeof vi.fn>;

  const render = (
    catalog: ModelPickerCatalog,
    opts: {
      contextKey?: string;
      disabled?: boolean;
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
            disabled={opts.disabled ?? false}
            homeDeviceName="Studio"
            currentSource={opts.currentSource ?? null}
            contextKey={opts.contextKey ?? 'thread-1'}
            onSelect={onSelect}
          />
        </I18nProvider>,
      );
    });
  };

  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

  const openAndChooseRemoteCopy = async (expectAsk = true, model = 'Opus 5.5') => {
    if (!container.querySelector('[role="listbox"]')) {
      act(() => {
        container.querySelector<HTMLButtonElement>('.nara-model-pill')!.click();
      });
    }
    const row = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((el) => el.textContent?.includes('MacBook') && el.textContent.includes(model));
    expect(row).toBeTruthy();
    act(() => {
      row!.click();
    });
    for (let tick = 0; tick < 20 && expectAsk && !dialog(); tick += 1) await settle();
    expect(dialog() !== null).toBe(expectAsk);
  };

  const dialog = () =>
    document.body.querySelector<HTMLElement>('[aria-labelledby="nara-ask-before-use-title"]');
  const dialogButton = (label: string) =>
    Array.from(dialog()!.querySelectorAll<HTMLButtonElement>('button')).find(
      (el) => el.textContent === label,
    )!;

  beforeAll(async () => {
    await import('./ThreadActionModals');
  }, 30_000);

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

  it('lists one entry when both computers share the login and uses it directly', async () => {
    render(catalogWith(true));
    act(() => {
      container.querySelector<HTMLButtonElement>('.nara-model-pill')!.click();
    });
    const rows = Array.from(container.querySelectorAll('[role="option"]')).map(
      (el) => el.textContent ?? '',
    );
    expect(rows.filter((text) => text.includes('Opus 5.5'))).toHaveLength(1);
    expect(rows.some((text) => text.includes('MacBook'))).toBe(false);
  });

  it('asks first, keeps the selection on cancel and switches on confirm', async () => {
    render(catalogWith(false));
    await openAndChooseRemoteCopy();
    expect(dialog()?.textContent).toContain('Use Claude on “MacBook”?');
    expect(dialog()?.textContent).toContain('Claude on “Studio” isn’t available right now.');
    expect(container.querySelector('[role="listbox"]')).toBeNull();

    act(() => {
      dialogButton('Keep as is').click();
    });
    expect(dialog()).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();

    await openAndChooseRemoteCopy();
    act(() => {
      dialogButton('Use it').click();
    });
    expect(dialog()).toBeNull();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]![0]).toMatchObject({ itemId: REMOTE_COPY });
  });

  it('cancels on Escape', async () => {
    render(catalogWith(false));
    await openAndChooseRemoteCopy();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(dialog()).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('drops the question when the task computer copy comes back', async () => {
    render(catalogWith(false));
    await openAndChooseRemoteCopy();
    expect(dialog()).not.toBeNull();
    render(catalogWith(true));
    expect(dialog()).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('drops the question when its reason goes away but the row stays', async () => {
    render(catalogWith(false, { remoteExtraModel: true }));
    await openAndChooseRemoteCopy(true, 'Haiku 5');
    render(catalogWith(true, { remoteExtraModel: true }));
    expect(dialog()).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('asks for a signed-out slot the task still names even when its model no longer resolves', async () => {
    const slot = { connected: false, source: 'builtin', subscriptionAccountKeys: undefined };
    render(catalogWith(false, { localClaude: slot }), { selection: null });
    await openAndChooseRemoteCopy(false);
    expect(onSelect).toHaveBeenCalledTimes(1);

    render(catalogWith(false, { localClaude: slot }), {
      selection: null,
      currentSource: { agentDeviceId: null, providerId: 'anthropic' },
    });
    await openAndChooseRemoteCopy(true);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('asks for a draft whose chosen local model vanished after sign-out', async () => {
    const before = catalogWith(true, { localClaude: { source: 'builtin' } });
    const chosen = selectionForItem(
      before.allItems.find((item) => item.id === 'model:anthropic:claude-opus-5-5')!,
    );
    render(before, { selection: chosen });
    const slot = { connected: false, source: 'builtin', subscriptionAccountKeys: undefined };
    render(catalogWith(false, { localClaude: slot }), { selection: chosen });
    await openAndChooseRemoteCopy(true);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('drops the question when the other computer goes offline', async () => {
    render(catalogWith(false));
    await openAndChooseRemoteCopy();
    const withoutRemote = catalogWith(false);
    const offline: ModelPickerCatalog = {
      ...withoutRemote,
      otherItems: withoutRemote.otherItems.filter((item) => item.agentDeviceId !== 'macbook'),
      allItems: withoutRemote.allItems.filter((item) => item.agentDeviceId !== 'macbook'),
      sources: { base: withoutRemote.sources!.base, others: [] },
    };
    render(offline);
    expect(dialog()).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('drops the question when the picker moves to another task or is disabled', async () => {
    render(catalogWith(false), { contextKey: 'thread-1' });
    await openAndChooseRemoteCopy();
    render(catalogWith(false), { contextKey: 'thread-2' });
    expect(dialog()).toBeNull();

    await openAndChooseRemoteCopy();
    render(catalogWith(false), { contextKey: 'thread-2', disabled: true });
    expect(dialog()).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('does not ask again for the copy the task already uses', async () => {
    const catalog = catalogWith(false);
    const selection = selectionForItem(catalog.allItems.find((item) => item.id === REMOTE_COPY)!);
    act(() => {
      root.render(
        <I18nProvider>
          <ModelPicker
            catalog={catalog}
            selection={selection}
            loading={false}
            disabled={false}
            homeDeviceName="Studio"
            onSelect={onSelect}
          />
        </I18nProvider>,
      );
    });
    await openAndChooseRemoteCopy(false);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});
