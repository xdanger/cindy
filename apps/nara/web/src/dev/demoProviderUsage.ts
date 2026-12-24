/**
 * Dev fixture answers for the Settings → Usage page (`?demo=`). They are raw runner payloads
 * fed through the production readers, so the demo exercises the same parsing as a real runner.
 */
import {
  USAGE_OVERVIEW_CHANNEL,
  type UsageInvoke,
} from '../net/providerUsageRead';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function oauthProvider(id: string, name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name,
    source: 'builtin',
    connected: true,
    models: {},
    auth: { method: 'oauth' },
    access: { kind: 'subscription' },
    ...extra,
  };
}

export const DEMO_USAGE_PROVIDERS: Readonly<Record<string, readonly Record<string, unknown>[]>> = {
  'runner-studio': [
    oauthProvider('anthropic', 'Anthropic'),
    oauthProvider('openai', 'OpenAI'),
    oauthProvider('xai', 'xAI', {
      auth: { method: 'oauth', native: 'xai' },
      agents: ['pi'],
      routing: { pi: {} },
      models: {
        pi: [{ id: 'grok-5', name: 'Grok 5', group: 'xai', efforts: ['low', 'high'], defaultEffort: 'high', contextWindow: 256_000 }],
      },
    }),
    {
      id: 'kimi-code',
      name: 'Kimi Code',
      source: 'user',
      connected: true,
      models: {},
      auth: { method: 'api-key' },
      access: { kind: 'api' },
      kimiCodingUsageAgents: ['claude-code'],
    },
  ],
  'runner-linux': [
    oauthProvider('anthropic', 'Anthropic'),
    oauthProvider('openai', 'OpenAI'),
    {
      id: 'glm',
      name: 'GLM Coding Plan',
      source: 'user',
      connected: true,
      models: {},
      auth: { method: 'api-key' },
      access: { kind: 'api' },
      zhipuCodingPlanUsage: true,
    },
  ],
};

const ANTIGRAVITY = {
  key: '_ns__local__antigravity:agy',
  providerId: 'acp-plugin:_ns__local__antigravity:agy',
};

/** Remaining % of: Gemini weekly, Gemini 5h, Claude/GPT weekly, Claude/GPT 5h. */
function antigravityMember(
  id: string,
  identity: string,
  now: number,
  remaining: [number, number, number, number],
  running: number,
  extra: { updatedAgoMs?: number; usageRefreshTimedOut?: true } = {},
): Record<string, unknown> {
  const window = (label: string, left: number, minutes: number, resetIn: number | null) => ({
    label,
    remainingPercent: left,
    windowMinutes: minutes,
    ...(resetIn !== null ? { resetsAt: now + resetIn } : {}),
  });
  return {
    id,
    identity,
    paused: false,
    running,
    status: 'ready',
    plan: 'Google AI Ultra',
    ...(extra.usageRefreshTimedOut ? { usageRefreshTimedOut: true } : {}),
    usage: {
      plugin: {
        updatedAt: now - (extra.updatedAgoMs ?? 3 * MIN),
        windows: [
          window('Gemini Models · weekly', remaining[0], 10_080, 5 * DAY + 2 * HOUR),
          window('Gemini Models · 5h', remaining[1], 300, 3 * HOUR + 10 * MIN),
          window('Claude and GPT models · weekly', remaining[2], 10_080, remaining[2] < 100 ? 6 * DAY : null),
          window('Claude and GPT models · 5h', remaining[3], 300, remaining[3] < 100 ? 4 * HOUR : null),
        ],
      },
    },
  };
}

function claudeWork(now: number, running: number): Record<string, unknown> {
  return {
    id: 'default',
    paused: false,
    running,
    status: 'ready',
    identity: 'work@acme.dev',
    accountKey: 'claude-work',
    plan: 'max',
    planTier: 'max_20x',
    usage: {
      claude: {
        fiveHour: { utilization: 62, resetsAt: (now + 2 * HOUR + 14 * MIN) / 1000 },
        sevenDay: { utilization: 31, resetsAt: (now + 3 * DAY + 5 * HOUR) / 1000 },
        scoped: [
          { modelDisplayName: 'Opus', modelId: 'opus', utilization: 88, resetsAt: (now + 3 * DAY + 5 * HOUR) / 1000 },
        ],
        source: 'oauth-endpoint',
        updatedAt: now - 40_000,
      },
    },
  };
}

/** A Claude login with only its weekly window: enough of them fold into one provider row. */
function claudeExtra(now: number, id: string, identity: string, used: number, resetIn: number): Record<string, unknown> {
  return {
    id,
    paused: false,
    running: 0,
    status: 'ready',
    identity,
    accountKey: `claude-${id}`,
    plan: 'max',
    planTier: 'max_5x',
    usage: {
      claude: {
        fiveHour: { utilization: Math.min(used, 40), resetsAt: (now + 3 * HOUR) / 1000 },
        sevenDay: { utilization: used, resetsAt: (now + resetIn) / 1000 },
        source: 'oauth-endpoint',
        updatedAt: now - 50_000,
      },
    },
  };
}

function codexMember(
  now: number,
  id: string,
  used: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    paused: false,
    running: 0,
    status: 'ready',
    identity: `${id}@acme.dev`,
    accountKey: `codex-${id}`,
    planType: 'pro',
    usage: {
      codex: {
        planType: 'pro',
        buckets: {
          codex: {
            limitId: 'codex',
            limitName: 'Codex',
            updatedAt: now - 20_000,
            secondary: { usedPercent: used, windowMinutes: 10_080, resetsAt: (now + 2 * DAY + 3 * HOUR) / 1000 },
          },
        },
        ...extra,
      },
    },
  };
}

function demoInvoke(now: number): UsageInvoke {
  return async (deviceId, channel, args) => {
    const request = (args[0] ?? {}) as { providerId?: string };
    if (channel === 'maker:list-plugin-engines' && deviceId === 'runner-studio') {
      return [
        {
          key: ANTIGRAVITY.key,
          providerId: ANTIGRAVITY.providerId,
          name: 'Google Gemini',
          reportsUsage: true,
          availability: { state: 'available' },
          accounts: { methods: [{ id: 'google', kind: 'browser' }] },
        },
      ];
    }
    if (channel === 'maker:subscription-accounts' && request.providerId === ANTIGRAVITY.providerId) {
      return {
        providerId: ANTIGRAVITY.providerId,
        configured: true,
        accounts: [
          antigravityMember('default', 'gemini@acme.dev', now, [96, 94, 100, 100], 2),
          antigravityMember('cindy-demo-agy-2', 'research@acme.dev', now, [72, 41, 88, 100], 0, {
            updatedAgoMs: 14 * MIN,
            usageRefreshTimedOut: true,
          }),
          {
            id: 'cindy-demo-agy-3',
            identity: 'sandbox@acme.dev',
            paused: false,
            running: 0,
            status: 'ready',
            plan: 'Google AI Pro',
            usageRefreshTimedOut: true,
          },
        ],
      };
    }
    if (channel === 'maker:subscription-accounts') {
      if (request.providerId === 'anthropic' && deviceId === 'runner-studio') {
        return {
          providerId: 'anthropic',
          kind: 'anthropic',
          configured: true,
          accounts: [
            claudeWork(now, 2),
            {
              id: 'personal',
              paused: false,
              running: 0,
              status: 'limited',
              identity: 'me@home.io',
              label: 'Personal',
              accountKey: 'claude-personal',
              plan: 'max',
              planTier: 'max_5x',
              usage: {
                claude: {
                  fiveHour: { utilization: 100, resetsAt: (now + 48 * MIN) / 1000 },
                  sevenDay: { utilization: 74, resetsAt: (now + 1 * DAY + 2 * HOUR) / 1000 },
                  source: 'oauth-endpoint',
                  updatedAt: now - 70_000,
                },
              },
            },
          ],
        };
      }
      if (request.providerId === 'anthropic') {
        return {
          providerId: 'anthropic',
          kind: 'anthropic',
          configured: true,
          accounts: [
            claudeWork(now, 1),
            claudeExtra(now, 'siena', 'siena@acme.dev', 0, 3 * DAY + HOUR),
            claudeExtra(now, 'alex', 'alex@acme.dev', 88, 3 * DAY + 11 * HOUR),
            claudeExtra(now, 'dash', 'dash@acme.dev', 29, 2 * DAY + 4 * HOUR),
          ],
        };
      }
      if (request.providerId === 'openai' && deviceId === 'runner-studio') {
        return {
          providerId: 'openai',
          kind: 'openai',
          configured: true,
          accounts: [
            {
              id: 'default',
              paused: false,
              running: 1,
              status: 'ready',
              identity: 'dev@acme.dev',
              accountKey: 'codex-acme',
              planType: 'pro',
              usage: {
                codex: {
                  planType: 'pro',
                  buckets: {
                    codex: {
                      limitId: 'codex',
                      limitName: 'Codex',
                      updatedAt: now - 20_000,
                      primary: { usedPercent: 22, windowMinutes: 300, resetsAt: (now + 3 * HOUR + 6 * MIN) / 1000 },
                      secondary: { usedPercent: 100, windowMinutes: 10_080, resetsAt: (now + 1 * DAY + 5 * HOUR) / 1000 },
                    },
                    'gpt-6.2-sol': {
                      limitId: 'gpt-6.2-sol',
                      limitName: 'GPT-6.2-Sol',
                      updatedAt: now - 20_000,
                      primary: { usedPercent: 8, windowMinutes: 300, resetsAt: (now + 4 * HOUR) / 1000 },
                      secondary: { usedPercent: 36, windowMinutes: 10_080, resetsAt: (now + 4 * DAY) / 1000 },
                    },
                  },
                  credits: { hasCredits: true, unlimited: false, balance: '33000' },
                },
              },
            },
          ],
        };
      }
      if (request.providerId === 'openai') {
        return {
          providerId: 'openai',
          kind: 'openai',
          configured: true,
          accounts: [
            codexMember(now, 'ops', 100, { credits: { hasCredits: true, unlimited: true, balance: null } }),
            codexMember(now, 'ci', 100),
            codexMember(now, 'build', 95, { credits: { hasCredits: true, unlimited: false, balance: '120' } }),
            codexMember(now, 'qa', 38),
            { id: 'team', paused: false, running: 0, status: 'signed-out', identity: 'team@acme.dev', planType: 'team' },
          ],
        };
      }
      throw Object.assign(new Error('[NOT_FOUND] no pool'), { code: 'NOT_FOUND' });
    }
    if (channel === 'maker:usage:xai-subscription') {
      return {
        planLabel: 'SuperGrok',
        creditUsagePercent: 100,
        resetsAt: (now + 5 * DAY + 3 * HOUR) / 1000,
        prepaidBalance: 18.4,
        updatedAt: now - 3 * MIN,
      };
    }
    if (channel === 'maker:usage:kimi-coding') {
      return {
        status: 'ready',
        stale: false,
        snapshot: {
          kind: 'kimi-coding-quota',
          fetchedAt: now - 90_000,
          windows: [
            { id: 'limit_5h', usedPercent: 40, resetsAt: now + 1 * HOUR + 30 * MIN },
            { id: 'limit_7d', usedPercent: 55, resetsAt: now + 2 * DAY + 8 * HOUR },
            { id: 'limit_month_total', usedPercent: 20, resetsAt: now + 19 * DAY },
          ],
        },
      };
    }
    if (channel === 'maker:usage:zhipu-coding-plan') {
      return {
        status: 'ready',
        stale: false,
        snapshot: {
          kind: 'zhipu-coding-plan-quota',
          noPlan: false,
          level: 'pro',
          fetchedAt: now - 2 * MIN,
          fiveHour: { usedPercent: 5, resetsAt: now + 4 * HOUR + 20 * MIN },
          weekly: { usedPercent: 97, resetsAt: now + 6 * DAY },
        },
      };
    }
    if (channel === USAGE_OVERVIEW_CHANNEL) {
      const days: string[] = [];
      const daily: Record<string, unknown>[] = [];
      for (let i = 29; i >= 0; i -= 1) {
        const date = new Date(now - i * DAY);
        days.push(
          `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
        );
        // Deterministic weekday-shaped load; weekends are quiet.
        const weekend = date.getDay() === 0 || date.getDay() === 6;
        const wave = 0.6 + 0.4 * Math.sin((29 - i) * 0.9);
        const base = (weekend ? 6 : 38) * wave;
        const claude = Math.round(base * 100) / 100;
        const codex = Math.round(base * 0.55 * 100) / 100;
        const pi = (29 - i) % 4 === 0 ? Math.round(base * 0.2 * 100) / 100 : 0;
        const tokens = i === 0 ? [claude * 1.9e6, codex * 2.4e6, pi * 1.1e6, 0, 420_000] : [claude * 1.9e6, codex * 2.4e6, pi * 1.1e6];
        daily.push({
          money: [claude, codex, pi],
          ...(i === 0 ? { acpMissingPrice: true } : {}),
          paid: Math.round(pi * 100) / 100,
          tokens,
          models: [claude * 0.7, codex, claude * 0.3, pi],
          modelTokens: [tokens[0]! * 0.55, tokens[1]!, tokens[0]! * 0.45, tokens[2]!],
        });
      }
      return {
        ok: true,
        snapshot: {
          version: 1,
          generatedAtMs: now,
          updatedAtMs: now - MIN,
          locale: 'en',
          moneySymbol: '$',
          sources: [
            { id: 'cindy', kind: 'balance', name: 'Balance', value: '$86.20', fill: 0.43, level: 'normal', resetsAtMs: null },
          ],
          providerBalances: [
            { providerId: 'deepseek', name: 'DeepSeek', currency: 'CNY', totalBalance: '1268.40', fetchedAtMs: now - 2 * MIN },
            { providerId: 'deepseek', name: 'DeepSeek', currency: 'USD', totalBalance: '8.20', fetchedAtMs: now - 2 * MIN },
          ],
          usage: {
            scope: 'all',
            days,
            daily,
            models: [
              { name: 'Claude Opus 4.7', harness: 'claude-code' },
              { name: 'GPT-6 Astra', harness: 'codex' },
              { name: 'Claude Sonnet 5', harness: 'claude-code' },
            ],
          },
          strings: {},
        },
      };
    }
    throw Object.assign(new Error(`[CHANNEL_NOT_ALLOWED] ${channel}`), { code: 'CHANNEL_NOT_ALLOWED' });
  };
}

export function createDemoUsageInvoke(now: number): UsageInvoke {
  return demoInvoke(now);
}
