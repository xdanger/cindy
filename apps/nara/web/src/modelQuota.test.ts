import { describe, expect, it } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { modelQuota, spentAccountBackup } from './modelQuota';
import {
  codexUsage,
  kimiUsage,
  pluginPoolUsage,
  poolUsage,
  singleUsage,
  type UsageAccount,
  type UsagePluginEngine,
  xaiUsage,
} from './providerUsage';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const DEVICE = { id: 'mac', name: 'Mac' };
const sec = (ms: number) => ms / 1000;

function provider(id: string, extra: Record<string, unknown> = {}): ProviderView {
  return {
    id,
    name: id,
    source: 'builtin',
    connected: true,
    models: {},
    auth: { method: 'oauth' },
    access: { kind: 'subscription' },
    ...extra,
  } as unknown as ProviderView;
}

function pooled(prov: ProviderView, accounts: Record<string, unknown>[]): UsageAccount[] {
  return (poolUsage(prov, { providerId: prov.id, configured: true, accounts }, NOW) ?? []).map(
    ({ accountId, ...account }) => ({ ...account, id: `mac:${prov.id}:${accountId}`, devices: [DEVICE] }),
  );
}

function claudeMember(id: string, usage: Record<string, unknown>, status = 'ready'): Record<string, unknown> {
  return { id, paused: false, running: 0, status, identity: `${id}@acme.dev`, usage: { claude: usage } };
}

const claude = provider('anthropic');
const opus = { providerId: 'anthropic', modelId: 'claude-opus-5-5', displayName: 'Opus 5.5' };
const sonnet = { providerId: 'anthropic', modelId: 'claude-sonnet-4-5', displayName: 'Sonnet 4.5' };

describe('modelQuota', () => {
  it('reads a model-scoped Claude week only for that model', () => {
    const accounts = pooled(claude, [
      claudeMember('work', {
        fiveHour: { utilization: 20, resetsAt: sec(NOW + 2 * HOUR) },
        sevenDay: { utilization: 30, resetsAt: sec(NOW + 3 * DAY) },
        scoped: [{ modelDisplayName: 'Opus', modelId: 'opus', utilization: 88, resetsAt: sec(NOW + 3 * DAY) }],
      }),
    ]);

    expect(modelQuota(accounts, opus, NOW)).toMatchObject({ remaining: 12, level: 'warn', accounts: [{ name: 'work@acme.dev' }] });
    expect(modelQuota(accounts, sonnet, NOW)).toMatchObject({ remaining: 70, level: 'normal', resetsAtMs: NOW + 3 * DAY });
  });

  it('pools a provider\'s accounts by what their cycles hold while one still runs, and shows the throttled one waiting', () => {
    const accounts = pooled(claude, [
      claudeMember('work', { sevenDay: { utilization: 40, resetsAt: sec(NOW + 3 * DAY) } }),
      claudeMember(
        'home',
        {
          fiveHour: { utilization: 100, resetsAt: sec(NOW + 48 * MIN) },
          sevenDay: { utilization: 20, resetsAt: sec(NOW + DAY) },
        },
        'limited',
      ),
      claudeMember('gone', {}, 'signed-out'),
    ]);

    const quota = modelQuota(accounts, sonnet, NOW)!;
    expect(quota.remaining).toBe(70);
    expect(quota.resetsAtMs).toBeNull();
    expect(quota.accounts).toEqual([
      expect.objectContaining({ name: 'work@acme.dev', remaining: 60, resetsAtMs: NOW + 3 * DAY }),
      expect.objectContaining({ name: 'home@acme.dev', remaining: 0, resetsAtMs: NOW + 48 * MIN, level: 'error' }),
    ]);
  });

  it('reads a Codex model from its own bucket and other models from the account\'s', () => {
    const accounts = [
      singleUsage(
        codexUsage(
          provider('openai'),
          {
            appServerBuckets: {
              codex: {
                limitId: 'codex',
                primary: { usedPercent: 10, windowMinutes: 300, resetsAt: sec(NOW + 3 * HOUR) },
                secondary: { usedPercent: 91, windowMinutes: 10_080, resetsAt: sec(NOW + DAY) },
              },
              'gpt-6.2-sol': {
                limitId: 'gpt-6.2-sol',
                limitName: 'GPT-6.2-Sol',
                secondary: { usedPercent: 36, windowMinutes: 10_080, resetsAt: sec(NOW + 4 * DAY) },
              },
            },
          },
          NOW,
        ),
        DEVICE,
      ),
    ];

    expect(modelQuota(accounts, { providerId: 'openai', modelId: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol' }, NOW))
      .toMatchObject({ remaining: 64 });
    expect(modelQuota(accounts, { providerId: 'openai', modelId: 'chatgpt/gpt-6.2-astra', displayName: 'GPT-6.2 Astra' }, NOW))
      .toMatchObject({ remaining: 9, level: 'error' });
  });

  it('does not color an account that credits keep working', () => {
    const accounts = [
      singleUsage(
        codexUsage(
          provider('openai'),
          {
            appServerBuckets: {
              codex: { limitId: 'codex', secondary: { usedPercent: 95, windowMinutes: 10_080, resetsAt: sec(NOW + DAY) } },
            },
            credits: { hasCredits: true, unlimited: false, balance: '120' },
          },
          NOW,
        ),
        DEVICE,
      ),
    ];

    expect(modelQuota(accounts, { providerId: 'openai', modelId: 'gpt-6.2-sol', displayName: 'Sol' }, NOW))
      .toMatchObject({ remaining: 5, level: 'normal' });
  });

  it('names what keeps a spent account working, and nothing while it has room, is unbacked or cools down', () => {
    const astra = { providerId: 'openai', modelId: 'gpt-6.2-astra', displayName: 'Astra' };
    const codex = (usedPercent: number, credits: Record<string, unknown> | null, extra: Partial<UsageAccount> = {}) => [
      {
        ...singleUsage(
          codexUsage(
            provider('openai'),
            {
              appServerBuckets: {
                codex: { limitId: 'codex', secondary: { usedPercent, windowMinutes: 10_080, resetsAt: sec(NOW + DAY) } },
              },
              ...(credits ? { credits } : {}),
            },
            NOW,
          ),
          DEVICE,
        ),
        ...extra,
      },
    ];
    const funded = { hasCredits: true, unlimited: false, balance: '33000' };
    const read = (accounts: UsageAccount[], target = astra) => {
      const quota = modelQuota(accounts, target, NOW)!;
      return { level: quota.level, backup: spentAccountBackup(quota.accounts[0]!) };
    };

    expect(read(codex(100, funded))).toEqual({ level: 'normal', backup: { kind: 'credits', amount: 33_000 } });
    expect(read(codex(100, { hasCredits: true, unlimited: true, balance: null }))).toEqual({
      level: 'normal',
      backup: { kind: 'credits', amount: null },
    });
    expect(
      read(
        [singleUsage(xaiUsage(provider('xai'), { creditUsagePercent: 100, resetsAt: sec(NOW + DAY), prepaidBalance: 18.4, updatedAt: NOW }, NOW), DEVICE)],
        { providerId: 'xai', modelId: 'grok-5', displayName: 'Grok 5' },
      ),
    ).toEqual({ level: 'normal', backup: { kind: 'prepaid', usd: 18.4 } });
    expect(read(codex(95, funded))).toEqual({ level: 'normal', backup: null });
    expect(read(codex(100, { hasCredits: true, unlimited: false, balance: '0' }))).toEqual({ level: 'error', backup: null });
    expect(read(codex(100, null))).toEqual({ level: 'error', backup: null });
    expect(read(codex(100, funded, { coolingScopes: { '': NOW + 5 * MIN } })).backup).toBeNull();
  });

  it('keeps an Antigravity model on its own group, Gemini apart from Claude and GPT', () => {
    const engine: UsagePluginEngine = {
      key: 'ns:agy',
      baseKey: 'ns:agy',
      providerId: 'acp-plugin:ns:agy',
      name: 'Antigravity',
      pooled: true,
      harnessBrand: 'antigravity',
    };
    const window = (label: string, remainingPercent: number, windowMinutes: number) => ({
      label,
      remainingPercent,
      windowMinutes,
      resetsAt: NOW + (windowMinutes > 300 ? 5 * DAY : 3 * HOUR),
    });
    const accounts = (
      pluginPoolUsage(
        engine,
        {
          providerId: engine.providerId,
          configured: true,
          accounts: [
            {
              id: 'default',
              paused: false,
              running: 0,
              status: 'ready',
              identity: 'g@acme.dev',
              usage: {
                plugin: {
                  windows: [
                    window('Gemini Models · weekly', 72, 10_080),
                    window('Gemini Models · 5h', 41, 300),
                    window('Claude and GPT models · weekly', 88, 10_080),
                    window('Claude and GPT models · 5h', 100, 300),
                  ],
                },
              },
            },
          ],
        },
        NOW,
      ) ?? []
    ).map(({ accountId, ...account }) => ({ ...account, id: `mac:${accountId}`, devices: [DEVICE] }));

    expect(modelQuota(accounts, { providerId: engine.providerId, modelId: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }, NOW))
      .toMatchObject({ remaining: 72 });
    expect(
      modelQuota(
        accounts,
        { providerId: engine.providerId, modelId: 'claude-sonnet-5-thinking', displayName: 'Claude Sonnet 5 (Thinking)' },
        NOW,
      ),
    ).toMatchObject({ remaining: 88 });
  });

  it('honors a plugin window scoped to explicit models', () => {
    const engine: UsagePluginEngine = {
      key: 'ns:x',
      baseKey: 'ns:x',
      providerId: 'acp-plugin:ns:x',
      name: 'X',
      pooled: true,
    };
    const accounts = (
      pluginPoolUsage(
        engine,
        {
          providerId: engine.providerId,
          configured: true,
          accounts: [
            {
              id: 'default',
              paused: false,
              running: 0,
              status: 'ready',
              usage: {
                plugin: {
                  windows: [
                    { label: 'weekly', remainingPercent: 80, windowMinutes: 10_080, resetsAt: NOW + DAY },
                    { label: 'Pro · weekly', remainingPercent: 15, windowMinutes: 10_080, resetsAt: NOW + DAY, models: ['x-pro'] },
                  ],
                },
              },
            },
          ],
        },
        NOW,
      ) ?? []
    ).map(({ accountId, ...account }) => ({ ...account, id: `mac:${accountId}`, devices: [DEVICE] }));

    expect(modelQuota(accounts, { providerId: engine.providerId, modelId: 'x-pro', displayName: 'X Pro' }, NOW))
      .toMatchObject({ remaining: 15 });
    expect(modelQuota(accounts, { providerId: engine.providerId, modelId: 'x-lite', displayName: 'X Lite' }, NOW))
      .toMatchObject({ remaining: 80 });
  });

  it('reads plan providers by their windows', () => {
    const kimi = provider('kimi-code', { source: 'user', auth: { method: 'api-key' }, access: { kind: 'api' } });
    const accounts = [
      singleUsage(
        kimiUsage(
          kimi,
          {
            status: 'ready',
            stale: false,
            snapshot: {
              kind: 'kimi-coding-quota',
              fetchedAt: NOW,
              windows: [
                { id: 'limit_5h', usedPercent: 40, resetsAt: NOW + HOUR },
                { id: 'limit_7d', usedPercent: 55, resetsAt: NOW + 2 * DAY },
              ],
            },
          },
          NOW,
        ),
        DEVICE,
      ),
    ];

    expect(modelQuota(accounts, { providerId: 'kimi-code', modelId: 'kimi-k3', displayName: 'Kimi K3' }, NOW))
      .toMatchObject({ remaining: 45, resetsAtMs: NOW + 2 * DAY });
  });

  it('shows the pool as throttled once no account can run now', () => {
    const accounts = pooled(claude, [
      claudeMember('home', {
        fiveHour: { utilization: 100, resetsAt: sec(NOW + 48 * MIN) },
        sevenDay: { utilization: 20, resetsAt: sec(NOW + DAY) },
      }),
    ]);

    expect(modelQuota(accounts, sonnet, NOW)).toMatchObject({ remaining: 0, level: 'error', resetsAtMs: NOW + 48 * MIN });
  });

  it('treats a window the runner reports rejected as spent even when its last numbers show room', () => {
    const accounts = pooled(claude, [
      claudeMember('work', {
        fiveHour: { utilization: 45, resetsAt: sec(NOW + 2 * HOUR) },
        sevenDay: { utilization: 30, resetsAt: sec(NOW + 3 * DAY) },
        rateLimitStatus: 'rejected',
        representativeClaim: 'five_hour',
      }),
    ]);

    expect(modelQuota(accounts, sonnet, NOW)).toMatchObject({ remaining: 0, resetsAtMs: NOW + 2 * HOUR });
  });

  it('does not wait on a window that still has a sliver left', () => {
    const accounts = pooled(claude, [
      claudeMember('work', {
        fiveHour: { utilization: 100, resetsAt: sec(NOW + HOUR) },
        sevenDay: { utilization: 99.6, resetsAt: sec(NOW + 3 * DAY) },
      }),
    ]);

    expect(modelQuota(accounts, sonnet, NOW)).toMatchObject({ remaining: 0, resetsAtMs: NOW + HOUR });
  });

  it('treats the claimed window as spent while the account is on overage', () => {
    const accounts = pooled(claude, [
      claudeMember('work', {
        fiveHour: { utilization: 92, resetsAt: sec(NOW + 2 * HOUR) },
        sevenDay: { utilization: 30, resetsAt: sec(NOW + 3 * DAY) },
        usingOverage: true,
        representativeClaim: 'five_hour',
      }),
    ]);

    expect(modelQuota(accounts, sonnet, NOW)).toMatchObject({ remaining: 0, resetsAtMs: NOW + 2 * HOUR });
  });

  it('holds a cooling account at nothing left for the cooled model only', () => {
    const accounts = pooled(claude, [
      {
        ...claudeMember('work', { sevenDay: { utilization: 30, resetsAt: sec(NOW + 3 * DAY) } }),
        coolingScopes: { 'claude:opus': NOW + 10 * MIN },
      },
    ]);

    expect(modelQuota(accounts, opus, NOW)).toMatchObject({ remaining: 0, resetsAtMs: NOW + 10 * MIN });
    expect(modelQuota(accounts, sonnet, NOW)).toMatchObject({ remaining: 70 });
    expect(modelQuota(accounts, opus, NOW + 11 * MIN)).toMatchObject({ remaining: 70 });
  });

  it('treats the plan as spent with no known reset while on overage without a claim', () => {
    const accounts = pooled(claude, [
      claudeMember('work', { sevenDay: { utilization: 70, resetsAt: sec(NOW + 3 * DAY) }, usingOverage: true }),
    ]);

    expect(modelQuota(accounts, sonnet, NOW)).toMatchObject({ remaining: 0, resetsAtMs: null });
  });

  it('keeps a spent model scope\'s reset during overage without a claim', () => {
    const accounts = pooled(claude, [
      claudeMember('work', {
        sevenDay: { utilization: 40, resetsAt: sec(NOW + 3 * DAY) },
        scoped: [{ modelDisplayName: 'Opus', modelId: 'opus', utilization: 100, resetsAt: sec(NOW + 2 * DAY) }],
        usingOverage: true,
      }),
    ]);

    expect(modelQuota(accounts, opus, NOW)).toMatchObject({ remaining: 0, resetsAtMs: NOW + 2 * DAY });
  });

  it('counts down to the limiting cycle when its share only rounds to nothing', () => {
    const accounts = pooled(claude, [
      claudeMember('work', {
        fiveHour: { utilization: 10, resetsAt: sec(NOW + HOUR) },
        sevenDay: { utilization: 99.6, resetsAt: sec(NOW + 3 * DAY) },
      }),
    ]);

    expect(modelQuota(accounts, sonnet, NOW)).toMatchObject({ remaining: 0, resetsAtMs: NOW + 3 * DAY });
  });

  it('lets a known spent window recover after its reset while on overage without a claim', () => {
    const accounts = pooled(claude, [
      claudeMember('work', {
        fiveHour: { utilization: 100, resetsAt: sec(NOW + HOUR) },
        sevenDay: { utilization: 40, resetsAt: sec(NOW + 3 * DAY) },
        usingOverage: true,
      }),
    ]);

    expect(modelQuota(accounts, sonnet, NOW)).toMatchObject({ remaining: 0, resetsAtMs: NOW + HOUR });
    expect(modelQuota(accounts, sonnet, NOW + 2 * HOUR)).toMatchObject({ remaining: 60 });
  });

  it('ignores malformed scoped windows instead of failing', () => {
    const accounts = pooled(claude, [
      claudeMember('work', {
        sevenDay: { utilization: 40, resetsAt: sec(NOW + 3 * DAY) },
        scoped: { bogus: true },
        usingOverage: true,
      }),
      claudeMember('home', {
        sevenDay: { utilization: 40, resetsAt: sec(NOW + 3 * DAY) },
        scoped: [{ modelDisplayName: 7, utilization: 'x' }, null],
        usingOverage: true,
      }),
    ]);

    expect(() => modelQuota(accounts, opus, NOW)).not.toThrow();
  });

  it('counts a cooling account down to whichever block lifts last', () => {
    const accounts = pooled(claude, [
      {
        ...claudeMember('work', { sevenDay: { utilization: 100, resetsAt: sec(NOW + 3 * DAY) } }),
        coolingScopes: { '': NOW + 5 * MIN },
      },
    ]);

    expect(modelQuota(accounts, sonnet, NOW)).toMatchObject({ remaining: 0, resetsAtMs: NOW + 3 * DAY });
  });

  it('keeps a pool usable while only some of its accounts cool down', () => {
    const accounts = pooled(claude, [
      { ...claudeMember('work', { sevenDay: { utilization: 30, resetsAt: sec(NOW + 3 * DAY) } }), coolingScopes: { '': NOW + 5 * MIN } },
      claudeMember('home', { sevenDay: { utilization: 50, resetsAt: sec(NOW + 2 * DAY) } }),
    ]);

    const quota = modelQuota(accounts, sonnet, NOW)!;
    expect(quota.remaining).toBeGreaterThan(0);
    expect(quota.accounts[0]).toMatchObject({ name: 'work@acme.dev', remaining: 0, resetsAtMs: NOW + 5 * MIN });
  });

  it('counts down to the last spent window when an account is out of both', () => {
    const accounts = pooled(claude, [
      claudeMember('work', {
        fiveHour: { utilization: 100, resetsAt: sec(NOW + HOUR) },
        sevenDay: { utilization: 100, resetsAt: sec(NOW + 4 * DAY) },
      }),
    ]);

    expect(modelQuota(accounts, sonnet, NOW)).toMatchObject({ remaining: 0, resetsAtMs: NOW + 4 * DAY });
  });

  it('reads Codex window lengths stated either way', () => {
    const accounts = [
      singleUsage(
        codexUsage(
          provider('openai'),
          {
            appServerBuckets: {
              codex: {
                limitId: 'codex',
                primary: { usedPercent: 90, windowDurationMins: 300, resetsAt: sec(NOW + 3 * HOUR) },
                secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: sec(NOW + DAY) },
              },
            },
          },
          NOW,
        ),
        DEVICE,
      ),
    ];

    expect(modelQuota(accounts, { providerId: 'openai', modelId: 'gpt-6.2-sol', displayName: 'Sol' }, NOW))
      .toMatchObject({ remaining: 80 });
  });

  it('shows a Codex model bucket even when the account reports no account-wide one', () => {
    const accounts = [
      singleUsage(
        codexUsage(
          provider('openai'),
          {
            appServerBuckets: {
              'gpt-6.2-sol': {
                limitId: 'gpt-6.2-sol',
                limitName: 'GPT-6.2-Sol',
                secondary: { usedPercent: 36, windowMinutes: 10_080, resetsAt: sec(NOW + 4 * DAY) },
              },
            },
          },
          NOW,
        ),
        DEVICE,
      ),
    ];

    expect(accounts[0]!.status).toBe('unavailable');
    expect(modelQuota(accounts, { providerId: 'openai', modelId: 'gpt-6.2-sol', displayName: 'Sol' }, NOW))
      .toMatchObject({ remaining: 64 });
    expect(modelQuota(accounts, { providerId: 'openai', modelId: 'gpt-6.2-astra', displayName: 'Astra' }, NOW)).toBeNull();
  });

  it('reads a plugin model only from the windows that apply to it', () => {
    const engine: UsagePluginEngine = {
      key: 'ns:agy',
      baseKey: 'ns:agy',
      providerId: 'acp-plugin:ns:agy',
      name: 'Antigravity',
      pooled: true,
      harnessBrand: 'antigravity',
    };
    const accounts = (
      pluginPoolUsage(
        engine,
        {
          providerId: engine.providerId,
          configured: true,
          accounts: [
            {
              id: 'default',
              paused: false,
              running: 0,
              status: 'ready',
              usage: {
                plugin: {
                  windows: [
                    { label: 'weekly', remainingPercent: 80, windowMinutes: 10_080, resetsAt: NOW + DAY },
                    { label: 'Gemini Models · weekly', remainingPercent: 5, windowMinutes: 10_080, resetsAt: NOW + DAY },
                  ],
                },
              },
            },
          ],
        },
        NOW,
      ) ?? []
    ).map(({ accountId, ...account }) => ({ ...account, id: `mac:${accountId}`, devices: [DEVICE] }));

    expect(
      modelQuota(accounts, { providerId: engine.providerId, modelId: 'claude-sonnet-5', displayName: 'Claude Sonnet 5' }, NOW),
    ).toMatchObject({ remaining: 80 });
    expect(modelQuota(accounts, { providerId: engine.providerId, modelId: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }, NOW))
      .toMatchObject({ remaining: 5 });
  });

  it('does not lend an Antigravity Gemini-only reading to its Claude and GPT models', () => {
    const engine: UsagePluginEngine = {
      key: 'ns:agy',
      baseKey: 'ns:agy',
      providerId: 'acp-plugin:ns:agy',
      name: 'Antigravity',
      pooled: true,
      harnessBrand: 'antigravity',
    };
    const accounts = (
      pluginPoolUsage(
        engine,
        {
          providerId: engine.providerId,
          configured: true,
          accounts: [
            {
              id: 'default',
              paused: false,
              running: 0,
              status: 'ready',
              usage: {
                plugin: {
                  windows: [
                    { label: 'Gemini Models · weekly', remainingPercent: 70, windowMinutes: 10_080, resetsAt: NOW + DAY },
                  ],
                },
              },
            },
          ],
        },
        NOW,
      ) ?? []
    ).map(({ accountId, ...account }) => ({ ...account, id: `mac:${accountId}`, devices: [DEVICE] }));

    expect(modelQuota(accounts, { providerId: engine.providerId, modelId: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }, NOW))
      .toMatchObject({ remaining: 70 });
    expect(
      modelQuota(accounts, { providerId: engine.providerId, modelId: 'claude-sonnet-5', displayName: 'Claude Sonnet 5' }, NOW),
    ).toBeNull();
  });

  it.each([
    { title: 'with harnessBrand', engine: { key: 'ns:agy', baseKey: 'ns:agy', providerId: 'acp-plugin:ns:agy', name: 'Google Gemini', pooled: true, harnessBrand: 'antigravity' as const } },
    { title: 'without harnessBrand on canonical provider id', engine: { key: '_root__cindy-antigravity-acp:agy', baseKey: '_root__cindy-antigravity-acp:agy', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy', name: 'Google Gemini', pooled: true } },
  ])('does not lend an Antigravity Claude and GPT-only reading to Gemini models ($title)', ({ engine }) => {
    const accounts = (
      pluginPoolUsage(
        engine,
        {
          providerId: engine.providerId,
          configured: true,
          accounts: [
            {
              id: 'default',
              paused: false,
              running: 0,
              status: 'ready',
              usage: {
                plugin: {
                  windows: [
                    { label: 'Claude and GPT models · weekly', remainingPercent: 25, windowMinutes: 10_080, resetsAt: NOW + DAY },
                  ],
                },
              },
            },
          ],
        },
        NOW,
      ) ?? []
    ).map(({ accountId, ...account }) => ({ ...account, id: `mac:${accountId}`, devices: [DEVICE] }));

    expect(modelQuota(accounts, { providerId: engine.providerId, modelId: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }, NOW))
      .toBeNull();
    expect(
      modelQuota(accounts, { providerId: engine.providerId, modelId: 'claude-sonnet-5', displayName: 'Claude Sonnet 5' }, NOW),
    ).toMatchObject({ remaining: 25 });
  });

  it('filters fallback plugin windows by target model and keeps raw labels for weighting', () => {
    const providerId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const base = {
      family: 'plugin' as const,
      providerId,
      brand: 'Google Gemini',
      harnessBrand: 'antigravity' as const,
      label: null,
      identity: null,
      plan: 'Pro',
      capacityPlan: 'pro',
      status: 'ready' as const,
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: NOW,
      running: 0,
      pooled: true,
      accountKeys: [],
      devices: [DEVICE],
    };
    const claudeDup: UsageAccount = {
      ...base,
      id: 'mac:claude-dup',
      windows: [
        {
          id: 'Claude and GPT models · weekly#2',
          kind: 'week',
          label: null,
          usedPercent: 0,
          resetsAtMs: NOW + DAY,
          windowMinutes: 10_080,
          group: 'Claude and GPT models',
          rawLabel: 'Claude and GPT models · weekly',
        },
      ],
    };
    const claudeById: UsageAccount = {
      ...base,
      id: 'mac:claude-id',
      windows: [
        {
          id: 'Claude and GPT models · weekly',
          kind: 'week',
          label: null,
          usedPercent: 0,
          resetsAtMs: NOW + DAY,
          windowMinutes: 10_080,
          group: 'Claude and GPT models',
        },
      ],
    };
    const geminiOnly: UsageAccount = {
      ...base,
      id: 'mac:gemini-only',
      windows: [
        {
          id: 'Gemini Models · weekly',
          kind: 'week',
          label: null,
          usedPercent: 100,
          resetsAtMs: NOW + DAY,
          windowMinutes: 10_080,
          group: 'Gemini Models',
        },
      ],
    };
    const sharedWeekly: UsageAccount = {
      ...base,
      id: 'mac:shared-weekly',
      windows: [
        {
          id: 'weekly',
          kind: 'week',
          label: null,
          usedPercent: 100,
          resetsAtMs: NOW + DAY,
          windowMinutes: 10_080,
          rawLabel: 'weekly',
        },
      ],
    };
    const claudeTarget = { providerId, modelId: 'claude-sonnet-5', displayName: 'Claude Sonnet 5' };
    const geminiTarget = { providerId, modelId: 'gemini-4-neon', displayName: 'Gemini 4 Neon' };

    expect(modelQuota([claudeDup, geminiOnly], claudeTarget, NOW)).toMatchObject({
      remaining: 100,
      accounts: [{ id: 'mac:claude-dup', remaining: 100 }],
    });
    expect(modelQuota([claudeDup, geminiOnly], geminiTarget, NOW)).toMatchObject({
      remaining: 0,
      accounts: [{ id: 'mac:gemini-only', remaining: 0 }],
    });
    expect(modelQuota([claudeDup, sharedWeekly], claudeTarget, NOW)).toMatchObject({
      remaining: 2,
      weighted: true,
    });
    expect(modelQuota([claudeById, sharedWeekly], claudeTarget, NOW)).toMatchObject({
      remaining: 2,
      weighted: true,
    });

    const geminiWithSharedShort: UsageAccount = {
      ...base,
      id: 'mac:gemini-short',
      windows: [
        {
          id: '5h',
          kind: 'session',
          label: null,
          usedPercent: 90,
          resetsAtMs: NOW + HOUR,
          windowMinutes: 300,
          rawLabel: '5h',
        },
        {
          id: 'Gemini Models · weekly',
          kind: 'week',
          label: null,
          usedPercent: 20,
          resetsAtMs: NOW + DAY,
          windowMinutes: 10_080,
          group: 'Gemini Models',
          rawLabel: 'Gemini Models · weekly',
        },
      ],
    };
    expect(modelQuota([geminiWithSharedShort], geminiTarget, NOW)).toMatchObject({
      remaining: 80,
    });
  });

  it('shows nothing for a plugin model that matches none of its quota groups', () => {
    const engine: UsagePluginEngine = {
      key: 'ns:agy',
      baseKey: 'ns:agy',
      providerId: 'acp-plugin:ns:agy',
      name: 'Antigravity',
      pooled: true,
    };
    const accounts = (
      pluginPoolUsage(
        engine,
        {
          providerId: engine.providerId,
          configured: true,
          accounts: [
            {
              id: 'default',
              paused: false,
              running: 0,
              status: 'ready',
              usage: {
                plugin: {
                  windows: [
                    { label: 'Gemini Models · weekly', remainingPercent: 70, windowMinutes: 10_080, resetsAt: NOW + DAY },
                    { label: 'Claude and GPT models · weekly', remainingPercent: 5, windowMinutes: 10_080, resetsAt: NOW + DAY },
                  ],
                },
              },
            },
          ],
        },
        NOW,
      ) ?? []
    ).map(({ accountId, ...account }) => ({ ...account, id: `mac:${accountId}`, devices: [DEVICE] }));

    expect(modelQuota(accounts, { providerId: engine.providerId, modelId: 'kimi-k3', displayName: 'Kimi K3' }, NOW)).toBeNull();
  });

  it('shows nothing for another provider, signed-out accounts, or readings whose windows have all reset', () => {
    const accounts = pooled(claude, [
      claudeMember('work', { sevenDay: { utilization: 40, resetsAt: sec(NOW + HOUR) } }),
    ]);

    expect(modelQuota(undefined, sonnet, NOW)).toBeNull();
    expect(modelQuota(accounts, { ...sonnet, providerId: 'anthropic-work' }, NOW)).toBeNull();
    expect(modelQuota(accounts, sonnet, NOW + 2 * HOUR)).toBeNull();
    expect(modelQuota(pooled(claude, [claudeMember('gone', {}, 'signed-out')]), sonnet, NOW)).toBeNull();
  });

  it('attaches model-applicable active windows onto each ModelQuotaAccount', () => {
    const accounts = pooled(claude, [
      claudeMember('work', {
        fiveHour: { utilization: 25, resetsAt: sec(NOW + 2 * HOUR) },
        sevenDay: { utilization: 40, resetsAt: sec(NOW + 3 * DAY) },
        scoped: [
          { modelDisplayName: 'Opus', modelId: 'opus', utilization: 80, resetsAt: sec(NOW + 2 * DAY) },
          { modelDisplayName: 'Sonnet', modelId: 'sonnet', utilization: 10, resetsAt: sec(NOW + 2 * DAY) },
        ],
      }),
    ]);

    const opusQuota = modelQuota(accounts, opus, NOW)!;
    expect(opusQuota.accounts[0]!.windows.map((w) => w.kind)).toEqual(['session', 'week', 'scoped']);
    expect(opusQuota.accounts[0]!.windows[2]!.label).toBe('Opus');

    const sonnetQuota = modelQuota(accounts, sonnet, NOW)!;
    expect(sonnetQuota.accounts[0]!.windows[2]!.label).toBe('Sonnet');
  });
});
