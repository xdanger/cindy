// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelPickerItem, PickerHarnessOption } from '../modelPicker';
import { I18nProvider } from '../i18n';
import { PluginModelPickerModal } from './PluginDialogs';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const catalogItemsRef = vi.hoisted(() => ({
  current: [] as ModelPickerItem[],
}));

vi.mock('../useRunnerModelCatalog', () => ({
  useRunnerModelCatalog: () => ({
    catalog: {
      allItems: catalogItemsRef.current,
    },
    loading: false,
  }),
}));

describe('PluginModelPickerModal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('disambiguates favorite presets by effort and speed, matches exact initial selection, and deduplicates equivalent routes', () => {
    const codexHarness: PickerHarnessOption = {
      id: 'codex',
      label: 'Codex',
      wireModelId: 'gpt-6.2-astra',
      efforts: ['medium', 'high'],
      defaultEffort: 'medium',
      supportsFastMode: true,
      supportsUltrafastMode: false,
    };

    const favHighFast: ModelPickerItem = {
      id: 'fav:1',
      section: 'favorite',
      kind: 'builtin',
      providerId: 'openai',
      providerName: 'OpenAI',
      modelId: 'gpt-6.2-astra',
      displayName: 'GPT-6.2 Astra',
      iconKind: 'openai',
      harnesses: [codexHarness],
      defaultHarness: 'codex',
      defaultEffort: 'high',
      defaultSpeed: true,
      searchText: 'gpt-6.2 astra openai codex',
    };
    const favHighStandard: ModelPickerItem = {
      ...favHighFast,
      id: 'fav:2',
      defaultEffort: 'high',
      defaultSpeed: false,
    };
    const favMediumStandard: ModelPickerItem = {
      ...favHighFast,
      id: 'fav:3',
      defaultEffort: 'medium',
      defaultSpeed: false,
    };
    const regularDuplicate: ModelPickerItem = {
      ...favMediumStandard,
      id: 'other:openai:gpt-6.2-astra',
      section: 'other',
    };

    catalogItemsRef.current = [favHighFast, favHighStandard, favMediumStandard, regularDuplicate];
    const onSubmit = vi.fn();

    act(() => {
      root.render(
        <I18nProvider>
          <PluginModelPickerModal
            deviceId="runner-studio"
            request={{
              requestId: 'mp-1',
              ghostId: 'cindy-github',
              ghostName: 'GitHub',
              initial: {
                agentKind: 'codex',
                providerId: 'openai',
                model: 'gpt-6.2-astra',
                effort: 'high',
                fastMode: true,
              },
            }}
            onSubmit={onSubmit}
          />
        </I18nProvider>,
      );
    });

    const options = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options).toHaveLength(3);

    const texts = options.map((opt) => opt.textContent?.replace(/\s+/g, ' ').trim());
    expect(new Set(texts).size).toBe(3);
    expect(texts[0]).toContain('High');
    expect(texts[0]).toContain('Fast');
    expect(texts[1]).toContain('High');
    expect(texts[1]).toContain('Standard');
    expect(texts[2]).toContain('Medium');

    expect(options.map((opt) => opt.getAttribute('aria-selected'))).toEqual([
      'true',
      'false',
      'false',
    ]);

    act(() => options[1]!.click());
    expect(onSubmit).toHaveBeenCalledWith({
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-6.2-astra',
      effort: 'high',
      fastMode: false,
    });
  });
});
