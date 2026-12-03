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
import { readDeviceProviderUsage, type UsageInvoke } from './providerUsageRead';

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

function recorder(handler: (channel: string, args: unknown[]) => unknown): {
  invoke: UsageInvoke;
  calls: Array<[string, unknown[]]>;
} {
  const calls: Array<[string, unknown[]]> = [];
  return {
    calls,
    invoke: async (_deviceId, channel, args) => {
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
    expect(result.accounts.map((a) => [a.id, a.plan, a.windows.length])).toEqual([['mac:anthropic', 'Pro', 1]]);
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
      { day: '2026-12-03', value: { 'claude-code': 1, codex: 0, pi: 4, acp: 2.5 }, paid: 0, tokens: 50, unpriced: true },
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
});
