import { describe, expect, it } from 'vitest';
import { createRouteProviderNameLookup, parseRouteDivider, readFallbackDispatchRoute } from './routeDivider';
import { buildTranscriptItems } from './transcriptModel';

const agentSwitchContent = {
  fromAgentKind: 'claude-code',
  toAgentKind: 'codex',
  fromModel: 'opus',
  toModel: 'gpt-5.5',
  fromProviderId: null,
  toProviderId: 'openai',
  handoff: 'Summary of the work so far',
  handoffCoverage: 'complete',
  resumed: false,
};

describe('route dividers in the transcript', () => {
  it('turns an engine switch row into a divider instead of a raw JSON reply', () => {
    const items = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'Start' },
      { id: 'a1', role: 'assistant', content: 'Done' },
      { id: 'sw', role: 'agent_switch', content: JSON.stringify(agentSwitchContent) },
      { id: 'u2', role: 'user', content: 'Continue' },
    ]);
    expect(items.map((item) => item.kind)).toEqual(['user', 'assistant', 'route_divider', 'user']);
    const divider = items[2];
    expect(divider?.kind === 'route_divider' && divider.divider).toEqual({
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
      handoff: 'Summary of the work so far',
      handoffCoverage: 'complete',
      badge: null,
    });
  });

  it('reads a model-only change and a context rebuild from empty assistant rows', () => {
    const items = buildTranscriptItems([
      {
        id: 'mc',
        role: 'assistant',
        content: '',
        agentMeta: { modelChange: { fromModel: 'opus', toModel: 'sonnet', modelOnly: true } },
      },
      {
        id: 'cr',
        role: 'assistant',
        content: '',
        agentMeta: { contextRebuild: { reason: 'pi-prompt-timeout', handoff: 'Recap', handoffCoverage: 'condensed' } },
      },
    ]);
    expect(items.map((item) => (item.kind === 'route_divider' ? item.divider.type : item.kind))).toEqual([
      'agent-switch',
      'context-rebuild',
    ]);
    const [modelChange, rebuild] = items;
    expect(modelChange?.kind === 'route_divider' && modelChange.divider).toMatchObject({
      modelOnly: true,
      fromModel: 'opus',
      toModel: 'sonnet',
    });
    expect(rebuild?.kind === 'route_divider' && rebuild.divider).toEqual({
      type: 'context-rebuild',
      reason: 'timeout',
      handoff: 'Recap',
      handoffCoverage: 'condensed',
    });
  });

  it('maps each rebuild reason and defaults unknown ones to overflow', () => {
    const reasonOf = (reason: unknown) => {
      const divider = parseRouteDivider('assistant', '', { contextRebuild: { reason } });
      return divider?.type === 'context-rebuild' ? divider.reason : null;
    };
    expect(reasonOf('codex-history-strip')).toBe('strip');
    expect(reasonOf('idle-gap')).toBe('idle');
    expect(reasonOf('context-overflow')).toBe('overflow');
    expect(reasonOf(undefined)).toBe('overflow');
  });

  it('keeps the relocation target, quota reason and native history outcome of a switch', () => {
    const divider = parseRouteDivider(
      'agent_switch',
      {
        ...agentSwitchContent,
        toAgentDeviceId: 'dev-2',
        toAgentDeviceName: 'Studio',
        switchReason: 'quota-rebalance',
        nativeHistory: 'fallback',
        resumed: true,
      },
      null,
    );
    expect(divider).toMatchObject({
      relocation: { deviceId: 'dev-2', deviceName: 'Studio' },
      quotaRebalance: true,
      badge: 'fallback',
    });
    expect(parseRouteDivider('agent_switch', { ...agentSwitchContent, toAgentDeviceId: null }, null)).toMatchObject({
      relocation: { deviceId: null, deviceName: null },
    });
  });

  it('leaves ordinary replies, user rows and malformed markers alone', () => {
    expect(parseRouteDivider('assistant', 'Hello', null)).toBeNull();
    expect(parseRouteDivider('user', '', { contextRebuild: { reason: 'idle-gap' } })).toBeNull();
    expect(parseRouteDivider('assistant', '', { modelChange: { fromModel: 'opus' } })).toBeNull();
    expect(parseRouteDivider('assistant', '', { modelChange: { fromModel: 'opus', toModel: 'sonnet' } })).toBeNull();
    expect(parseRouteDivider('agent_switch', 'not json', null)).toBeNull();
    const items = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'hi', agentMeta: { modelChange: { fromModel: 'a', toModel: 'b', modelOnly: true } } },
    ]);
    expect(items.map((item) => item.kind)).toEqual(['user']);
  });

  it('keeps a real reply that also carries a route marker', () => {
    const items = buildTranscriptItems([
      {
        id: 'a1',
        role: 'assistant',
        content: 'Already sent the approval.',
        agentMeta: {
          modelChange: { fromModel: 'opus', toModel: 'sonnet', modelOnly: true },
          contextRebuild: { reason: 'context-overflow' },
        },
      },
    ]);
    expect(items).toMatchObject([{ kind: 'assistant', text: 'Already sent the approval.' }]);
  });

  it('still reads a marker whose empty body was replaced by a transport placeholder', () => {
    const truncated = { remoteContentTruncated: true, contextRebuild: { reason: 'idle-gap' } };
    expect(parseRouteDivider('assistant', '[remote content truncated: payload too large]', truncated)).toMatchObject({
      type: 'context-rebuild',
      reason: 'idle',
    });
    expect(parseRouteDivider('assistant', 'Real reply\n[remote content truncated]', truncated)).toBeNull();
    expect(
      parseRouteDivider('assistant', '[remote content truncated: payload too large]', { contextRebuild: { reason: 'idle-gap' } }),
    ).toBeNull();
  });

    it('folds back-to-back identical idle-gap rebuilds into one divider but keeps distinct ones', () => {
    const idle = (id: string, handoff: string) => ({
      id,
      clientId: `c-${id}`,
      role: 'assistant',
      content: '',
      agentMeta: { contextRebuild: { reason: 'idle-gap', handoff } },
    });
    const items = buildTranscriptItems([
      idle('i1', 'Recap'),
      idle('i2', 'Recap'),
      idle('i3', 'Recap'),
      idle('i4', 'Other'),
      { id: 'u1', role: 'user', content: 'Hi' },
      idle('i5', 'Other'),
    ]);
    expect(items.map((item) => (item.kind === 'route_divider' ? item.clientId : item.kind))).toEqual([
      'c-i3',
      'c-i4',
      'user',
      'c-i5',
    ]);
    expect(items[0]?.kind === 'route_divider' && items[0].collapsedClientIds).toEqual(['c-i1', 'c-i2']);
    expect(items[1]?.kind === 'route_divider' && items[1].collapsedClientIds).toBeUndefined();
  });

  it('keeps the computer each provider of a model change ran on', () => {
    expect(
      parseRouteDivider('assistant', '', {
        modelChange: {
          fromModel: 'gpt-5.5',
          toModel: 'gpt-5.5',
          modelOnly: true,
          fromProviderId: 'openai',
          toProviderId: 'work-key',
          fromProviderDeviceId: 'dev-1',
          toProviderDeviceId: 'dev-2',
        },
      }),
    ).toMatchObject({
      fromProviderId: 'openai',
      toProviderId: 'work-key',
      fromProviderDeviceId: 'dev-1',
      toProviderDeviceId: 'dev-2',
    });
  });

  it('takes the engine of a model-only change from its row', () => {
    const divider = parseRouteDivider(
      'assistant',
      '',
      { modelChange: { fromModel: 'default', toModel: 'gemini-pro', modelOnly: true } },
      'acp',
    );
    expect(divider).toMatchObject({ from: { agentKind: 'acp' }, to: { agentKind: 'acp' } });
  });

  it('keeps handoffWorkLedgerCount only when it is a positive safe integer', () => {
    const valid = parseRouteDivider(
      'agent_switch',
      { ...agentSwitchContent, handoffWorkLedgerCount: 4 },
      null,
    );
    expect(valid).toMatchObject({ handoffWorkLedgerCount: 4 });

    for (const bad of [0, -2, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '4', null, undefined]) {
      const parsed = parseRouteDivider(
        'agent_switch',
        { ...agentSwitchContent, handoffWorkLedgerCount: bad },
        null,
      );
      expect(parsed?.type).toBe('agent-switch');
      expect(parsed && 'handoffWorkLedgerCount' in parsed).toBe(false);
    }
  });
});

describe('fallback dispatch route on a sent message', () => {
  const actual = { agentKind: 'pi', model: 'qwen', providerId: 'xd', agentDeviceId: null };

  it('attaches only a route that differs from what was selected', () => {
    const fallback = { dispatchRoute: { ...actual, selected: { ...actual, model: 'kimi' }, switchError: 'not ready' } };
    const items = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'Go', agentMeta: fallback },
      { id: 'u2', role: 'user', content: 'Again', agentMeta: { dispatchRoute: { ...actual, selected: actual } } },
      { id: 'u3', role: 'user', content: 'Old', agentMeta: { dispatchRoute: actual } },
    ]);
    const routes = items.map((item) => (item.kind === 'user' ? item.fallbackRoute ?? null : undefined));
    expect(routes[0]).toMatchObject({ model: 'qwen', selected: { model: 'kimi' }, switchError: 'not ready' });
    expect(routes.slice(1)).toEqual([null, null]);
  });

  it('ignores malformed snapshots', () => {
    expect(readFallbackDispatchRoute({ dispatchRoute: { ...actual, providerId: 1, selected: { ...actual, model: 'k' } } })).toBeNull();
    expect(readFallbackDispatchRoute(null)).toBeNull();
  });
});

describe('route provider names', () => {
  const lookup = createRouteProviderNameLookup(
    'dev-1',
    [
      { id: 'openai', name: 'OpenAI' },
      { id: 'gone', name: 'Old key', removed: true },
      { id: 'blank', name: ' ' },
    ],
    [{ deviceId: 'dev-2', deviceName: 'Studio', providers: [{ id: 'work-key', name: 'Work key' }], pluginEngines: [] }],
  );

  it('names a provider only from the computer it belongs to', () => {
    expect(lookup('dev-1', 'openai')).toBe('OpenAI');
    expect(lookup('dev-2', 'work-key')).toBe('Work key');
    expect(lookup('dev-2', 'openai')).toBeNull();
    expect(lookup('dev-1', 'work-key')).toBeNull();
  });

  it('has no name for an unknown computer, a removed provider, a blank name or a catalog that is not loaded', () => {
    expect(lookup('dev-3', 'openai')).toBeNull();
    expect(lookup('dev-1', 'gone')).toBeNull();
    expect(lookup('dev-1', 'blank')).toBeNull();
    expect(createRouteProviderNameLookup('dev-1', undefined, undefined)('dev-1', 'openai')).toBeNull();
  });
});
