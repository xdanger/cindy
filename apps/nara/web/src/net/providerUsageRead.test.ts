/**
 * 测试价值
 * - 生产入口与可观察结果：经 `readDeviceProviderUsage`（设置 → 用量页读取一台电脑额度的唯一入口）
 *   验证各通道的调用参数与解析结果，以及 `mergeUsageAccounts` / `groupUsageAccounts` /
 *   `parseUsageOverview` 最终给页面的账号卡片与 30 天用量。
 * - Bug／规则依据：`docs/dev-rules/protocol-compatibility/provider-multi-subscription-accounts.md`
 *   （老被控端不认账号参数时不得把内置账号的额度借给具名账号）；`server-channel-review.md`
 *   （一个 provider 读取失败不得拖垮同一台电脑的其它读取）；对齐桌面端
 *   `menubar/remoteSubscriptions.ts` + `collect.ts` 的读取与同账号合并规则。
 * - 现有覆盖缺口：Nara 此前不读取任何额度通道，没有相邻测试。
 * - 最小失败输入：见各用例名。
 * - tier：unit（纯函数 + 注入的 invoke，无 DOM、无网络）。
 * - 实测耗时：单独运行 < 1s。
 */
import { describe, expect, it } from 'vitest';
import {
  bindingWindow,
  dayValue,
  evenPaceRemaining,
  groupUsageAccounts,
  mergeUsageAccounts,
  parseUsageOverview,
  retainedUsageAccount,
  usageLevel,
  type UsageAccount,
} from '../providerUsage';
import { PLUGIN_ENGINE_LIST_FAILED, readDeviceProviderUsage, type UsageInvoke } from './providerUsageRead';

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const sec = (ms: number) => ms / 1000;

const oauth = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  source: 'builtin',
  connected: true,
  models: {},
  auth: { method: 'oauth' },
  access: { kind: 'subscription' },
  ...extra,
});

/** Runners list no plugin engines unless a test is about them (`plugins: true`). */
function recorder(
  handler: (channel: string, args: unknown[]) => unknown,
  { plugins = false }: { plugins?: boolean } = {},
): {
  invoke: UsageInvoke;
  calls: Array<[string, unknown[]]>;
} {
  const calls: Array<[string, unknown[]]> = [];
  return {
    calls,
    invoke: async (_deviceId, channel, args) => {
      if (!plugins && channel === 'maker:list-plugin-engines') return [];
      calls.push([channel, args]);
      return handler(channel, args);
    },
  };
}

const notAllowed = (channel: string) =>
  Object.assign(new Error(`[CHANNEL_NOT_ALLOWED] ${channel}`), { code: 'CHANNEL_NOT_ALLOWED' });

const read = (invoke: UsageInvoke, providers: unknown[], deviceId = 'mac') =>
  readDeviceProviderUsage({ invoke, device: { id: deviceId, name: deviceId }, providers, nowMs: NOW });

const claudePool = (accounts: Record<string, unknown>[]) => ({
  providerId: 'anthropic',
  kind: 'anthropic',
  configured: true,
  accounts,
});

const claudeMember = (id: string, identity: string, extra: Record<string, unknown> = {}) => ({
  id,
  paused: false,
  running: 0,
  status: 'ready',
  identity,
  plan: 'max',
  planTier: 'max_20x',
  usage: {
    claude: {
      fiveHour: { utilization: 62, resetsAt: sec(NOW + 2 * HOUR) },
      sevenDay: { utilization: 31, resetsAt: sec(NOW + 3 * DAY) },
      scoped: [{ modelDisplayName: 'Opus', modelId: 'opus', utilization: 88, resetsAt: sec(NOW + 3 * DAY) }],
    },
  },
  ...extra,
});

describe('readDeviceProviderUsage', () => {
  it('reads every pool member, skipping paused ones and the never-used built-in slot', async () => {
    const { invoke, calls } = recorder(() =>
      claudePool([
        claudeMember('work', 'work@acme.dev', { running: 2, label: 'Work' }),
        claudeMember('spare', 'spare@acme.dev', { paused: true }),
        { id: 'default', paused: false, running: 0, status: 'signed-out' },
        { id: 'old', paused: false, running: 0, status: 'signed-out', identity: 'old@acme.dev' },
      ]),
    );
    const result = await read(invoke, [oauth('anthropic')]);

    expect(calls).toEqual([['maker:subscription-accounts', [{ action: 'read', providerId: 'anthropic' }]]]);
    expect(result.failedProviderIds).toEqual([]);
    expect(result.accounts.map((a) => [a.id, a.status, a.identity, a.plan, a.running])).toEqual([
      ['mac:anthropic:account:work', 'ready', 'work@acme.dev', 'Max 20×', 2],
      ['mac:anthropic:account:old', 'signed-out', 'old@acme.dev', null, 0],
    ]);
    expect(result.accounts[0]!.windows.map((w) => [w.kind, w.label, w.usedPercent])).toEqual([
      ['session', null, 62],
      ['week', null, 31],
      ['scoped', 'Opus', 88],
    ]);
    // A signed-out member keeps its card but never shows numbers from before it signed out.
    expect(result.accounts[1]!.windows).toEqual([]);
  });

  it('keeps the capacity estimates the runner reports for each signed-in pool member', async () => {
    const weekly = {
      poolKey: 'weekly',
      windowMinutes: 10_080,
      status: 'ready',
      fullUsd: 1200,
      fullTokens: 2_400_000_000,
      remainingUsd: 600,
      remainingTokens: 1_200_000_000,
      remainingPercent: 50,
      currentWindowUsd: 100,
      currentWindowTokens: 200_000_000,
      cacheReadRatio: 0.95,
      sampleCount: 4,
      observedDeltaPercent: 16,
      requiredDeltaPercent: 10,
      updatedAtMs: NOW,
    };
    const { invoke } = recorder(() =>
      claudePool([
        claudeMember('work', 'work@acme.dev', { capacity: [weekly, { poolKey: 'weekly', status: 'bogus' }] }),
        claudeMember('home', 'home@acme.dev', { capacity: 'nope' }),
        { id: 'old', paused: false, running: 0, status: 'signed-out', identity: 'old@acme.dev', capacity: [weekly] },
      ]),
    );
    const result = await read(invoke, [oauth('anthropic')]);

    expect(
      result.accounts.map((a) => [a.id, a.capacityPlan, a.capacity?.map((e) => [e.poolKey, e.fullUsd])]),
    ).toEqual([
      ['mac:anthropic:account:work', 'max_20x', [['weekly', 1200]]],
      ['mac:anthropic:account:home', 'max_20x', undefined],
      ['mac:anthropic:account:old', undefined, undefined],
    ]);

    const elsewhere = await read(
      recorder(() => claudePool([claudeMember('work', 'work@acme.dev', { capacity: [{ ...weekly, status: 'warming' }] })]))
        .invoke,
      [oauth('anthropic')],
      'mini',
    );
    const fresher = { ...elsewhere.accounts[0]!, updatedAtMs: NOW + HOUR };
    const [merged] = mergeUsageAccounts([result.accounts[0]!, fresher]);
    expect(merged!.devices.map((d) => d.id)).toEqual(['mini', 'mac']);
    expect(merged!.capacity?.map((e) => e.status)).toEqual(['ready']);
    const [downgraded] = mergeUsageAccounts([result.accounts[0]!, { ...fresher, capacityPlan: 'pro' }]);
    expect(downgraded!.capacity?.map((e) => e.status)).toEqual(['warming']);
    const { capacityPlan: _olderPlan, ...older } = result.accounts[0]!;
    const { capacityPlan: _fresherPlan, ...fresherUnknown } = fresher;
    const [unconfirmed] = mergeUsageAccounts([older, fresherUnknown]);
    expect(unconfirmed!.capacity?.map((e) => e.status)).toEqual(['warming']);
  });

  it('falls back to the built-in account channel only when the runner predates account pools', async () => {
    const { invoke, calls } = recorder((channel) => {
      if (channel === 'maker:subscription-accounts') throw notAllowed(channel);
      return { fiveHour: { utilization: 10, resetsAt: sec(NOW + HOUR) }, subscriptionType: 'pro' };
    });
    const result = await read(invoke, [oauth('anthropic')]);

    expect(calls[1]).toEqual([
      'maker:usage:claude-subscription',
      ['anthropic', false, 'default-subscription-account'],
    ]);
    expect(result.accounts.map((a) => [a.id, a.plan, a.capacityPlan, a.windows.length])).toEqual([
      ['mac:anthropic', 'Pro', 'pro', 1],
    ]);
  });

  it('keeps the previous cards of a provider whose pool read failed for another reason', async () => {
    const { invoke, calls } = recorder(() => {
      throw Object.assign(new Error('[IPC_ERROR] busy'), { code: 'IPC_ERROR' });
    });
    const result = await read(invoke, [oauth('anthropic')]);

    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ accounts: [], failedProviderIds: ['anthropic'] });
  });

  it('rejects a named account whose answer does not echo its provider id', async () => {
    const named = oauth('claude-team', { source: 'user', auth: { method: 'oauth', native: 'claude' } });
    const { invoke, calls } = recorder(() => ({ fiveHour: { utilization: 99, resetsAt: sec(NOW + HOUR) } }));
    const result = await read(invoke, [named]);

    expect(calls).toEqual([['maker:usage:claude-subscription', ['claude-team']]]);
    expect(result).toMatchObject({ accounts: [], failedProviderIds: ['claude-team'] });
  });

  it('reads Codex from the generic bucket and never from a model promotion', async () => {
    const { invoke } = recorder(() => ({
      providerId: 'openai',
      configured: true,
      accounts: [
        {
          id: 'default',
          paused: false,
          running: 1,
          status: 'ready',
          identity: 'dev@acme.dev',
          planType: 'pro',
          usage: {
            codex: {
              buckets: {
                spark: {
                  limitName: 'GPT-Spark',
                  primary: { usedPercent: 1, windowMinutes: 300, resetsAt: sec(NOW + HOUR) },
                },
                codex: {
                  limitName: 'Codex',
                  primary: { usedPercent: 91, windowMinutes: 10_080, resetsAt: sec(NOW + DAY) },
                  secondary: { usedPercent: 22, windowMinutes: 300, resetsAt: sec(NOW + 3 * HOUR) },
                },
              },
              credits: { hasCredits: true, unlimited: false, balance: '1250' },
            },
          },
        },
      ],
    }));
    const [account] = (await read(invoke, [oauth('openai')])).accounts;

    expect(account).toMatchObject({ family: 'codex', plan: 'Pro', credits: 1250, running: 1 });
    // Shortest window first, whichever slot the service put it in.
    expect(account!.windows.map((w) => [w.id, w.usedPercent])).toEqual([
      ['session', 22],
      ['week', 91],
    ]);
  });

  it('formats Claude and Codex plan labels via shared helpers while hiding unknown Codex plans', async () => {
    const { invoke } = recorder((channel, args) => {
      const providerId = (args[0] as { providerId: string }).providerId;
      if (providerId === 'anthropic') {
        return claudePool([
          claudeMember('max5', 'm5@acme.dev', { plan: 'max', planTier: 'max_5x' }),
          claudeMember('pro', 'pro@acme.dev', { plan: 'PRO', planTier: undefined }),
        ]);
      }
      return {
        providerId: 'openai',
        configured: true,
        accounts: [
          { id: 'ent', paused: false, running: 0, status: 'ready', identity: 'e@acme.dev', planType: 'enterprise_cbp_usage_based' },
          { id: 'biz', paused: false, running: 0, status: 'ready', identity: 'b@acme.dev', planType: 'self_serve_business_usage_based' },
          { id: 'unk', paused: false, running: 0, status: 'ready', identity: 'u@acme.dev', planType: 'unknown' },
          { id: 'unkUpper', paused: false, running: 0, status: 'ready', identity: 'u2@acme.dev', planType: 'UNKNOWN' },
        ],
      };
    });
    const result = await read(invoke, [oauth('anthropic'), oauth('openai')]);
    expect(result.accounts.map((a) => [a.identity, a.plan])).toEqual([
      ['m5@acme.dev', 'Max 5×'],
      ['pro@acme.dev', 'Pro'],
      ['e@acme.dev', 'Enterprise CBP Usage Based'],
      ['b@acme.dev', 'Self Serve Business Usage Based'],
      ['u@acme.dev', null],
      ['u2@acme.dev', null],
    ]);
  });

  it('reads API coding plans and drops readings the runner marks stale or already reset', async () => {
    const kimi = { id: 'kimi', name: 'Kimi Code', connected: true, models: {}, auth: { method: 'api-key' }, kimiCodingUsageAgents: ['pi'] };
    const glm = { id: 'glm', name: 'GLM', connected: true, models: {}, auth: { method: 'api-key' }, zhipuCodingPlanUsage: true };
    const noPlan = { ...glm, id: 'glm-payg' };
    const { invoke } = recorder((channel, args) => {
      const providerId = (args[0] as { providerId: string }).providerId;
      if (channel === 'maker:usage:kimi-coding') {
        return {
          status: 'ready',
          stale: false,
          snapshot: {
            kind: 'kimi-coding-quota',
            fetchedAt: NOW - 1000,
            windows: [
              { id: 'limit_5h', usedPercent: 40, resetsAt: NOW - 1 },
              { id: 'limit_7d', usedPercent: 55, resetsAt: NOW + DAY },
              { id: 'limit_month_code', usedPercent: 20, resetsAt: null },
            ],
          },
        };
      }
      if (providerId === 'glm-payg') return { status: 'unsupported' };
      return {
        status: 'ready',
        stale: true,
        snapshot: { kind: 'zhipu-coding-plan-quota', noPlan: false, fetchedAt: NOW, fiveHour: { usedPercent: 5, resetsAt: NOW + HOUR }, weekly: null },
      };
    });
    const accounts = (await read(invoke, [kimi, glm, noPlan])).accounts;

    expect(accounts.map((a) => [a.providerId, a.status, a.windows.map((w) => `${w.kind}:${w.label ?? ''}`)])).toEqual([
      ['kimi', 'ready', ['week:', 'month:code']],
      // Stale numbers are not shown as current; a key without a coding plan has no card at all.
      ['glm', 'unavailable', []],
    ]);
  });

  it('ignores providers that are disconnected, suspended or have no readable quota', async () => {
    const { invoke, calls } = recorder(() => null);
    const result = await read(invoke, [
      oauth('anthropic', { connected: false }),
      oauth('openai', { suspended: true }),
      { id: 'deepseek', name: 'DeepSeek', connected: true, models: {}, auth: { method: 'api-key' }, access: { kind: 'api' } },
      null,
    ]);

    expect(calls).toEqual([]);
    expect(result.accounts).toEqual([]);
  });
});

function account(overrides: Partial<UsageAccount>): UsageAccount {
  return {
    id: 'a',
    family: 'claude',
    providerId: 'anthropic',
    brand: 'Claude',
    label: null,
    identity: null,
    plan: null,
    status: 'ready',
    windows: [
      { id: 'session', kind: 'session', label: null, usedPercent: 40, resetsAtMs: NOW + HOUR, windowMinutes: 300 },
    ],
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
    updatedAtMs: NOW,
    running: 0,
    pooled: false,
    accountKeys: [],
    devices: [{ id: 'mac', name: 'Mac' }],
    ...overrides,
  };
}

describe('mergeUsageAccounts', () => {
  it.each([
    {
      name: 'one email on two computers is one card listing both',
      a: { accountKeys: ['claude:identity:me@x.io'], running: 2 },
      b: { accountKeys: ['claude:identity:me@x.io'], running: 1, devices: [{ id: 'pc', name: 'PC' }] },
      cards: [{ devices: ['mac', 'pc'], running: 3 }],
    },
    {
      name: 'a shared workspace id with different emails stays two cards',
      a: { family: 'codex' as const, accountKeys: ['codex:id:ws1', 'codex:identity:a@x.io'] },
      b: { family: 'codex' as const, accountKeys: ['codex:id:ws1', 'codex:identity:b@x.io'] },
      cards: [{ devices: ['mac'], running: 0 }, { devices: ['mac'], running: 0 }],
    },
    {
      name: 'pooled Codex accounts never merge on the email alone',
      a: { family: 'codex' as const, pooled: true, accountKeys: ['codex:identity:a@x.io'] },
      b: { family: 'codex' as const, pooled: true, accountKeys: ['codex:identity:a@x.io'] },
      cards: [{ devices: ['mac'], running: 0 }, { devices: ['mac'], running: 0 }],
    },
    {
      name: 'without any key, identical reset times identify the account',
      a: {},
      b: { devices: [{ id: 'pc', name: 'PC' }] },
      cards: [{ devices: ['mac', 'pc'], running: 0 }],
    },
    {
      name: 'two keyless connections on one computer stay separate however alike their windows',
      a: { family: 'kimi' as const, providerId: 'kimi-a' },
      b: { family: 'kimi' as const, providerId: 'kimi-b' },
      cards: [{ devices: ['mac'], running: 0 }, { devices: ['mac'], running: 0 }],
    },
    {
      name: 'pool members with look-alike windows stay separate',
      a: { pooled: true },
      b: { pooled: true },
      cards: [{ devices: ['mac'], running: 0 }, { devices: ['mac'], running: 0 }],
    },
  ])('$name', ({ a, b, cards }) => {
    const merged = mergeUsageAccounts([account({ id: 'a', ...a }), account({ id: 'b', ...b })]);
    expect(merged.map((card) => ({ devices: card.devices.map((d) => d.id).sort(), running: card.running }))).toEqual(cards);
  });

  it('prefers a live reading over one retained from an offline computer', () => {
    const live = account({ id: 'live', accountKeys: ['claude:fp:1'], updatedAtMs: NOW - DAY });
    const kept = retainedUsageAccount(
      account({ id: 'kept', accountKeys: ['claude:fp:1'], updatedAtMs: NOW, running: 3, devices: [{ id: 'pc', name: 'PC' }] }),
      NOW - HOUR,
      NOW,
    );
    const [merged] = mergeUsageAccounts([kept, live]);

    expect(merged).toMatchObject({ id: 'live', running: 0 });
    expect(merged!.lastSeenAtMs ?? null).toBeNull();
  });

  it('shows a retained window as refilled once its reset has passed', () => {
    const kept = retainedUsageAccount(account({}), NOW - 2 * HOUR, NOW + 2 * HOUR);
    expect(kept.windows[0]).toMatchObject({ usedPercent: 0, resetsAtMs: null });
    expect(kept.lastSeenAtMs).toBe(NOW - 2 * HOUR);
  });
});

describe('usage ordering and pace', () => {
  it('lists the roomiest usable account first and unreadable ones last, within provider order', () => {
    const window = (usedPercent: number, resetsAtMs = NOW + HOUR) => [
      { id: 'session', kind: 'session' as const, label: null, usedPercent, resetsAtMs, windowMinutes: 300 },
    ];
    const groups = groupUsageAccounts([
      account({ id: 'codex', family: 'codex', windows: window(10) }),
      account({ id: 'signed-out', status: 'signed-out', windows: [] }),
      account({ id: 'tight', windows: window(90) }),
      account({ id: 'limited-late', status: 'limited', windows: window(100, NOW + 3 * HOUR) }),
      account({ id: 'roomy', windows: window(20) }),
      account({ id: 'limited-soon', status: 'limited', windows: window(100, NOW + HOUR) }),
    ]);

    expect(groups.map((g) => [g.family, g.accounts.map((a) => a.id)])).toEqual([
      ['claude', ['roomy', 'tight', 'limited-soon', 'limited-late', 'signed-out']],
      ['codex', ['codex']],
    ]);
  });

  it.each([
    [31, 'normal'],
    [30, 'warn'],
    [11, 'warn'],
    [10, 'error'],
    [0, 'error'],
  ] as const)('colors %i%% left as %s, the same thresholds as every other Cindy surface', (left, level) => {
    expect(usageLevel(left)).toBe(level);
  });

  it('binds on the tightest window and places the even-pace mark from the reset time', () => {
    const target = account({
      windows: [
        { id: 'session', kind: 'session', label: null, usedPercent: 30, resetsAtMs: NOW + HOUR, windowMinutes: 300 },
        { id: 'week', kind: 'week', label: null, usedPercent: 80, resetsAtMs: null, windowMinutes: 10_080 },
      ],
    });
    expect(bindingWindow(target)?.id).toBe('week');
    // One of five hours left: an even pace would leave a fifth.
    expect(evenPaceRemaining(target.windows[0]!, NOW)).toBeCloseTo(0.2);
    // No reset time means the window's start cannot be placed.
    expect(evenPaceRemaining(target.windows[1]!, NOW)).toBeNull();
  });
});

describe('parseUsageOverview', () => {
  const snapshot = {
    ok: true,
    snapshot: {
      version: 1,
      generatedAtMs: NOW,
      moneySymbol: '¥',
      sources: [
        { id: 'claude', kind: 'subscription', name: '工作号', value: '62', fill: 0.62, level: 'normal' },
        { id: 'cindy', kind: 'balance', name: '余额', value: '¥86.20', fill: 1.4, level: 'warn', when: '约 20 天', resetsAtMs: null },
      ],
      usage: {
        scope: 'all',
        days: ['2026-12-02', '2026-12-03', 'bogus'],
        daily: [
          { money: [3, 2, 0], paid: 1, tokens: [100, 50, 0, 7], models: [3, 2], modelTokens: [100, 50] },
          { money: [1, 0, 4], acpEstimate: 2.5, acpMissingPrice: true, paid: 0, tokens: [10, 0, 40], models: [1, 0], modelTokens: [10, 0] },
          { money: [9, 9, 9], paid: 9, tokens: [9] },
        ],
        models: [
          { name: 'Opus', harness: 'claude-code' },
          { name: 'GPT', harness: 'codex' },
        ],
      },
      strings: { today: '今天' },
    },
  };

  it('keeps numbers, dates and model names and none of the runner-language sentences', () => {
    const overview = parseUsageOverview(snapshot)!;

    expect(overview.moneySymbol).toBe('¥');
    expect(overview.days).toEqual([
      { day: '2026-12-02', value: { 'claude-code': 3, codex: 2, pi: 0, acp: 0 }, paid: 1, tokens: 157 },
      // Plugin-engine value arrives beside the built-in three and counts toward the day; a day
      // with unpriced plugin usage is flagged so its amount reads as a lower bound.
      { day: '2026-12-03', value: { 'claude-code': 1, codex: 0, pi: 4, acp: 2.5 }, paid: 0, tokens: 50, hasAcpQuote: true, unpriced: true },
    ]);
    expect(overview.days.map(dayValue)).toEqual([5, 7.5]);
    expect(overview.models).toEqual([
      { name: 'Opus', harness: 'claude-code', value: 4, tokens: 110 },
      { name: 'GPT', harness: 'codex', value: 2, tokens: 50 },
    ]);
    expect(overview.balance).toEqual({ amount: '¥86.20', fill: 1, level: 'warn', resetsAtMs: null });
    expect(JSON.stringify(overview)).not.toMatch(/工作号|余额|约 20 天|今天/);
  });

  it.each([
    ['a runner that has no summary yet', { ok: false, reason: 'unavailable' }],
    ['a newer summary version', { ok: true, snapshot: { ...snapshot.snapshot, version: 2 } }],
    ['a malformed answer', 'nope'],
  ])('reads %s as no overview', (_name, raw) => {
    expect(parseUsageOverview(raw)).toBeNull();
  });

  it('keeps official provider balances per currency and drops malformed rows', () => {
    const row = { providerId: 'ds', name: 'DeepSeek', currency: 'CNY', totalBalance: '8.20', fetchedAtMs: NOW };
    const withBalances = (providerBalances: unknown) =>
      parseUsageOverview({ ok: true, snapshot: { ...snapshot.snapshot, providerBalances } })!;

    expect(
      withBalances([
        row,
        { ...row, totalBalance: '99' },
        { ...row, currency: 'USD', totalBalance: '-0.35', secret: 'x' },
        { ...row, currency: 'EUR', totalBalance: 5 },
        { ...row, currency: 'EUR', totalBalance: '1e5' },
        { ...row, currency: 'EUR', totalBalance: '1'.repeat(13) },
        { ...row, currency: 'EUR', totalBalance: 'NaN' },
        { ...row, currency: 'credits' },
        { ...row, currency: '¥' },
        { ...row, currency: 'EUR', fetchedAtMs: 0 },
        { ...row, currency: 'EUR', fetchedAtMs: 1e300 },
        { ...row, currency: 'EUR', name: ' ' },
        { ...row, currency: 'EUR', providerId: 'x'.repeat(201) },
        null,
      ]).providerBalances,
    ).toEqual([row, { ...row, currency: 'USD', totalBalance: '-0.35' }]);
    expect(
      withBalances(Array.from({ length: 40 }, (_, i) => ({ ...row, providerId: `p${i}` }))).providerBalances,
    ).toHaveLength(16);
    for (const value of [undefined, null, {}, [], 'x']) {
      expect(withBalances(value)).not.toHaveProperty('providerBalances');
    }
  });

  it('distinguishes genuine zero ACP quotes from missing prices and legacy snapshots without acpMissingPrice', () => {
    const overview = parseUsageOverview({
      ok: true,
      snapshot: {
        ...snapshot.snapshot,
        usage: {
          scope: 'local',
          days: [
            '2026-12-01',
            '2026-12-02',
            '2026-12-03',
            '2026-12-04',
            '2026-12-05',
            '2026-12-06',
          ],
          daily: [
            { money: [0, 0, 0], paid: 0, tokens: [0, 0, 0, 0, 1200], acpEstimate: 0, acpMissingPrice: false },
            { money: [0, 0, 0], paid: 0, tokens: [0, 0, 0, 0, 1200], acpEstimate: 0, acpMissingPrice: true },
            { money: [0, 0, 0], paid: 0, tokens: [0, 0, 0, 0, 1200] },
            { money: [0, 0, 0], paid: 0, tokens: [0, 0, 0], acpMissingPrice: true },
            { money: [0, 0, 0], paid: 0, tokens: [0, 0, 0, 0, 500], acpEstimate: -1 },
            { money: [0, 0, 0], paid: 0, tokens: [0, 0, 0, 0, 500], acpMissingPrice: false },
          ],
        },
      },
    })!;

    expect(overview.days).toEqual([
      { day: '2026-12-01', value: { 'claude-code': 0, codex: 0, pi: 0, acp: 0 }, paid: 0, tokens: 1200, hasAcpQuote: true, hasAcpTokens: true },
      { day: '2026-12-02', value: { 'claude-code': 0, codex: 0, pi: 0, acp: 0 }, paid: 0, tokens: 1200, hasAcpQuote: true, hasAcpTokens: true, unpriced: true },
      { day: '2026-12-03', value: { 'claude-code': 0, codex: 0, pi: 0, acp: 0 }, paid: 0, tokens: 1200, hasAcpTokens: true, unpriced: true },
      { day: '2026-12-04', value: { 'claude-code': 0, codex: 0, pi: 0, acp: 0 }, paid: 0, tokens: 0, unpriced: true },
      { day: '2026-12-05', value: { 'claude-code': 0, codex: 0, pi: 0, acp: 0 }, paid: 0, tokens: 500, hasAcpTokens: true, unpriced: true },
      { day: '2026-12-06', value: { 'claude-code': 0, codex: 0, pi: 0, acp: 0 }, paid: 0, tokens: 500, hasAcpTokens: true },
    ]);
    expect(Object.is(overview.days[0]!.value.acp, 0)).toBe(true);
  });
});

describe('plugin engine accounts (Antigravity and the like)', () => {
  const AGY = { key: '_root__cindy-antigravity-acp:agy', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy' };
  const engine = (extra: Record<string, unknown> = {}) => ({
    ...AGY,
    name: 'Google Gemini',
    reportsUsage: true,
    availability: { state: 'available' },
    accounts: { methods: [{ id: 'google' }] },
    ...extra,
  });
  const windows = (geminiWeekLeft: number) => [
    { label: 'Gemini Models · weekly', remainingPercent: geminiWeekLeft, resetsAt: NOW + 5 * DAY, windowMinutes: 10_080 },
    { label: 'Gemini Models · 5h', remainingPercent: 96, resetsAt: NOW + 3 * HOUR, windowMinutes: 300 },
    { label: 'Claude and GPT models · weekly', remainingPercent: 100, windowMinutes: 10_080 },
    { label: 'Claude and GPT models · 5h', remainingPercent: 100, windowMinutes: 300 },
    { label: 'Old · 5h', remainingPercent: 0, resetsAt: NOW - HOUR, windowMinutes: 300 },
  ];
  const member = (id: string, identity: string, extra: Record<string, unknown> = {}) => ({
    id,
    identity,
    paused: false,
    running: 0,
    status: 'ready',
    plan: 'Google AI Ultra',
    usage: { plugin: { updatedAt: NOW - 60_000, windows: windows(90) } },
    ...extra,
  });
  const agyPool = (accounts: Record<string, unknown>[]) => ({ providerId: AGY.providerId, configured: true, accounts });

  it('lists every signed-in account of the engine pool, grouped by the models each limit covers', async () => {
    const { invoke, calls } = recorder((channel) => {
      if (channel === 'maker:list-plugin-engines') return [engine()];
      if (channel === 'maker:subscription-accounts') {
        return agyPool([
          member('default', 'alex@example.com', { running: 2 }),
          member('cindy-2', 'Sam@example.org'),
          member('cindy-3', 'paused@example.org', { paused: true }),
        ]);
      }
      throw notAllowed(channel);
    }, { plugins: true });

    const result = await read(invoke, []);

    expect(calls).toEqual([
      ['maker:list-plugin-engines', [{ includeIcons: false }]],
      ['maker:subscription-accounts', [{ action: 'read', providerId: AGY.providerId }]],
    ]);
    expect(result.failedProviderIds).toEqual([]);
    expect(result.accounts.map((a) => [a.id, a.identity, a.plan, a.running, a.brand, a.family])).toEqual([
      [`mac:${AGY.providerId}`, 'alex@example.com', 'AI Ultra', 2, 'Google Gemini', 'plugin'],
      [`mac:${AGY.providerId}:account:cindy-2`, 'Sam@example.org', 'AI Ultra', 0, 'Google Gemini', 'plugin'],
    ]);
    // Each group runs shortest window first; an expired window is dropped.
    expect(result.accounts[0]!.windows.map((w) => [w.group, w.kind, w.usedPercent])).toEqual([
      ['Gemini Models', 'session', 4],
      ['Gemini Models', 'week', 10],
      ['Claude and GPT models', 'session', 0],
      ['Claude and GPT models', 'week', 0],
    ]);
    expect(result.accounts[0]!.updatedAtMs).toBe(NOW - 60_000);
  });

  it('reads an engine without accounts of its own once, and skips engines that cannot report', async () => {
    const plain = { key: 'other:eng', providerId: 'acp-plugin:other:eng', name: 'Other' };
    const { invoke, calls } = recorder((channel, args) => {
      if (channel === 'maker:list-plugin-engines') {
        return [
          engine({ accounts: undefined, ...plain, reportsUsage: true }),
          engine({ key: 'off:a', providerId: 'acp-plugin:off:a', suspended: true }),
          engine({ key: 'mute:a', providerId: 'acp-plugin:mute:a', reportsUsage: false }),
          engine({ key: 'gone:a', providerId: 'acp-plugin:gone:a', availability: { state: 'unavailable' } }),
          engine({ key: 'agy~x', providerId: 'acp-plugin:agy~x', accountProviderOf: AGY.key, accounts: undefined }),
        ];
      }
      if (channel === 'maker:get-plugin-engine-usage' && args[0] === plain.key) {
        return { updatedAt: NOW, windows: [{ label: 'monthly', remainingPercent: 40, windowMinutes: 43_200 }] };
      }
      throw notAllowed(channel);
    }, { plugins: true });

    const result = await read(invoke, []);

    expect(calls.map(([channel]) => channel)).toEqual(['maker:list-plugin-engines', 'maker:get-plugin-engine-usage']);
    expect(result.accounts.map((a) => [a.brand, a.pooled, a.windows.map((w) => [w.kind, w.usedPercent])])).toEqual([
      ['Other', false, [['month', 60]]],
    ]);
  });

  it('marks the engines as failed when their list cannot be read, but not on a runner without the channel', async () => {
    const failing = await read(
      recorder((channel) => {
        if (channel === 'maker:list-plugin-engines') throw new Error('[TIMEOUT] slow');
        throw notAllowed(channel);
      }, { plugins: true }).invoke,
      [],
    );
    expect(failing.failedProviderIds).toEqual([PLUGIN_ENGINE_LIST_FAILED]);

    const old = await read(recorder((channel) => Promise.reject(notAllowed(channel)), { plugins: true }).invoke, []);
    expect(old.failedProviderIds).toEqual([]);
  });

  it('merges one login signed in on two computers, never two logins or two plugins', async () => {
    const answer = (accounts: Record<string, unknown>[], key = AGY.key, providerId = AGY.providerId) =>
      recorder((channel) => {
        if (channel === 'maker:list-plugin-engines') return [engine({ key, providerId })];
        if (channel === 'maker:subscription-accounts') return { providerId, configured: true, accounts };
        throw notAllowed(channel);
      }, { plugins: true }).invoke;
    const mac = await read(answer([member('default', 'alex@example.com')]), [], 'mac');
    const mini = await read(answer([member('default', 'ALEX@example.com'), member('cindy-2', 'sam@example.org')]), [], 'mini');
    const other = await read(
      answer([member('default', 'alex@example.com')], 'other:agy', 'acp-plugin:other:agy'),
      [],
      'mini',
    );

    const merged = mergeUsageAccounts([...mac.accounts, ...mini.accounts, ...other.accounts]);

    expect(merged.map((a) => [a.providerId, a.identity, a.devices.map((d) => d.id)])).toEqual([
      [AGY.providerId, 'alex@example.com', ['mac', 'mini']],
      [AGY.providerId, 'sam@example.org', ['mini']],
      ['acp-plugin:other:agy', 'alex@example.com', ['mini']],
    ]);
    expect(groupUsageAccounts(merged).map((group) => group.family)).toEqual(['plugin']);
  });

  it('reads an account taken out into its own provider, and knows it is the same login elsewhere', async () => {
    const detached = { key: `${AGY.key}~s1`, providerId: `${AGY.providerId}~s1` };
    const mac = await read(
      recorder((channel, args) => {
        if (channel === 'maker:list-plugin-engines') return [engine(), engine({ ...detached, accountProviderOf: AGY.key })];
        if (channel === 'maker:subscription-accounts') {
          const { providerId } = args[0] as { providerId: string };
          return providerId === AGY.providerId
            ? agyPool([member('default', 'a@x.io')])
            : { providerId, configured: true, accounts: [member('cindy-2', 'sam@example.org')] };
        }
        throw notAllowed(channel);
      }, { plugins: true }).invoke,
      [],
      'mac',
    );
    expect(mac.accounts.map((a) => [a.providerId, a.identity])).toEqual([
      [AGY.providerId, 'a@x.io'],
      [detached.providerId, 'sam@example.org'],
    ]);

    const mini = await read(
      recorder((channel) => {
        if (channel === 'maker:list-plugin-engines') return [engine()];
        if (channel === 'maker:subscription-accounts') return agyPool([member('default', 'sam@example.org')]);
        throw notAllowed(channel);
      }, { plugins: true }).invoke,
      [],
      'mini',
    );
    const merged = mergeUsageAccounts([...mac.accounts, ...mini.accounts]);
    expect(merged.map((a) => [a.identity, a.devices.map((d) => d.id)])).toEqual([
      ['a@x.io', ['mac']],
      ['sam@example.org', ['mac', 'mini']],
    ]);
  });

  it('matches plugin logins by the runner fingerprint before the shown name', async () => {
    const pool = (accounts: Record<string, unknown>[]) =>
      recorder((channel) => {
        if (channel === 'maker:list-plugin-engines') return [engine()];
        if (channel === 'maker:subscription-accounts') return agyPool(accounts);
        throw notAllowed(channel);
      }, { plugins: true }).invoke;
    const mac = await read(pool([member('default', 'Work', { accountKey: 'fp-a' })]), [], 'mac');
    const mini = await read(
      pool([member('default', 'Work', { accountKey: 'fp-b' }), member('cindy-2', '', { accountKey: 'fp-a' })]),
      [],
      'mini',
    );

    const merged = mergeUsageAccounts([...mac.accounts, ...mini.accounts]);

    expect(merged.map((a) => a.devices.map((d) => d.id))).toEqual([['mac', 'mini'], ['mini']]);
  });

  it('falls back to the engine reading on a runner that cannot read plugin account pools', async () => {
    const { invoke, calls } = recorder((channel) => {
      if (channel === 'maker:list-plugin-engines') return [engine()];
      if (channel === 'maker:subscription-accounts') {
        throw Object.assign(new Error('[INVALID_PARAMS] provider'), { code: 'INVALID_PARAMS' });
      }
      if (channel === 'maker:get-plugin-engine-usage') return { updatedAt: NOW, windows: windows(70) };
      throw notAllowed(channel);
    }, { plugins: true });

    const result = await read(invoke, []);

    expect(calls.map(([channel]) => channel)).toEqual([
      'maker:list-plugin-engines',
      'maker:subscription-accounts',
      'maker:get-plugin-engine-usage',
    ]);
    expect(result.failedProviderIds).toEqual([]);
    expect(result.accounts.map((a) => [a.brand, a.pooled, a.windows.length])).toEqual([['Google Gemini', false, 4]]);
  });

  it('marks the Antigravity provider Google Gemini by legacy id, legacy name or brand, keeping a custom name', async () => {
    const LEGACY_ID = { key: 'legacy-agy:cli', providerId: 'acp-plugin:legacy-agy:cli', name: 'Antigravity' };
    const brandOf = async (extra: Record<string, unknown>) => {
      const { invoke } = recorder((channel) => {
        if (channel === 'maker:list-plugin-engines') return [engine({ accounts: undefined, ...extra })];
        if (channel === 'maker:get-plugin-engine-usage') return { updatedAt: NOW, windows: windows(70) };
        throw notAllowed(channel);
      }, { plugins: true });
      return (await read(invoke, [])).accounts.map((a) => [a.brand, a.harnessBrand]);
    };

    expect(await brandOf({ name: 'Antigravity' })).toEqual([['Google Gemini', 'antigravity']]);
    expect(await brandOf({ name: 'Antigravity 2' })).toEqual([['Google Gemini 2', 'antigravity']]);
    expect(await brandOf({ name: 'Work Gemini' })).toEqual([['Work Gemini', 'antigravity']]);
    expect(await brandOf(LEGACY_ID)).toEqual([['Google Gemini', 'antigravity']]);
    expect(await brandOf({ ...LEGACY_ID, name: 'Google Gemini', harnessBrand: 'antigravity' })).toEqual([
      ['Google Gemini', 'antigravity'],
    ]);
    expect(await brandOf({ ...LEGACY_ID, name: 'Work Gemini', harnessBrand: 'antigravity' })).toEqual([
      ['Work Gemini', 'antigravity'],
    ]);
    expect(await brandOf({ ...LEGACY_ID, name: 'Other Engine' })).toEqual([['Other Engine', undefined]]);
  });

  it('never merges plugin readings on matching windows alone, even of one engine', async () => {
    const single = (key: string) =>
      recorder((channel) => {
        if (channel === 'maker:list-plugin-engines') {
          return [engine({ key, providerId: `acp-plugin:${key}`, accounts: undefined })];
        }
        if (channel === 'maker:get-plugin-engine-usage') return { updatedAt: NOW, windows: windows(70) };
        throw notAllowed(channel);
      }, { plugins: true }).invoke;
    const mac = await read(single('one:a'), [], 'mac');
    const mini = await read(single('two:b'), [], 'mini');
    const pc = await read(single('one:a'), [], 'pc');

    expect(mergeUsageAccounts([...mac.accounts, ...mini.accounts, ...pc.accounts])).toHaveLength(3);
  });

  it('lets the runner fingerprint match one login across plugin installs, and keeps one pool\'s logins apart', async () => {
    const pool = (key: string, accounts: Record<string, unknown>[]) =>
      recorder((channel) => {
        // No sign-in methods: the pool still describes the original login.
        if (channel === 'maker:list-plugin-engines') {
          return [engine({ key, providerId: `acp-plugin:${key}`, accounts: { methods: [] } })];
        }
        if (channel === 'maker:subscription-accounts') return { providerId: `acp-plugin:${key}`, configured: true, accounts };
        throw notAllowed(channel);
      }, { plugins: true }).invoke;
    const mac = await read(pool('_root__agy:agy', [member('default', 'Alex', { accountKey: 'fp-a' })]), [], 'mac');
    const mini = await read(
      pool('_local__agy:agy', [member('default', 'alex@example.com', { accountKey: 'fp-a' }), member('cindy-2', 'Alex')]),
      [],
      'mini',
    );
    const twins = await read(pool('_root__agy:agy', [member('default', 'Work'), member('cindy-2', 'Work')]), [], 'pc');
    const otherWork = await read(pool('_root__agy:agy', [member('default', 'Work @ Home')]), [], 'laptop');
    const otherWork2 = await read(pool('_root__agy:agy', [member('default', 'Work @ Home')]), [], 'studio');

    const merged = mergeUsageAccounts([...mac.accounts, ...mini.accounts, ...twins.accounts, ...otherWork.accounts, ...otherWork2.accounts]);

    // A shown name is not a login, even one with an "@" in it.
    expect(merged.map((a) => a.devices.map((d) => d.id))).toEqual([
      ['mac', 'mini'],
      ['mini'],
      ['pc'],
      ['pc'],
      ['laptop'],
      ['studio'],
    ]);
  });

  it('falls back to the engine reading when an older runner cannot find the plugin pool', async () => {
    const result = await read(
      recorder((channel) => {
        if (channel === 'maker:list-plugin-engines') return [engine()];
        if (channel === 'maker:subscription-accounts') throw new Error('[IPC_ERROR] Account not found');
        if (channel === 'maker:get-plugin-engine-usage') {
          return { updatedAt: NOW, windows: [{ label: 'Gemini Models · daily', remainingPercent: 50, resetsAt: NOW + HOUR }] };
        }
        throw notAllowed(channel);
      }, { plugins: true }).invoke,
      [],
    );

    expect(result.failedProviderIds).toEqual([]);
    expect(result.accounts[0]!.windows).toMatchObject([{ kind: 'scoped', label: null, windowMinutes: 1440, group: 'Gemini Models' }]);
  });

  it('carries usageRefreshTimedOut with and without fallback windows and ignores blocked or signed-out accounts', async () => {
    const updatedAt = NOW - 12 * 60_000;
    const result = await read(
      recorder((channel) => {
        if (channel === 'maker:list-plugin-engines') return [engine()];
        if (channel === 'maker:subscription-accounts') {
          return agyPool([
            member('cached', 'cached@example.com', {
              usageRefreshTimedOut: true,
              usage: { plugin: { updatedAt, windows: windows(65) } },
            }),
            member('empty', 'empty@example.com', { usageRefreshTimedOut: true, usage: undefined }),
            member('signed-out', 'out@example.com', { status: 'signed-out', usageRefreshTimedOut: true, usage: undefined }),
            member('auth-issue', 'verify@example.com', { authIssue: 'verification-required', usageRefreshTimedOut: true, usage: undefined }),
            member('healthy', 'ok@example.com'),
          ]);
        }
        throw notAllowed(channel);
      }, { plugins: true }).invoke,
      [],
    );

    expect(result.accounts.map((item) => ({
      identity: item.identity,
      hasWindows: item.windows.length > 0,
      updatedAtMs: item.updatedAtMs,
      usageRefreshTimedOut: item.usageRefreshTimedOut,
    }))).toEqual([
      { identity: 'cached@example.com', hasWindows: true, updatedAtMs: updatedAt, usageRefreshTimedOut: true },
      { identity: 'empty@example.com', hasWindows: false, updatedAtMs: null, usageRefreshTimedOut: true },
      { identity: 'out@example.com', hasWindows: false, updatedAtMs: null, usageRefreshTimedOut: undefined },
      { identity: 'verify@example.com', hasWindows: false, updatedAtMs: null, usageRefreshTimedOut: undefined },
      { identity: 'ok@example.com', hasWindows: true, updatedAtMs: NOW - 60_000, usageRefreshTimedOut: undefined },
    ]);
  });

  it('breaks mergeUsageAccounts ties deterministically when runners disagree on usageRefreshTimedOut', () => {
    const base = {
      family: 'plugin' as const,
      providerId: AGY.providerId,
      brand: 'Google Gemini',
      accountKeys: ['plugin-verified:fp-1'],
    };
    const timedOutWithReading = account({ ...base, id: 'a', updatedAtMs: NOW - 60_000, usageRefreshTimedOut: true, devices: [{ id: 'a', name: 'A' }] });
    const cleanWithReading = account({ ...base, id: 'b', updatedAtMs: NOW - 60_000, devices: [{ id: 'b', name: 'B' }] });
    expect(mergeUsageAccounts([timedOutWithReading, cleanWithReading])[0]!.usageRefreshTimedOut).toBeUndefined();
    expect(mergeUsageAccounts([cleanWithReading, timedOutWithReading])[0]!.usageRefreshTimedOut).toBeUndefined();

    const timedOutEmpty = account({ ...base, id: 'c', windows: [], updatedAtMs: null, usageRefreshTimedOut: true, devices: [{ id: 'c', name: 'C' }] });
    const idleEmpty = account({ ...base, id: 'd', windows: [], updatedAtMs: null, devices: [{ id: 'd', name: 'D' }] });
    expect(mergeUsageAccounts([idleEmpty, timedOutEmpty])[0]!.usageRefreshTimedOut).toBe(true);
    expect(mergeUsageAccounts([timedOutEmpty, idleEmpty])[0]!.usageRefreshTimedOut).toBe(true);
  });
});
