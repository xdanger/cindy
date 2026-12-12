import type { ProviderView } from '@cindy/model-providers';
import { describe, expect, it } from 'vitest';
import type { ModelPickerSources } from './modelPickerPure';
import { canonicalSafetyModelId, canonicalSafetyModelIdForRoute } from './safetyRefusalModel';

describe('canonicalSafetyModelId', () => {
  it('returns null for blank or billing-only values', () => {
    expect(canonicalSafetyModelId(null)).toBeNull();
    expect(canonicalSafetyModelId(undefined)).toBeNull();
    expect(canonicalSafetyModelId('')).toBeNull();
    expect(canonicalSafetyModelId('   ')).toBeNull();
    expect(canonicalSafetyModelId('#billing=api')).toBeNull();
    expect(canonicalSafetyModelId('#billing=subscription')).toBeNull();
  });

  it('normalizes equivalent provider, account, gateway, regional, and context variants to the same canonical id', () => {
    const gpt54Variants = [
      'gpt-5.4',
      'GPT-5.4',
      'openai/gpt-5.4',
      'codex/gpt-5.4',
      'openai-codex/gpt-5.4',
      'chatgpt/gpt-5.4',
      'chatgpt/codex/gpt-5.4[1m]',
      'byok-team/chatgpt/openai-codex/gpt-5.4[200k]#billing=subscription',
      'openai/gpt-5.4#billing=api',
    ];
    for (const variant of gpt54Variants) {
      expect(canonicalSafetyModelId(variant), variant).toBe('gpt-5.4');
    }

    expect(canonicalSafetyModelId('chatgpt/codex/gpt-5.5[1m]')).toBe('gpt-5.5');
    expect(canonicalSafetyModelId('claude-opus-4-6')).toBe('claude-opus-4-6');
    expect(canonicalSafetyModelId('anthropic/claude-opus-4.6[1m]')).toBe('claude-opus-4-6');
    expect(canonicalSafetyModelId('CLAUDE-OPUS-4.6[1M]#billing=api')).toBe('claude-opus-4-6');
    expect(canonicalSafetyModelId('us.anthropic.claude-sonnet-4.5-20250929-v1p0')).toBe(
      'claude-sonnet-4-5-20250929-v1.0',
    );
    expect(canonicalSafetyModelId('global.anthropic.claude-haiku-4.5-v2p1')).toBe(
      'claude-haiku-4-5-v2.1',
    );
    expect(canonicalSafetyModelId('xai/grok-4')).toBe('grok-4');
    expect(canonicalSafetyModelId('x-ai/grok-4')).toBe('grok-4');
    expect(canonicalSafetyModelId('byok-org/x-ai/grok-4')).toBe('grok-4');
    expect(canonicalSafetyModelId('workers-ai/@cf/meta/llama-3.3')).toBe('llama-3.3');
    expect(canonicalSafetyModelId('accounts/fireworks/models/deepseek-ai/deepseek-v3')).toBe(
      'deepseek-v3',
    );
  });

  it('normalizes regional and dotted vendor prefixes across Bedrock and cross-region catalog ids', () => {
    expect(canonicalSafetyModelId('apac.anthropic.claude-sonnet-4-20250514-v1:0')).toBe(
      canonicalSafetyModelId('us.anthropic.claude-sonnet-4-20250514-v1:0'),
    );
    expect(canonicalSafetyModelId('ca.amazon.nova-lite-v1:0')).toBe(
      canonicalSafetyModelId('apac.amazon.nova-lite-v1:0'),
    );
    expect(canonicalSafetyModelId('in.openai.gpt-5.6-luna')).toBe(
      canonicalSafetyModelId('openai/gpt-5.6-luna'),
    );
    expect(canonicalSafetyModelId('us-gov.openai.gpt-oss-120b-1:0')).toBe(
      canonicalSafetyModelId('openai.gpt-oss-120b-1:0'),
    );
    expect(canonicalSafetyModelId('global.zai.glm-5')).toBe(canonicalSafetyModelId('zai/glm-5'));
    expect(canonicalSafetyModelId('global.moonshotai.kimi-k2')).toBe(
      canonicalSafetyModelId('moonshotai/kimi-k2'),
    );
    expect(canonicalSafetyModelId('global.xai.grok-4')).toBe(canonicalSafetyModelId('xai/grok-4'));
  });

  it('keeps distinct models on the same gateway distinct', () => {
    expect(canonicalSafetyModelId('codex/gpt-5.4')).not.toBe(
      canonicalSafetyModelId('codex/gpt-5.3-codex'),
    );
    expect(canonicalSafetyModelId('anthropic/claude-opus-4-6')).not.toBe(
      canonicalSafetyModelId('anthropic/claude-sonnet-4-6'),
    );
    expect(canonicalSafetyModelId('openai/gpt-5.4')).not.toBe(
      canonicalSafetyModelId('openai/gpt-5.5'),
    );
  });
});

function makeProvider(overrides: Partial<ProviderView> & Pick<ProviderView, 'id'>): ProviderView {
  return {
    name: overrides.id,
    source: 'user',
    connected: true,
    agents: ['claude-code', 'codex', 'pi'],
    auth: { method: 'apiKey' },
    routing: {},
    models: {},
    ...overrides,
  };
}

describe('canonicalSafetyModelIdForRoute', () => {
  const officialDeepSeek = makeProvider({
    id: 'deepseek',
    name: 'DeepSeek',
    routing: {
      'claude-code': {
        upstream: 'https://api.deepseek.com/anthropic',
        authStrategy: 'api-key-header',
      },
      codex: {
        upstream: 'https://api.deepseek.com',
        wireProtocol: 'openai-chat',
        authStrategy: 'api-key-header',
      },
      pi: {
        upstream: 'https://api.deepseek.com/',
        wireProtocol: 'openai-chat',
        authStrategy: 'api-key-header',
      },
    },
    models: {
      codex: [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek V4.1 Flash',
          contextWindow: 1_048_576,
          efforts: [],
          defaultEffort: null,
        },
      ],
      'claude-code': [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek V4.1 Flash',
          contextWindow: 1_048_576,
          efforts: [],
          defaultEffort: null,
        },
      ],
    },
  });

  const projectedAliasProvider = makeProvider({
    id: 'deepseek-projected',
    models: {
      codex: [
        {
          id: 'deepseek-v4-flash',
          name: 'DeepSeek V4 Flash',
          selectionAliasKey: 'deepseek-flash',
          contextWindow: 1_048_576,
          efforts: [],
          defaultEffort: null,
        },
      ],
    },
  });

  const openRouterProvider = makeProvider({
    id: 'openrouter',
    routing: {
      codex: {
        upstream: 'https://openrouter.ai/api/v1',
        wireProtocol: 'openai-chat',
        authStrategy: 'api-key-header',
      },
    },
    models: {
      codex: [
        {
          id: 'deepseek/deepseek-v4-flash',
          name: 'DeepSeek V4 Flash',
          contextWindow: 1_000_000,
          efforts: [],
          defaultEffort: null,
        },
        {
          id: 'deepseek/deepseek-flash',
          name: 'DeepSeek Flash',
          contextWindow: 1_000_000,
          efforts: [],
          defaultEffort: null,
        },
      ],
    },
  });

  const proxyProvider = makeProvider({
    id: 'custom-proxy',
    routing: {
      codex: {
        upstream: 'https://proxy.example/v1',
        wireProtocol: 'openai-chat',
        authStrategy: 'api-key-header',
      },
    },
  });

  const rewriteProvider = makeProvider({
    id: 'deepseek-rewrite',
    routing: {
      codex: {
        upstream: 'https://api.deepseek.com',
        wireProtocol: 'openai-chat',
        modelIdRewrite: { stripPrefix: 'deepseek/' },
        authStrategy: 'api-key-header',
      },
    },
  });

  const customPathProvider = makeProvider({
    id: 'deepseek-custom-path',
    routing: {
      codex: {
        upstream: 'https://api.deepseek.com',
        wireProtocol: 'openai-chat',
        requestPath: '/v2/chat/completions',
        authStrategy: 'api-key-header',
      },
    },
  });

  const mismatchedApiProvider = makeProvider({
    id: 'deepseek-bad-api',
    routing: {
      pi: {
        upstream: 'https://api.deepseek.com',
        wireProtocol: 'openai-chat',
        authStrategy: 'api-key-header',
      },
    },
    models: {
      pi: [
        {
          id: 'deepseek-v4-flash',
          name: 'DeepSeek V4 Flash',
          piApi: 'anthropic-messages',
          contextWindow: 1_000_000,
          efforts: [],
          defaultEffort: null,
        },
      ],
    },
  });

  const modelRouteOverrideProvider = makeProvider({
    id: 'deepseek-model-override',
    routing: {
      codex: {
        upstream: 'https://api.deepseek.com',
        wireProtocol: 'openai-chat',
        authStrategy: 'api-key-header',
      },
    },
    models: {
      codex: [
        {
          id: 'deepseek-v4-flash',
          name: 'DeepSeek V4 Flash',
          route: {
            baseUrl: 'https://proxy.example/v1',
            wireProtocol: 'openai-chat',
          },
          contextWindow: 1_000_000,
          efforts: [],
          defaultEffort: null,
        },
      ],
    },
  });

  const sources: ModelPickerSources = {
    base: [
      officialDeepSeek,
      projectedAliasProvider,
      openRouterProvider,
      proxyProvider,
      rewriteProvider,
      customPathProvider,
      mismatchedApiProvider,
      modelRouteOverrideProvider,
    ],
    others: [
      {
        deviceId: 'dev-remote',
        providers: [officialDeepSeek],
      },
    ],
  };

  it('unifies legacy deepseek-v4-flash and deepseek-flash on verified official DeepSeek routes and projected aliases', () => {
    expect(
      canonicalSafetyModelIdForRoute(
        'deepseek-v4-flash',
        { providerId: 'deepseek', agentKind: 'codex' },
        sources,
      ),
    ).toBe('deepseek-flash');
    expect(
      canonicalSafetyModelIdForRoute(
        'deepseek-v4-flash',
        { providerId: 'deepseek', agentKind: 'cc' },
        sources,
      ),
    ).toBe('deepseek-flash');
    expect(
      canonicalSafetyModelIdForRoute(
        'deepseek-v4-flash',
        { providerId: 'deepseek', agentKind: 'pi' },
        sources,
      ),
    ).toBe('deepseek-flash');
    expect(
      canonicalSafetyModelIdForRoute(
        'deepseek-v4-flash',
        { providerId: 'deepseek', agentKind: null },
        sources,
      ),
    ).toBe('deepseek-flash');
    expect(
      canonicalSafetyModelIdForRoute(
        'deepseek-v4-flash',
        { providerId: 'deepseek-projected', agentKind: 'codex' },
        sources,
      ),
    ).toBe('deepseek-flash');
    expect(
      canonicalSafetyModelIdForRoute(
        'deepseek-v4-flash',
        {
          providerId: 'deepseek',
          agentDeviceId: 'dev-remote',
          localDeviceId: 'dev-local',
          agentKind: 'codex',
        },
        sources,
      ),
    ).toBe('deepseek-flash');
    expect(
      canonicalSafetyModelIdForRoute(
        'deepseek-v4-flash',
        {
          providerId: 'deepseek',
          agentDeviceId: 'dev-local',
          localDeviceId: 'dev-local',
          agentKind: 'codex',
        },
        sources,
      ),
    ).toBe('deepseek-flash');
  });

  it('does not globally merge deepseek-v4-flash and deepseek-flash on third-party, rewritten, or custom-path routes', () => {
    expect(
      canonicalSafetyModelIdForRoute(
        'deepseek/deepseek-v4-flash',
        { providerId: 'openrouter', agentKind: 'codex' },
        sources,
      ),
    ).toBe('deepseek-v4-flash');
    expect(
      canonicalSafetyModelIdForRoute(
        'deepseek/deepseek-flash',
        { providerId: 'openrouter', agentKind: 'codex' },
        sources,
      ),
    ).toBe('deepseek-flash');
    expect(
      canonicalSafetyModelIdForRoute(
        'deepseek-v4-flash',
        { providerId: 'custom-proxy', agentKind: 'codex' },
        sources,
      ),
    ).toBe('deepseek-v4-flash');
    expect(
      canonicalSafetyModelIdForRoute(
        'deepseek-v4-flash',
        { providerId: 'deepseek-rewrite', agentKind: 'codex' },
        sources,
      ),
    ).toBe('deepseek-v4-flash');
    expect(
      canonicalSafetyModelIdForRoute(
        'deepseek-v4-flash',
        { providerId: 'deepseek-custom-path', agentKind: 'codex' },
        sources,
      ),
    ).toBe('deepseek-v4-flash');
    expect(
      canonicalSafetyModelIdForRoute(
        'deepseek-v4-flash',
        { providerId: 'deepseek-bad-api', agentKind: 'pi' },
        sources,
      ),
    ).toBe('deepseek-v4-flash');
    expect(
      canonicalSafetyModelIdForRoute(
        'deepseek-v4-flash',
        { providerId: 'deepseek-model-override', agentKind: 'codex' },
        sources,
      ),
    ).toBe('deepseek-v4-flash');
    expect(
      canonicalSafetyModelIdForRoute(
        'deepseek-v4-flash',
        { providerId: 'deepseek', agentKind: 'acp' },
        sources,
      ),
    ).toBe('deepseek-v4-flash');
    expect(canonicalSafetyModelIdForRoute('deepseek-v4-flash', null, sources)).toBe(
      'deepseek-v4-flash',
    );
  });
});
