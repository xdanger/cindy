import { describe, expect, it } from 'vitest';
import type { SubscriptionCapacityEstimate } from '@cindy/maker-shared/subscription-capacity';
import {
  pluginPoolUsage,
  quotaWindowLabel,
  singleUsage,
  xaiUsage,
  type UsageAccount,
  type UsageBalance,
  type UsagePluginEngine,
  type UsageWindow,
} from './providerUsage';
import { buildUsageRows, buildUsageVerdict, usageLine } from './usageRows';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

function win(kind: UsageWindow['kind'], left: number, resetInHours: number | null = 24): UsageWindow {
  return {
    id: kind,
    kind,
    label: null,
    usedPercent: 100 - left,
    resetsAtMs: resetInHours === null ? null : NOW + resetInHours * HOUR,
    windowMinutes: kind === 'session' ? 300 : 10_080,
  };
}

let seq = 0;
function account(brand: string, windows: UsageWindow[], extra: Partial<UsageAccount> = {}): UsageAccount {
  seq += 1;
  return {
    id: `a${seq}`,
    family: brand === 'Codex' ? 'codex' : 'claude',
    providerId: brand.toLowerCase(),
    brand,
    label: `acct-${seq}`,
    identity: null,
    plan: null,
    status: windows.length > 0 ? 'ready' : 'unavailable',
    windows,
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
    updatedAtMs: NOW,
    running: 0,
    pooled: true,
    accountKeys: [],
    devices: [{ id: 'd1', name: 'studio' }],
    ...extra,
  };
}

const balance = (fill: number, level: UsageBalance['level'] = 'normal'): UsageBalance => ({
  amount: '$10.00',
  fill,
  level,
  resetsAtMs: null,
});

const verdict = (accounts: UsageAccount[], bal: UsageBalance | null = null) =>
  buildUsageVerdict(accounts, bal, 'Balance', NOW);

// Test value:
// - Entry: `usageLine`, `buildUsageVerdict`, `buildUsageRows` — everything the Usage page decides before drawing.
// - Rule basis: docs/design-rules/macos-menu-bar-quota.md "所有模型页" (verdict first; pool a provider's accounts
//   past 6 readings; low accounts stay listed, more than two become one line; offline readings never pool).
// - Coverage gap: the page previously drew one card per account with no conclusion and no folding.
describe('usageLine', () => {
  it('calls an account low only when nothing keeps it working', () => {
    expect(usageLine(account('Claude', [win('week', 12)]))).toMatchObject({ low: true, level: 'warn' });
    expect(usageLine(account('Claude', [win('week', 80)]))).toMatchObject({ low: false, level: 'normal' });
    // Credits pay past the window.
    expect(usageLine(account('Codex', [win('week', 3)], { credits: 500 }))).toMatchObject({ low: false, level: 'normal' });
    // An unreachable computer's reading says nothing about now.
    expect(usageLine(account('Claude', [win('week', 3)], { lastSeenAtMs: NOW - HOUR }))).toMatchObject({
      low: false,
      stale: true,
    });
  });

  it('lets the cycle speak for the account until a short window is spent', () => {
    expect(usageLine(account('Claude', [win('session', 5, 1), win('week', 80)]))).toMatchObject({
      remaining: 80,
      low: false,
      recoversTo: null,
    });
    // Both gone: the week is what blocks work, so its reset is the one shown.
    const both = usageLine(account('Claude', [win('session', 0, 1), win('week', 0, 50)]));
    expect(both).toMatchObject({ remaining: 0, low: true, recoversTo: null });
    expect(both.window?.resetsAtMs).toBe(NOW + 50 * HOUR);
    // A spent week is not a brief throttle just because the month has room.
    const month: UsageWindow = { ...win('month', 50), windowMinutes: 43_200 };
    expect(usageLine(account('Claude', [win('week', 0), month]))).toMatchObject({ low: true, recoversTo: null });
  });

  it('reads a plugin account by a model group that still works', () => {
    const grouped = (group: string, left: number): UsageWindow => ({ ...win('week', left), id: group, group });
    const plugin = account('Other', [grouped('A models', 0), grouped('B models', 80)], { family: 'plugin' });
    expect(usageLine(plugin)).toMatchObject({ remaining: 80, low: false });
    const antigravity = account('Antigravity', [grouped('Claude and GPT models', 90), grouped('Gemini Models', 8)], {
      family: 'plugin',
      providerId: 'acp-plugin:vendor:cli',
      harnessBrand: 'antigravity',
    });
    expect(usageLine(antigravity)).toMatchObject({ remaining: 8, low: true });
    const multiGemini = account(
      'Google Gemini',
      [
        grouped('Claude and GPT models', 95),
        grouped('Gemini Pro', 20),
        grouped('Gemini Flash', 80),
      ],
      {
        family: 'plugin',
        providerId: 'acp-plugin:vendor:cli',
        harnessBrand: 'antigravity',
      },
    );
    expect(usageLine(multiGemini)).toMatchObject({ remaining: 80, low: false });
  });

  it('leaves an Antigravity account unmeasured when only Claude and GPT windows are present', () => {
    const claudeOnly: UsageWindow = {
      ...win('week', 5),
      id: 'Claude and GPT models · weekly',
      group: 'Claude and GPT models',
      rawLabel: 'Claude and GPT models · weekly',
    };
    const byHarness = account('Google Gemini', [claudeOnly], {
      family: 'plugin',
      providerId: 'acp-plugin:vendor:cli',
      harnessBrand: 'antigravity',
    });
    const byProviderId = account('Google Gemini', [claudeOnly], {
      family: 'plugin',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
    });
    for (const entry of [byHarness, byProviderId]) {
      expect(usageLine(entry)).toMatchObject({
        window: null,
        remaining: null,
        low: false,
        blocked: false,
        level: 'normal',
      });
      expect(verdict([entry])).toBeNull();
    }
    const legacyUnnamed = account('Google Gemini', [win('week', 65)], {
      family: 'plugin',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      harnessBrand: 'antigravity',
    });
    expect(usageLine(legacyUnnamed)).toMatchObject({ remaining: 65, low: false });

    const sharedWithClaudeOnly = account('Google Gemini', [{ ...win('week', 0, 12), id: 'weekly' }, { ...claudeOnly, usedPercent: 10 }], {
      family: 'plugin',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      harnessBrand: 'antigravity',
    });
    expect(usageLine(sharedWithClaudeOnly)).toMatchObject({ remaining: 0, low: true });
    expect(verdict([sharedWithClaudeOnly])).toMatchObject({
      kind: 'none',
      level: 'error',
      detail: { kind: 'restore', resetsAtMs: NOW + 12 * HOUR },
    });

    const scopedEngine: UsagePluginEngine = {
      key: '_root__cindy-antigravity-acp:agy',
      baseKey: '_root__cindy-antigravity-acp:agy',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      name: 'Google Gemini',
      pooled: true,
      harnessBrand: 'antigravity',
    };
    const [scopedGemini, placeholderGemini, ungroupedClaude, overlappingGemini, mixedLabelClaude, multiPlaceholder] = (
      pluginPoolUsage(
        scopedEngine,
        {
          providerId: scopedEngine.providerId,
          configured: true,
          accounts: [
            {
              id: 'scoped-gemini',
              paused: false,
              running: 0,
              status: 'ready',
              usage: {
                plugin: {
                  windows: [
                    { label: 'Pro · weekly', models: ['gemini-4-neon'], remainingPercent: 72, windowMinutes: 10_080, resetsAt: NOW + 24 * HOUR },
                    { label: 'Claude and GPT models · weekly', models: ['claude-opus-4-6'], remainingPercent: 5, windowMinutes: 10_080, resetsAt: NOW + 24 * HOUR },
                  ],
                },
              },
            },
            {
              id: 'placeholder-gemini',
              paused: false,
              running: 0,
              status: 'ready',
              usage: {
                plugin: {
                  windows: [
                    { label: 'Gemini Models · weekly', models: ['MODEL_PLACEHOLDER_M37'], remainingPercent: 58, windowMinutes: 10_080, resetsAt: NOW + 24 * HOUR },
                    { label: 'Claude and GPT models · weekly', models: ['claude-opus-4-6'], remainingPercent: 5, windowMinutes: 10_080, resetsAt: NOW + 24 * HOUR },
                  ],
                },
              },
            },
            {
              id: 'ungrouped-claude',
              paused: false,
              running: 0,
              status: 'ready',
              usage: {
                plugin: {
                  windows: [
                    { label: 'weekly', models: ['claude-opus-4-6'], remainingPercent: 90, windowMinutes: 10_080, resetsAt: NOW + 24 * HOUR },
                  ],
                },
              },
            },
            {
              id: 'overlapping-gemini',
              paused: false,
              running: 0,
              status: 'ready',
              usage: {
                plugin: {
                  windows: [
                    { label: 'Pro · 5h', models: ['gemini-pro'], remainingPercent: 90, windowMinutes: 300, resetsAt: NOW + 2 * HOUR },
                    { label: 'Gemini Models · weekly', models: ['gemini-pro', 'gemini-flash'], remainingPercent: 0, windowMinutes: 10_080, resetsAt: NOW + 24 * HOUR },
                  ],
                },
              },
            },
            {
              id: 'mixed-label-claude',
              paused: false,
              running: 0,
              status: 'ready',
              usage: {
                plugin: {
                  windows: [
                    { label: 'Gemini Models · 5h', models: ['gemini-pro'], remainingPercent: 80, windowMinutes: 300, resetsAt: NOW + 2 * HOUR },
                    { label: 'Claude and GPT models · weekly', remainingPercent: 0, windowMinutes: 10_080, resetsAt: NOW + 24 * HOUR },
                  ],
                },
              },
            },
            {
              id: 'multi-placeholder',
              paused: false,
              running: 0,
              status: 'ready',
              usage: {
                plugin: {
                  windows: [
                    { label: 'Gemini Models · weekly', models: ['MODEL_PLACEHOLDER_M37', 'MODEL_PLACEHOLDER_M38'], remainingPercent: 80, windowMinutes: 10_080, resetsAt: NOW + 24 * HOUR },
                    { label: 'Pro · 5h', models: ['MODEL_PLACEHOLDER_M37'], remainingPercent: 0, windowMinutes: 300, resetsAt: NOW + 2 * HOUR },
                  ],
                },
              },
            },
          ],
        },
        NOW,
      ) ?? []
    ).map(({ accountId, ...entry }) => ({ ...entry, id: `mac:${accountId}`, devices: [{ id: 'd1', name: 'studio' }] }));
    expect(usageLine(scopedGemini!)).toMatchObject({ remaining: 72, low: false });
    expect(usageLine(placeholderGemini!)).toMatchObject({ remaining: 58, low: false });
    expect(usageLine(ungroupedClaude!)).toMatchObject({ window: null, remaining: null });
    expect(usageLine(overlappingGemini!)).toMatchObject({ remaining: 0, low: true });
    expect(usageLine(mixedLabelClaude!)).toMatchObject({ remaining: 80, low: false });
    expect(usageLine(multiPlaceholder!)).toMatchObject({ remaining: 80, low: false });

    const gemini = (left: number) =>
      account(
        'Google Gemini',
        [{ ...win('week', left), id: 'Gemini Models · weekly', group: 'Gemini Models' }],
        {
          family: 'plugin',
          providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
          harnessBrand: 'antigravity',
        },
      );
    const rows = buildUsageRows([gemini(90), gemini(80), gemini(70), gemini(60), gemini(50), gemini(40), gemini(30), byHarness], null, NOW);
    expect(rows.map((row) => row.kind)).toEqual(['pool', 'account']);
    expect(rows[0]!.kind === 'pool' && rows[0]!.pool).toMatchObject({ average: 60 });
    expect(rows[0]!.kind === 'pool' && rows[0]!.pool.members).toHaveLength(7);
    expect(rows[1]!.kind === 'account' && rows[1]!.line).toMatchObject({
      account: byHarness,
      window: null,
      remaining: null,
    });
  });

  it('keeps non-plugin synthetic window ids out of quota window label parsing', () => {
    const scoped: UsageWindow = { ...win('scoped', 50), id: 'scoped:Foo · weekly', label: 'Foo · weekly' };
    expect(quotaWindowLabel(scoped, false)).toBeNull();
    const duplicated: UsageWindow = {
      ...win('week', 50),
      id: 'Claude and GPT models · weekly#2',
      group: 'Claude and GPT models',
      rawLabel: 'Claude and GPT models · weekly',
    };
    expect(quotaWindowLabel(duplicated, true)).toBe('Claude and GPT models · weekly');
    const duplicatedWithoutRaw: UsageWindow = {
      ...win('week', 50),
      id: 'Claude and GPT models · weekly#2',
      group: 'Claude and GPT models',
    };
    expect(quotaWindowLabel(duplicatedWithoutRaw, true)).toBe('Claude and GPT models · weekly');
    const tenthDuplicateWithoutRaw: UsageWindow = {
      ...win('week', 50),
      id: 'Claude and GPT models · weekly#10',
      group: 'Claude and GPT models',
    };
    expect(quotaWindowLabel(tenthDuplicateWithoutRaw, true)).toBe('Claude and GPT models · weekly');
  });

  it('prefers a model group that works now over one waiting on a reset', () => {
    const grouped = (group: string, kind: UsageWindow['kind'], left: number): UsageWindow => ({
      ...win(kind, left),
      id: `${group}:${kind}`,
      group,
    });
    const plugin = account(
      'Other',
      [grouped('A', 'session', 0), grouped('A', 'week', 90), grouped('B', 'session', 50), grouped('B', 'week', 60)],
      { family: 'plugin' },
    );
    expect(usageLine(plugin)).toMatchObject({ remaining: 60, blocked: false, recoversTo: null });
  });

  it('reads spent model groups by the one that is back first', () => {
    const grouped = (group: string, hours: number | null): UsageWindow => ({ ...win('week', 0, hours), id: group, group });
    const read = (windows: UsageWindow[]) => usageLine(account('Other', windows, { family: 'plugin' })).window?.resetsAtMs;
    expect(read([grouped('A', 100), grouped('B', 1)])).toBe(NOW + HOUR);
    expect(read([grouped('B', 1), grouped('A', 100)])).toBe(NOW + HOUR);
    expect(read([grouped('A', null), grouped('B', 1)])).toBe(NOW + HOUR);
    // A short wait in one group beats a long cycle wait in another.
    const throttled: UsageWindow[] = [
      { ...win('session', 0, 2), id: 'C:5h', group: 'C' },
      { ...win('week', 40), id: 'C:week', group: 'C' },
    ];
    expect(usageLine(account('Other', [grouped('A', 100), ...throttled], { family: 'plugin' }))).toMatchObject({
      remaining: 0,
      recoversTo: 40,
    });
  });

  it('binds every model group by the limits that carry no group', () => {
    const grouped = (group: string, left: number): UsageWindow => ({ ...win('week', left), id: group, group });
    const read = (shared: UsageWindow, extra: Partial<UsageAccount> = {}) =>
      usageLine(account('Other', [{ ...shared, id: 'shared' }, grouped('A', 80), grouped('B', 60)], { family: 'plugin', ...extra }));
    // A spent shared allowance blocks both groups.
    expect(read(win('week', 0, 30))).toMatchObject({ remaining: 0, low: true, recoversTo: null });
    // A shared short window that ran dry pauses the roomiest group.
    expect(read(win('session', 0, 2))).toMatchObject({ remaining: 0, recoversTo: 80, blocked: true });
    // A tighter shared allowance caps what any group has left.
    expect(read(win('week', 20))).toMatchObject({ remaining: 20, low: true });
    expect(read(win('week', 90))).toMatchObject({ remaining: 80, low: false });
    const gemini = usageLine(
      account('Antigravity', [{ ...win('week', 0, 30), id: 'shared' }, grouped('Gemini Models', 80)], {
        family: 'plugin',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      }),
    );
    expect(gemini).toMatchObject({ remaining: 0, low: true });
  });

  it('counts a plugin daily limit as a short window of its group', () => {
    const daily: UsageWindow = { ...win('scoped', 0, 6), id: 'daily', windowMinutes: 1440 };
    const line = usageLine(account('Other', [daily, win('week', 80)], { family: 'plugin' }));
    expect(line).toMatchObject({ remaining: 0, recoversTo: 80, blocked: true, low: false });
    expect(line.window?.resetsAtMs).toBe(NOW + 6 * HOUR);
  });

  it('shows the last reset when several cycles are spent', () => {
    const month: UsageWindow = { ...win('month', 0, 100), windowMinutes: 43_200 };
    expect(usageLine(account('Claude', [win('week', 0, 1), month])).window?.resetsAtMs).toBe(NOW + 100 * HOUR);
    expect(usageLine(account('Claude', [month, win('week', 0, 1)])).window?.resetsAtMs).toBe(NOW + 100 * HOUR);
    // A spent session that outlasts the week's reset is what still blocks work.
    expect(usageLine(account('Claude', [win('session', 0, 4), win('week', 0, 1)])).window?.resetsAtMs).toBe(NOW + 4 * HOUR);
  });

  it('reads the account-wide windows before a per-model one', () => {
    const opus: UsageWindow = { ...win('scoped', 5), id: 'scoped:opus', label: 'Opus' };
    expect(usageLine(account('Claude', [win('week', 70), opus]))).toMatchObject({ remaining: 70, low: false });
    expect(usageLine(account('Claude', [opus]))).toMatchObject({ remaining: 5, low: true });
  });

  it('treats a spent short window with weekly room as a wait, not as running low', () => {
    const line = usageLine(account('Claude', [win('session', 0, 1), win('week', 60)]));
    expect(line).toMatchObject({ low: false, level: 'normal', recoversTo: 60 });
    // The week itself is gone: that is used up.
    expect(usageLine(account('Claude', [win('session', 40), win('week', 0)]))).toMatchObject({
      low: true,
      level: 'error',
      recoversTo: null,
    });
  });
});

describe('buildUsageVerdict', () => {
  it('stays quiet when everything has room', () => {
    expect(verdict([account('Claude', [win('week', 80)])])).toMatchObject({ kind: 'fineOne', name: 'Claude', count: null });
    expect(verdict([account('Claude', [win('week', 80)]), account('Codex', [win('week', 70)])])).toMatchObject({
      kind: 'fineBoth',
      level: 'normal',
    });
    expect(verdict([account('Claude', [win('week', 80)]), account('Codex', [win('week', 70)])], balance(0.5))).toMatchObject({
      kind: 'fineAll',
      n: 3,
    });
  });

  it('names a single low account and counts several', () => {
    const fine = account('Codex', [win('week', 70)]);
    expect(verdict([account('Claude', [win('week', 12)]), fine])).toMatchObject({
      kind: 'lowOne',
      level: 'warn',
      name: 'Claude',
      count: 2,
    });
    // Two accounts of one product are told apart by their own names.
    const a = account('Claude', [win('week', 5)], { label: 'alex' });
    const b = account('Claude', [win('week', 20)], { label: 'siena' });
    expect(verdict([a, b, fine])).toMatchObject({ kind: 'low', level: 'error', n: 2, count: 3 });
    expect(verdict([a, account('Claude', [win('week', 90)]), fine])).toMatchObject({ kind: 'lowOne', name: 'alex' });
  });

  it('says when a used-up account is back, and that everything is used up', () => {
    const used = account('Claude', [win('week', 0, 5)]);
    const fine = account('Codex', [win('week', 70)]);
    expect(verdict([used, fine])).toMatchObject({ kind: 'restore', level: 'error', resetsAtMs: NOW + 5 * HOUR });
    expect(verdict([account('Claude', [win('week', 0, null)]), fine])).toMatchObject({ kind: 'usedOne' });
    expect(verdict([used, account('Codex', [win('week', 0, 2)])])).toMatchObject({
      kind: 'none',
      level: 'error',
      detail: { kind: 'restore', name: 'Codex', resetsAtMs: NOW + 2 * HOUR },
    });
    expect(verdict([used], balance(0.4))).toMatchObject({ kind: 'subscriptionsUsed', detail: { kind: 'balance' } });
    // A spent Cindy quota that refills first is the recovery to name.
    const quota: UsageBalance = { ...balance(0, 'error'), resetsAtMs: NOW + HOUR };
    expect(verdict([used], quota)).toMatchObject({
      kind: 'none',
      detail: { kind: 'restore', name: 'Balance', resetsAtMs: NOW + HOUR },
    });
    expect(verdict([used], { ...quota, resetsAtMs: NOW + 9 * HOUR })).toMatchObject({
      detail: { kind: 'restore', name: 'Claude', resetsAtMs: NOW + 5 * HOUR },
    });
  });

  it('does not call a credit-backed or briefly throttled account used up', () => {
    const onCredits = account('Codex', [win('week', 0)], { credits: 100 });
    expect(verdict([onCredits])).toMatchObject({ kind: 'fineOne', level: 'normal' });
    const throttled = account('Claude', [win('session', 0, 1), win('week', 60)]);
    expect(verdict([throttled])).toMatchObject({ kind: 'restore', level: 'normal', resetsAtMs: NOW + HOUR });
  });

  it('waits rather than giving the all-clear when a limit holds an account back', () => {
    expect(verdict([account('Claude', [win('session', 0, null), win('week', 60)])])).toMatchObject({ kind: 'waitReset' });
    expect(verdict([account('Claude', [win('week', 70)], { status: 'limited' })])).toMatchObject({ kind: 'waitReset' });
  });

  it('counts a prepaid balance that has no window as something that still works', () => {
    const used = account('Claude', [win('week', 0, 5)]);
    // As the production reader projects it: no window means `unavailable`, whatever the balance.
    const provider = { id: 'xai', name: 'xAI', source: 'builtin', connected: true, models: {}, auth: { method: 'oauth' } };
    const prepaid = singleUsage(xaiUsage(provider as never, { prepaidBalance: 18, updatedAt: NOW }, NOW), {
      id: 'd1',
      name: 'studio',
    });
    expect(prepaid).toMatchObject({ status: 'unavailable', prepaidUsd: 18, windows: [] });
    expect(verdict([used, prepaid])).toMatchObject({ kind: 'restore', level: 'error' });
    expect(verdict([used, account('Grok', [], { prepaidUsd: 18, status: 'signed-out' })])).toMatchObject({ kind: 'none' });
  });

  it('has nothing to conclude from offline or unread accounts alone', () => {
    expect(verdict([account('Claude', [win('week', 3)], { lastSeenAtMs: NOW - HOUR })])).toBeNull();
    expect(verdict([account('Claude', [])])).toBeNull();
  });
});

describe('buildUsageRows', () => {
  const claude = (left: number, extra: Partial<UsageAccount> = {}) => account('Claude', [win('week', left)], extra);

  it('keeps six readings flat and folds providers with two or more accounts at seven', () => {
    const six = [
      claude(90),
      claude(80),
      claude(70),
      account('Codex', [win('week', 50)]),
      account('Grok', [win('week', 30)], { family: 'grok' }),
    ];
    expect(buildUsageRows(six, balance(0.5), NOW).map((row) => row.kind)).toEqual([
      'account',
      'account',
      'account',
      'account',
      'account',
      'balance',
    ]);
    const seven = [...six, account('Codex', [win('week', 40)])];
    const rows = buildUsageRows(seven, balance(0.5), NOW);
    expect(rows.map((row) => row.kind)).toEqual(['pool', 'pool', 'account', 'balance']);
    const claudePool = rows[0]!.kind === 'pool' ? rows[0]!.pool : null;
    expect(claudePool).toMatchObject({ brand: 'Claude', average: 80, level: 'normal', summary: null });
    expect(claudePool!.members.map((line) => line.remaining)).toEqual([90, 80, 70]);
    const codexPool = rows[1]!.kind === 'pool' ? rows[1]!.pool : null;
    expect(codexPool).toMatchObject({ brand: 'Codex', average: 45, level: 'normal', summary: null });
    expect(codexPool!.members.map((line) => line.remaining)).toEqual([50, 40]);
    expect(rows[2]!.kind === 'account' && rows[2]!.line.account.brand).toBe('Grok');
  });

  it('folds two Antigravity accounts together once the list exceeds six', () => {
    const gemini = (left: number) =>
      account('Gemini', [win('week', left)], {
        family: 'plugin',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        harnessBrand: 'antigravity',
      });
    const rows = buildUsageRows(
      [
        claude(20),
        claude(0),
        claude(0),
        account('Codex', [win('week', 60)]),
        account('Codex', [win('week', 40)]),
        account('Grok', [win('week', 98)], { family: 'grok' }),
        gemini(63),
        gemini(13),
      ],
      null,
      NOW,
    );
    expect(rows.map((row) => row.kind)).toEqual(['pool', 'pool', 'account', 'pool']);
    const pool = rows[3]!.kind === 'pool' ? rows[3]!.pool : null;
    expect(pool).toMatchObject({ brand: 'Gemini', harnessBrand: 'antigravity', summary: null });
    expect(pool!.members.map((line) => line.remaining)).toEqual([63, 13]);
    expect(pool!.low.map((line) => line.remaining)).toEqual([13]);

    const bothLowRows = buildUsageRows(
      [
        claude(80),
        claude(70),
        claude(60),
        account('Codex', [win('week', 60)]),
        account('Codex', [win('week', 40)]),
        account('Gemini', [win('week', 20, 30)], {
          family: 'plugin',
          providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
          harnessBrand: 'antigravity',
        }),
        account('Gemini', [win('week', 13, 12)], {
          family: 'plugin',
          providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
          harnessBrand: 'antigravity',
        }),
      ],
      null,
      NOW,
    );
    const bothLowPool = bothLowRows[2]!.kind === 'pool' ? bothLowRows[2]!.pool : null;
    expect(bothLowPool?.summary).toEqual({
      n: 2,
      all: true,
      used: false,
      level: 'warn',
      firstResetMs: NOW + 12 * HOUR,
    });
  });

  it('keeps the Antigravity identity on a folded Google Gemini pool', () => {
    const gemini = (left: number) =>
      account('Google Gemini', [win('week', left)], {
        family: 'plugin',
        providerId: 'acp-plugin:vendor:cli',
        harnessBrand: 'antigravity',
      });
    const rows = buildUsageRows([90, 80, 70, 60, 50, 40, 30].map(gemini), null, NOW);
    expect(rows[0]!.kind === 'pool' && rows[0]!.pool).toMatchObject({
      brand: 'Google Gemini',
      harnessBrand: 'antigravity',
    });
  });

  it('lists up to two low accounts and sums up more, with the first reset', () => {
    const base = [claude(90), claude(80), claude(70), claude(60), claude(50)];
    const two = buildUsageRows([...base, claude(12), claude(3)], null, NOW)[0]!;
    expect(two.kind === 'pool' && two.pool).toMatchObject({ summary: null });
    expect(two.kind === 'pool' && two.pool.low.map((line) => line.remaining)).toEqual([12, 3]);

    const low = [
      account('Claude', [win('week', 12, 30)]),
      account('Claude', [win('week', 3, 9)]),
      account('Claude', [win('week', 0, 20)]),
    ];
    const three = buildUsageRows([...base, ...low], null, NOW)[0]!;
    expect(three.kind === 'pool' && three.pool.summary).toEqual({
      n: 3,
      all: false,
      used: false,
      level: 'error',
      firstResetMs: NOW + 9 * HOUR,
    });
  });

  it('never folds an offline reading or an account without one', () => {
    const offline = claude(48, { lastSeenAtMs: NOW - 3 * HOUR });
    const unread = account('Claude', []);
    const rows = buildUsageRows(
      [claude(90), claude(80), claude(70), claude(60), claude(50), claude(40), offline, unread],
      null,
      NOW,
    );
    expect(rows.map((row) => row.kind)).toEqual(['pool', 'account', 'account']);
    expect(rows[0]!.kind === 'pool' && rows[0]!.pool.members).toHaveLength(6);
    expect(rows.slice(1).map((row) => row.kind === 'account' && row.line.account.id)).toEqual([offline.id, unread.id]);
  });

  it('colors a large pool by its exact average', () => {
    const fifteen = Array.from({ length: 15 }, () => claude(10));
    const row = buildUsageRows(fifteen, null, NOW)[0]!;
    expect(row.kind === 'pool' && row.pool).toMatchObject({ average: 10, level: 'error' });
  });
});

describe('weighted pools', () => {
  const readyEst = (overrides: Partial<SubscriptionCapacityEstimate> = {}): SubscriptionCapacityEstimate => ({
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
    ...overrides,
  });
  const codexFiller = [account('Codex', [win('week', 50)]), account('Codex', [win('week', 50)])];
  const claude = (windows: UsageWindow[], extra: Partial<UsageAccount> = {}) => account('Claude', windows, extra);
  const poolOf = (members: UsageAccount[]) => {
    const fillers = Array.from({ length: Math.max(0, 7 - members.length - codexFiller.length) }, () =>
      account('Codex', [win('week', 50)]),
    );
    const rows = buildUsageRows([...members, ...codexFiller, ...fillers], null, NOW);
    const row = rows.find((entry) => entry.kind === 'pool' && entry.pool.brand === members[0]!.brand);
    if (row?.kind !== 'pool') throw new Error('expected a pool');
    return row.pool;
  };

  it('weights heterogeneous plans by their size instead of an equal average', () => {
    const pool = poolOf([
      claude([win('week', 100)], { plan: 'Pro' }),
      claude([win('week', 0)], { plan: 'Max 20×' }),
      claude([win('week', 0)], { plan: 'Ultra', capacityPlan: 'max_20x' }),
    ]);
    expect(pool).toMatchObject({ average: 5, weighted: true, level: 'error' });
  });

  it('weights by the measured capacity the runner reports', () => {
    const pool = poolOf([
      claude([win('week', 0)], { capacity: [readyEst({ fullUsd: 100 })] }),
      claude([win('week', 0)], { capacity: [readyEst({ fullUsd: 100 })] }),
      claude([win('week', 100)], { capacity: [readyEst({ fullUsd: 200 })] }),
    ]);
    expect(pool.average).toBe(50);
  });

  it('falls back to an equal share when no account states its capacity', () => {
    const pool = poolOf([claude([win('week', 90)]), claude([win('week', 60)]), claude([win('week', 30)])]);
    expect(pool).toMatchObject({ average: 60, weighted: false });
  });

  it('gives an account of unknown capacity the same share as its calibrated peers', () => {
    const pool = poolOf([
      claude([win('week', 100)], { plan: 'Max 20×', capacity: [readyEst({ fullUsd: 1400 })] }),
      claude([win('week', 0)]),
      claude([win('week', 50)]),
    ]);
    expect(pool.average).toBe(50);
  });

  it('counts a throttled account by its cycle while another can still run', () => {
    const pool = poolOf([
      claude([win('session', 0, 2), win('week', 80, 72)]),
      claude([win('week', 40)]),
      claude([win('week', 30)]),
    ]);
    expect(pool).toMatchObject({ average: 50, recoversTo: null });
  });

  it('shows the pool level after the next unlock once every account waits on its short window', () => {
    const pool = poolOf([
      claude([win('session', 0, 2), win('week', 90, 72)]),
      claude([win('session', 0, 2), win('week', 60, 72)]),
      claude([win('session', 0, 4), win('week', 30, 72)]),
    ]);
    expect(pool).toMatchObject({ average: 0, recoversTo: 60 });
  });

  it('draws no unlock preview when the next reset refills a spent week instead', () => {
    const pool = poolOf([
      claude([win('session', 0, 4), win('week', 90, 72)]),
      claude([win('week', 0, 1)]),
      claude([win('week', 0, 1)]),
    ]);
    expect(pool).toMatchObject({ average: 0, recoversTo: null });
  });

  it('reads a spent daily plugin limit as a wait, the same way its own row does', () => {
    const plugin = (windows: UsageWindow[]) =>
      account('Gemini', windows, { family: 'plugin', providerId: 'acp-plugin:vendor:cli' });
    const daily: UsageWindow = { ...win('scoped', 0, 6), id: 'daily', windowMinutes: 1_440 };
    const pool = poolOf([plugin([daily, win('week', 90, 72)]), plugin([win('week', 60)]), plugin([win('week', 60)])]);
    expect(pool.average).toBe(70);
    expect(pool.members.find((line) => line.window?.id === 'daily')).toMatchObject({ blocked: true, recoversTo: 90 });
  });

  it('keeps the last readings rather than reading empty when every window reset before the next poll', () => {
    const pool = poolOf([claude([win('week', 40, -1)]), claude([win('week', 40, -1)]), claude([win('week', 70, -1)])]);
    expect(pool).toMatchObject({ average: 50, weighted: false });
  });

  it('propagates raw plugin window labels so single-group Antigravity peers share the Gemini cohort', () => {
    const engine: UsagePluginEngine = {
      key: '_root__cindy-antigravity-acp:agy',
      baseKey: '_root__cindy-antigravity-acp:agy',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      name: 'Google Gemini',
      pooled: true,
      harnessBrand: 'antigravity',
    };
    const projected = (
      pluginPoolUsage(
        engine,
        {
          providerId: engine.providerId,
          configured: true,
          accounts: [
            {
              id: 'calibrated',
              paused: false,
              running: 0,
              status: 'ready',
              plan: 'Pro',
              capacity: [readyEst({ poolKey: 'pool:gemini', fullUsd: 2000 })],
              usage: {
                plugin: {
                  windows: [
                    { label: 'Gemini Models · weekly', remainingPercent: 100, windowMinutes: 10_080, resetsAt: NOW + 24 * HOUR },
                    { label: 'Claude and GPT models · weekly', remainingPercent: 0, windowMinutes: 10_080, resetsAt: NOW + 24 * HOUR },
                  ],
                },
              },
            },
            {
              id: 'peer-single',
              paused: false,
              running: 0,
              status: 'ready',
              plan: 'Pro',
              usage: {
                plugin: {
                  windows: [
                    { label: 'Gemini Models · weekly', remainingPercent: 0, windowMinutes: 10_080, resetsAt: NOW + 24 * HOUR },
                  ],
                },
              },
            },
            {
              id: 'peer-duplicate',
              paused: false,
              running: 0,
              status: 'ready',
              plan: 'Pro',
              usage: {
                plugin: {
                  windows: [
                    { label: 'Gemini Models · weekly', remainingPercent: 50, windowMinutes: 10_080, resetsAt: NOW + 24 * HOUR },
                    { label: 'Gemini Models · weekly', remainingPercent: 0, windowMinutes: 10_080, resetsAt: NOW + 24 * HOUR },
                  ],
                },
              },
            },
          ],
        },
        NOW,
      ) ?? []
    ).map(({ accountId, ...entry }) => ({ ...entry, id: `mac:${accountId}`, devices: [{ id: 'd1', name: 'studio' }] }));
    expect(projected[2]!.windows[1]!.id).toBe('Gemini Models · weekly#2');
    expect(poolOf(projected)).toMatchObject({ average: 33, weighted: true });

    const crossGroup = (id: string, remainingPercent: number, fullUsd: number): UsageAccount => ({
      ...account('Google Gemini', [], {
        id,
        family: 'plugin',
        providerId: engine.providerId,
        harnessBrand: 'antigravity',
        plan: 'Pro',
        capacity: [readyEst({ poolKey: 'pool:gemini', fullUsd })],
        windows: [
          { ...win('session', 50, 2), id: 'Pro · 5h', group: 'Pro', rawLabel: 'Pro · 5h', models: ['gemini-pro'] },
          {
            ...win('week', remainingPercent, 24),
            id: 'Gemini Models · weekly',
            group: 'Gemini Models',
            rawLabel: 'Gemini Models · weekly',
            models: ['gemini-pro'],
          },
        ],
      }),
    });
    expect(poolOf([crossGroup('c1', 100, 900), crossGroup('c2', 0, 50), crossGroup('c3', 0, 50)])).toMatchObject({
      average: 90,
      weighted: true,
    });
  });
});
