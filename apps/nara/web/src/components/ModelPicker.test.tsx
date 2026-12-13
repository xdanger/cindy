// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, loadLocaleCatalog, LOCALE_STORAGE_KEY } from '../i18n';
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

describe('ModelPicker effort display order and unverified Pi context window hint', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    if (!HTMLElement.prototype.scrollTo) {
      HTMLElement.prototype.scrollTo = () => {};
    }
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

  const renderPicker = (catalog: ModelPickerCatalog, selection: ModelSelectionState) => {
    act(() => {
      root.render(
        <I18nProvider>
          <ModelPicker
            catalog={catalog}
            selection={selection}
            loading={false}
            disabled={false}
            open
            onSelect={() => {}}
          />
        </I18nProvider>,
      );
    });
  };

  it('orders known effort submenu options ascending and preserves lists containing unknown levels', () => {
    const makeCatalog = (efforts: string[]): ModelPickerCatalog => {
      const item = {
        id: 'model:relay:m1',
        section: 'other' as const,
        kind: 'builtin' as const,
        providerId: 'relay',
        providerName: 'Relay',
        modelId: 'm1',
        displayName: 'Relay Model',
        iconKind: 'other' as const,
        harnesses: [
          {
            id: 'codex' as const,
            label: 'Codex',
            wireModelId: 'm1',
            efforts,
            defaultEffort: efforts[0]!,
            supportsFastMode: false,
            supportsUltrafastMode: false,
          },
        ],
        defaultHarness: 'codex' as const,
        defaultEffort: efforts[0]!,
        defaultSpeed: false as const,
      };
      return {
        primaryItems: [],
        otherItems: [item],
        allItems: [item],
        hasPrimarySplit: false,
        availableAgents: [{ id: 'codex', label: 'Codex' }],
      };
    };

    const readSubmenuLabels = () => {
      const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('.nara-model-option-row'));
      const effortBtn = buttons.find((btn) => btn.textContent?.includes('Effort'))!;
      act(() => {
        effortBtn.click();
      });
      return Array.from(
        container.querySelectorAll<HTMLButtonElement>('.nara-model-detail-submenu .nara-model-subrow'),
      ).map((btn) => btn.textContent?.trim());
    };

    renderPicker(makeCatalog(['max', 'low', 'xhigh', 'minimal']), {
      itemId: 'model:relay:m1',
      harness: 'codex',
      effort: 'max',
      speed: false,
    });
    expect(readSubmenuLabels()).toEqual(['Minimal', 'Low', 'Extra high', 'Max']);

    renderPicker(makeCatalog(['high', 'adaptive', 'low']), {
      itemId: 'model:relay:m1',
      harness: 'codex',
      effort: 'high',
      speed: false,
    });
    expect(
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('.nara-model-detail-submenu .nara-model-subrow'),
      ).map((btn) => btn.textContent?.trim()),
    ).toEqual(['High', 'Adaptive', 'Low']);
  });

  it('shows the unverified context window hint only when a user Pi harness is unverified', () => {
    const catalog = buildModelPickerCatalog({
      deviceId: 'studio',
      workdirs: [],
      agents: [
        { id: 'codex', name: 'Codex' },
        { id: 'pi', name: 'Pi' },
      ],
      providers: [
        {
          id: 'custom',
          name: 'Custom Relay',
          source: 'user',
          connected: true,
          agents: ['codex', 'pi'],
          routing: { codex: {}, pi: {} },
          models: {
            codex: [{ id: 'relay-x', name: 'Relay X', efforts: [], contextWindow: 500_000 }],
            pi: [
              { id: 'relay-x', name: 'Relay X', efforts: [], contextWindow: 500_000 },
              {
                id: 'relay-verified',
                name: 'Relay Verified',
                efforts: [],
                contextWindow: 500_000,
                contextWindowVerified: true,
              },
            ],
          },
        },
      ],
      favorites: [],
      pluginEngines: [],
    });

    const multi = catalog.allItems.find((item) => item.modelId === 'relay-x')!;
    const verified = catalog.allItems.find((item) => item.modelId === 'relay-verified')!;
    const optionFor = (name: string) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]')).find((el) =>
        el.textContent?.includes(name),
      )!;

    renderPicker(catalog, { itemId: multi.id, harness: 'codex', effort: '', speed: false });
    expect(optionFor('Relay X').querySelector('.nara-model-window-hint')).toBeNull();
    expect(container.querySelector('.nara-model-detail-chip-muted')).toBeNull();

    renderPicker(catalog, { itemId: multi.id, harness: 'pi', effort: '', speed: false });
    const rowHint = optionFor('Relay X').querySelector('.nara-model-window-hint');
    expect(rowHint?.getAttribute('title')).toBe('Context window unverified');
    expect(rowHint?.getAttribute('aria-label')).toBe('Context window unverified');
    expect(container.querySelector('.nara-model-detail-chip-muted')?.textContent).toBe(
      'Context window unverified',
    );
    expect(container.querySelector('.nara-model-option-sub')?.textContent).toBe(
      'Context window unverified',
    );
    expect(optionFor('Relay Verified').querySelector('.nara-model-window-hint')).toBeNull();

    renderPicker(catalog, { itemId: verified.id, harness: 'pi', effort: '', speed: false });
    expect(container.querySelector('.nara-model-detail-chip-muted')).toBeNull();
    expect(container.querySelector('.nara-model-option-sub')).toBeNull();
  });

  it('renders localized persistent effort labels in effort submenu and pill without raw fallback', async () => {
    await loadLocaleCatalog('zh-CN');
    const catalog = buildModelPickerCatalog({
      deviceId: 'studio',
      workdirs: [],
      agents: [{ id: 'codex', name: 'Codex' }],
      providers: [
        {
          id: 'openai',
          name: 'OpenAI',
          connected: true,
          agents: ['codex'],
          routing: { codex: { wireProtocol: 'openai-responses' } },
          models: {
            codex: [
              {
                id: 'gpt-6.2-astra',
                name: 'GPT-6.2 Astra',
                efforts: ['persistent', 'low', 'medium', 'high', 'xhigh', 'ultra'],
                defaultEffort: 'high',
                contextWindow: 272_000,
              },
            ],
          },
        },
      ],
      favorites: [],
      pluginEngines: [],
    });
    const item = catalog.allItems.find((entry) => entry.modelId === 'gpt-6.2-astra')!;
    const selection: ModelSelectionState = {
      itemId: item.id,
      harness: 'codex',
      effort: 'persistent',
      speed: false,
    };

    const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const store = new Map<string, string>([[LOCALE_STORAGE_KEY, 'zh-CN']]);
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, String(v)),
        removeItem: (k: string) => void store.delete(k),
        clear: () => store.clear(),
        key: (i: number) => [...store.keys()][i] ?? null,
        get length() {
          return store.size;
        },
      },
    });
    try {
      act(() => {
        root.render(
          <I18nProvider>
            <ModelPicker
              catalog={catalog}
              selection={selection}
              loading={false}
              disabled={false}
              open
              onOpenChange={() => {}}
              onSelect={() => {}}
            />
          </I18nProvider>,
        );
      });

      expect(container.querySelector('.nara-model-pill')?.textContent).toContain('持久');
      expect(container.querySelector('.nara-model-pill')?.textContent).not.toMatch(/persistent/i);

      const effortTrigger = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.nara-model-option-row'),
      ).find((el) => el.textContent?.includes('持久'));
      expect(effortTrigger).toBeTruthy();

      act(() => {
        effortTrigger!.click();
      });

      const labels = Array.from(
        container.querySelectorAll('.nara-model-detail-submenu .nara-model-subrow span'),
      ).map((el) => el.textContent);
      expect(labels).toEqual(['低', '中', '高', '超高', '极致', '持久']);
    } finally {
      if (prevDescriptor) {
        Object.defineProperty(globalThis, 'localStorage', prevDescriptor);
      } else {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      }
    }
  });
});
