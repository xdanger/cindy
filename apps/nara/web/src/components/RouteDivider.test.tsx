// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, type ReactNode } from 'react';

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

import { I18nProvider, loadLocaleCatalog } from '../i18n';
import { FallbackRouteNotice, RouteDeviceNameContext, RouteDividerRow, RouteProviderNameContext } from './RouteDivider';
import { createRouteProviderNameLookup, parseRouteDivider, type RouteDivider } from '../routeDivider';

let activeRoot: Root | null = null;
let activeContainer: HTMLDivElement | null = null;

afterEach(() => {
  act(() => activeRoot?.unmount());
  activeRoot = null;
  activeContainer?.remove();
  activeContainer = null;
  localStorage.removeItem('nara_locale');
});

function render(node: ReactNode) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  activeContainer = container;
  activeRoot = createRoot(container);
  act(() => activeRoot!.render(<I18nProvider>{node}</I18nProvider>));
  return container;
}

const engineSwitch: RouteDivider = {
  type: 'agent-switch',
  modelOnly: false,
  from: { agentKind: 'claude-code', engineName: null },
  to: { agentKind: 'codex', engineName: null },
  fromModel: 'opus',
  toModel: 'gpt-5.5',
  fromProviderId: null,
  toProviderId: 'openai',
  fromProviderDeviceId: null,
  toProviderDeviceId: null,
  relocation: null,
  quotaRebalance: false,
  handoff: '',
  handoffCoverage: null,
  badge: 'resumed',
};

describe('RouteDividerRow', () => {
  it('labels an engine switch with the new model and outcome as a plain separator', () => {
    const container = render(<RouteDividerRow itemKey="sw" divider={engineSwitch} />);
    const divider = container.querySelector('.nara-route-divider');
    expect(divider?.getAttribute('role')).toBe('separator');
    expect(divider?.getAttribute('aria-label')).toBe('Switched from Claude Code to Codex · gpt-5.5 · session resumed');
    expect(divider?.querySelector('button')).toBeNull();
  });

  it('shows a model-only change as from → to without repeating the model', () => {
    const container = render(
      <RouteDividerRow itemKey="mc" divider={{ ...engineSwitch, modelOnly: true, fromModel: 'opus', toModel: 'sonnet', toProviderId: null, badge: null }} />,
    );
    expect(container.querySelector('.nara-route-divider')?.getAttribute('aria-label')).toBe('opus → sonnet');
    expect(container.querySelector('.nara-route-divider-model')).toBeNull();
  });

  it.each([
    ['provider only', {}, 'OpenAI · gpt-5.5 → Work key · gpt-5.5'],
    ['both', { toModel: 'gpt-6' }, 'OpenAI · gpt-5.5 → Work key · gpt-6'],
    ['model only', { toModel: 'gpt-6', toProviderId: 'openai' }, 'gpt-5.5 → gpt-6'],
    ['from the default provider', { fromProviderId: null }, 'gpt-5.5 → Work key · gpt-5.5'],
    ['each side on its own computer', { toProviderId: 'studio-key', toProviderDeviceId: 'dev-2' }, 'OpenAI · gpt-5.5 → Studio key · gpt-5.5'],
    ['same id on another computer', { fromProviderDeviceId: 'dev-2' }, 'openai · gpt-5.5 → Work key · gpt-5.5'],
    ['unknown computer', { toProviderDeviceId: 'dev-3' }, 'OpenAI · gpt-5.5 → work-key · gpt-5.5'],
    ['no recorded computer', { fromProviderDeviceId: null, toProviderDeviceId: null }, 'openai · gpt-5.5 → work-key · gpt-5.5'],
    ['two providers sharing a name', { toProviderId: 'openai-2' }, 'openai · gpt-5.5 → openai-2 · gpt-5.5'],
  ])('labels a model change by what differs: %s', (_case, change, label) => {
    const providerName = createRouteProviderNameLookup(
      'dev-1',
      [
        { id: 'openai', name: 'OpenAI' },
        { id: 'openai-2', name: 'OpenAI' },
        { id: 'work-key', name: 'Work key' },
      ],
      [{ deviceId: 'dev-2', deviceName: 'Studio', providers: [{ id: 'studio-key', name: 'Studio key' }], pluginEngines: [] }],
    );
    const container = render(
      <RouteProviderNameContext.Provider value={providerName}>
        <RouteDividerRow
          itemKey="mc"
          divider={{
            ...engineSwitch,
            modelOnly: true,
            fromModel: 'gpt-5.5',
            toModel: 'gpt-5.5',
            fromProviderId: 'openai',
            toProviderId: 'work-key',
            fromProviderDeviceId: 'dev-1',
            toProviderDeviceId: 'dev-1',
            badge: null,
            ...change,
          }}
        />
      </RouteProviderNameContext.Provider>,
    );
    expect(container.querySelector('.nara-route-divider')?.getAttribute('aria-label')).toBe(label);
    expect(container.querySelector('.nara-route-divider-label')?.textContent).toBe(label);
  });

  it('names the connections when the engine stays the same', () => {
    const container = render(
      <RouteDividerRow
        itemKey="pr"
        divider={{
          ...engineSwitch,
          to: engineSwitch.from,
          fromProviderId: 'anthropic',
          toProviderId: 'bedrock',
          toModel: 'opus',
          badge: null,
        }}
      />,
    );
    expect(container.querySelector('.nara-route-divider')?.getAttribute('aria-label')).toBe(
      'Switched from Claude Code · anthropic to Claude Code · bedrock · opus',
    );
  });

  it('does not claim an engine change when only the account behind it changed', () => {
    const container = render(
      <RouteDividerRow itemKey="acct" divider={{ ...engineSwitch, to: engineSwitch.from, toProviderId: null, badge: null }} />,
    );
    expect(container.querySelector('.nara-route-divider')?.getAttribute('aria-label')).toBe('Claude Code · gpt-5.5');
  });

  it('shows the plugin default model readably on both sides of a model-only change', () => {
    const acp = { agentKind: 'acp', engineName: null };
    const container = render(
      <RouteDividerRow
        itemKey="mc"
        divider={{
          ...engineSwitch,
          modelOnly: true,
          from: acp,
          to: acp,
          fromModel: 'default',
          toModel: 'gemini-pro',
          fromProviderId: 'acp-plugin:gemini:engine',
          toProviderId: 'acp-plugin:gemini:engine',
          badge: null,
        }}
      />,
    );
    expect(container.querySelector('.nara-route-divider')?.getAttribute('aria-label')).toBe('Default model → gemini-pro');
  });

  it('names a plugin engine and its default model readably', () => {
    const container = render(
      <RouteDividerRow
        itemKey="acp"
        divider={{ ...engineSwitch, to: { agentKind: 'acp', engineName: null }, toModel: 'default', badge: null }}
      />,
    );
    expect(container.querySelector('.nara-route-divider')?.getAttribute('aria-label')).toBe(
      'Switched from Claude Code to Plugin engine · Default model',
    );
  });

  it('says where the agent now runs after a move between computers', () => {
    const named = render(
      <RouteDividerRow
        itemKey="mv"
        divider={{ ...engineSwitch, relocation: { deviceId: 'dev-2', deviceName: 'Studio' }, quotaRebalance: true, badge: null }}
      />,
    );
    expect(named.querySelector('.nara-route-divider')?.getAttribute('aria-label')).toBe(
      'Agent now runs on Studio · its quota should be used first · gpt-5.5',
    );
    act(() => activeRoot?.unmount());
    const home = render(
      <RouteDividerRow itemKey="mv" divider={{ ...engineSwitch, relocation: { deviceId: null, deviceName: null }, badge: null }} />,
    );
    expect(home.querySelector('.nara-route-divider')?.getAttribute('aria-label')).toBe(
      'Agent now runs on the task’s computer · gpt-5.5',
    );
  });

  it('expands the handoff from the label and keeps it collapsed by default', () => {
    const container = render(
      <RouteDividerRow
        itemKey="cr"
        divider={{ type: 'context-rebuild', reason: 'idle', handoff: 'Recap of earlier work', handoffCoverage: 'complete' }}
      />,
    );
    const toggle = container.querySelector<HTMLButtonElement>('button.nara-route-divider-label');
    expect(toggle?.getAttribute('aria-label')).toBe(
      'Picking up after a pause; context reorganized to continue · Full conversation carried over',
    );
    expect(toggle?.getAttribute('title')).toBe('View handoff context');
    expect(container.querySelector('.nara-route-divider-handoff')).toBeNull();
    act(() => toggle!.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    const panel = container.querySelector('.nara-route-divider-handoff');
    expect(panel?.querySelector('pre')?.textContent).toBe('Recap of earlier work');
    expect(panel?.textContent).toContain('Content carried over to continue the conversation');
  });

  it('keeps folded rebuilds reachable by their message links', () => {
    const container = render(
      <RouteDividerRow
        itemKey="i3"
        clientId="c-i3"
        collapsedClientIds={['c-i1', 'c-i2']}
        divider={{ type: 'context-rebuild', reason: 'idle', handoff: '', handoffCoverage: null }}
      />,
    );
    expect([...container.querySelectorAll('[data-message-client-id]')].map((node) => node.getAttribute('data-message-client-id'))).toEqual([
      'c-i3',
      'c-i1',
      'c-i2',
    ]);
  });

  it('marks a handoff written in English for non-English readers', async () => {
    await loadLocaleCatalog('zh-CN');
    localStorage.setItem('nara_locale', 'zh-CN');
    const container = render(
      <RouteDividerRow
        itemKey="sw"
        divider={{ ...engineSwitch, badge: null, handoff: "== summary; the user's new message follows ==" }}
      />,
    );
    act(() => container.querySelector<HTMLButtonElement>('button.nara-route-divider-label')!.click());
    expect(container.querySelector('.nara-route-divider-handoff-title')?.textContent).toContain('原文为英文');
  });

  it('uses resumed coverage copy only when native history was resumed without fallback', () => {
    const resumedComplete = render(
      <RouteDividerRow
        itemKey="rc"
        divider={{ ...engineSwitch, badge: 'resumed', handoffCoverage: 'complete', handoff: 'Delta summary' }}
      />,
    );
    expect(resumedComplete.querySelector('button.nara-route-divider-label')?.getAttribute('aria-label')).toBe(
      'Switched from Claude Code to Codex · gpt-5.5 · Session resumed with intervening history',
    );
    act(() => activeRoot?.unmount());

    const resumedCondensed = render(
      <RouteDividerRow
        itemKey="rd"
        divider={{ ...engineSwitch, badge: 'resumed', handoffCoverage: 'condensed', handoff: 'Delta summary' }}
      />,
    );
    expect(resumedCondensed.querySelector('button.nara-route-divider-label')?.getAttribute('aria-label')).toBe(
      'Switched from Claude Code to Codex · gpt-5.5 · Session resumed with condensed updates',
    );
    act(() => activeRoot?.unmount());

    const fallbackParsed = parseRouteDivider(
      'agent_switch',
      {
        fromAgentKind: 'claude-code',
        toAgentKind: 'codex',
        toModel: 'gpt-5.5',
        resumed: true,
        nativeHistory: 'fallback',
        handoffCoverage: 'complete',
        handoff: 'Full recap',
      },
      null,
    );
    expect(fallbackParsed).not.toBeNull();
    const fallbackContainer = render(<RouteDividerRow itemKey="fb" divider={fallbackParsed!} />);
    expect(fallbackContainer.querySelector('button.nara-route-divider-label')?.getAttribute('aria-label')).toBe(
      'Switched from Claude Code to Codex · gpt-5.5 · Full conversation carried over',
    );
    act(() => activeRoot?.unmount());

    const noCoverage = render(
      <RouteDividerRow itemKey="nc" divider={{ ...engineSwitch, badge: 'resumed', handoffCoverage: null, handoff: 'Recap' }} />,
    );
    expect(noCoverage.querySelector('button.nara-route-divider-label')?.getAttribute('aria-label')).toBe(
      'Switched from Claude Code to Codex · gpt-5.5 · session resumed',
    );
  });

  it('collapses handoff details under the work log count and resets when closed', () => {
    const container = render(
      <RouteDividerRow
        itemKey="wl"
        divider={{
          ...engineSwitch,
          badge: 'resumed',
          handoffCoverage: 'condensed',
          handoffWorkLedgerCount: 4,
          handoff: 'Intervening work log details',
        }}
      />,
    );
    const outerToggle = container.querySelector<HTMLButtonElement>('button.nara-route-divider-label')!;
    expect(container.querySelector('.nara-route-divider-handoff')).toBeNull();

    act(() => outerToggle.click());
    expect(outerToggle.getAttribute('aria-expanded')).toBe('true');
    const panel = container.querySelector('.nara-route-divider-handoff')!;
    expect(panel.querySelector('.nara-route-divider-work-log')?.textContent).toBe('Work log · 4');
    const innerToggle = panel.querySelector<HTMLButtonElement>('button.nara-route-divider-handoff-toggle')!;
    expect(innerToggle.getAttribute('aria-expanded')).toBe('false');
    expect(innerToggle.textContent).toBe('Content carried over to continue the conversation');
    expect(panel.querySelector('pre')).toBeNull();

    act(() => innerToggle.click());
    expect(innerToggle.getAttribute('aria-expanded')).toBe('true');
    expect(panel.querySelector('pre')?.textContent).toBe('Intervening work log details');

    act(() => outerToggle.click());
    expect(container.querySelector('.nara-route-divider-handoff')).toBeNull();

    act(() => outerToggle.click());
    const reopenedInner = container.querySelector<HTMLButtonElement>('button.nara-route-divider-handoff-toggle')!;
    expect(reopenedInner.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.nara-route-divider-handoff pre')).toBeNull();
  });

  it('keeps flat handoff details when work log count is absent or zero', () => {
    for (const divider of [
      { ...engineSwitch, badge: null, handoffCoverage: 'complete' as const, handoff: 'Full recap' },
      { ...engineSwitch, badge: null, handoffCoverage: 'complete' as const, handoffWorkLedgerCount: 0, handoff: 'Full recap' },
      { type: 'context-rebuild' as const, reason: 'overflow' as const, handoff: 'Rebuild recap', handoffCoverage: 'condensed' as const },
    ]) {
      const container = render(<RouteDividerRow itemKey="flat" divider={divider} />);
      act(() => container.querySelector<HTMLButtonElement>('button.nara-route-divider-label')!.click());
      const panel = container.querySelector('.nara-route-divider-handoff')!;
      expect(panel.querySelector('.nara-route-divider-work-log')).toBeNull();
      expect(panel.querySelector('button.nara-route-divider-handoff-toggle')).toBeNull();
      expect(panel.querySelector('.nara-route-divider-handoff-title')?.textContent).toBe(
        'Content carried over to continue the conversation',
      );
      expect(panel.querySelector('pre')?.textContent).toBe(divider.handoff);
      act(() => activeRoot?.unmount());
    }
  });

  it('stays a plain non-expandable separator when handoff is empty even with a work log count', () => {
    const container = render(
      <RouteDividerRow
        itemKey="empty"
        divider={{ ...engineSwitch, badge: 'resumed', handoffCoverage: 'condensed', handoffWorkLedgerCount: 4, handoff: '' }}
      />,
    );
    const divider = container.querySelector('.nara-route-divider');
    expect(divider?.getAttribute('role')).toBe('separator');
    expect(divider?.querySelector('button')).toBeNull();
  });

  it('resets inner details open state if work log count disappears and later returns', () => {
    const withCount: RouteDivider = {
      ...engineSwitch,
      badge: 'resumed',
      handoffCoverage: 'condensed',
      handoffWorkLedgerCount: 4,
      handoff: 'Intervening work log details',
    };
    const withoutCount: RouteDivider = {
      ...engineSwitch,
      badge: 'resumed',
      handoffCoverage: 'condensed',
      handoff: 'Intervening work log details',
    };
    const container = render(<RouteDividerRow itemKey="dyn" divider={withCount} />);
    act(() => container.querySelector<HTMLButtonElement>('button.nara-route-divider-label')!.click());
    act(() => container.querySelector<HTMLButtonElement>('button.nara-route-divider-handoff-toggle')!.click());
    expect(container.querySelector('.nara-route-divider-handoff pre')?.textContent).toBe('Intervening work log details');

    act(() => activeRoot!.render(<I18nProvider><RouteDividerRow itemKey="dyn" divider={withoutCount} /></I18nProvider>));
    expect(container.querySelector('button.nara-route-divider-handoff-toggle')).toBeNull();
    expect(container.querySelector('.nara-route-divider-handoff pre')?.textContent).toBe('Intervening work log details');

    act(() => activeRoot!.render(<I18nProvider><RouteDividerRow itemKey="dyn" divider={withCount} /></I18nProvider>));
    const innerToggle = container.querySelector<HTMLButtonElement>('button.nara-route-divider-handoff-toggle')!;
    expect(innerToggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.nara-route-divider-handoff pre')).toBeNull();
  });
});

describe('FallbackRouteNotice', () => {
  const actual = { agentKind: 'pi' as const, model: 'qwen', providerId: 'xd', agentDeviceId: null };

  it('names the route that ran and the one that was not ready', () => {
    const container = render(<FallbackRouteNotice route={{ ...actual, selected: { ...actual, model: 'kimi' } }} />);
    expect(container.textContent).toBe('This message uses Pi · xd · qwen; Pi · xd · kimi is not ready.');
    expect(container.querySelector('button')).toBeNull();
  });

  it('names the computers when only the computer differs', () => {
    const names = (deviceId: string) => (deviceId === 'dev-2' ? 'Studio' : null);
    const container = render(
      <RouteDeviceNameContext.Provider value={names}>
        <FallbackRouteNotice route={{ ...actual, selected: { ...actual, agentDeviceId: 'dev-2' } }} />
        <FallbackRouteNotice route={{ ...actual, selected: { ...actual, agentDeviceId: 'dev-gone' } }} />
        <FallbackRouteNotice route={{ ...actual, agentDeviceId: 'dev-2', selected: actual }} />
      </RouteDeviceNameContext.Provider>,
    );
    expect([...container.querySelectorAll('.nara-dispatch-notice')].map((node) => node.textContent)).toEqual([
      'This message uses Pi · xd · qwen; Pi · xd · qwen · Studio is not ready.',
      'This message uses Pi · xd · qwen; Pi · xd · qwen · another computer is not ready.',
      'This message uses Pi · xd · qwen · Studio; Pi · xd · qwen is not ready.',
    ]);
  });

  it('names the plugin connection when two plugin engines read the same', () => {
    const plugin = { agentKind: 'acp' as const, model: 'default', agentDeviceId: null };
    const container = render(
      <FallbackRouteNotice
        route={{ ...plugin, providerId: 'acp-plugin:a:x', selected: { ...plugin, providerId: 'acp-plugin:b:y' } }}
      />,
    );
    expect(container.textContent).toBe(
      'This message uses Plugin engine · Default model · acp-plugin:a:x; Plugin engine · Default model · acp-plugin:b:y is not ready.',
    );
  });

  it('reveals the switch error on request', () => {
    const container = render(
      <FallbackRouteNotice
        route={{ ...actual, selected: { ...actual, agentKind: 'acp', engineName: 'Gemini', model: 'default' }, switchError: 'boom' }}
      />,
    );
    const toggle = container.querySelector<HTMLButtonElement>('button.nara-dispatch-notice-head');
    expect(toggle?.textContent).toBe('This message uses Pi · xd · qwen; Gemini · Default model is not ready.');
    expect(container.querySelector('.nara-dispatch-notice-details')).toBeNull();
    act(() => toggle!.click());
    expect(container.querySelector('.nara-dispatch-notice-details')?.textContent).toBe('boom');
  });
});
