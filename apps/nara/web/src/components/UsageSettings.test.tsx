// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageAccount, UsageOverview } from '../providerUsage';
import { EMPTY_USAGE_SNAPSHOT, type ProviderUsageSnapshot } from '../providerUsageStore';
import { UsageSettings } from './UsageSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let currentSnapshot: ProviderUsageSnapshot = EMPTY_USAGE_SNAPSHOT;

vi.mock('../useProviderUsage', () => ({
  useProviderUsage: () => currentSnapshot,
  usageAccountScope: () => undefined,
  usageRunnersOf: () => [],
}));

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function makePluginAccount(overrides: Partial<UsageAccount> = {}): UsageAccount {
  return {
    id: 'mac:acp-plugin:demo:eng',
    family: 'plugin',
    providerId: 'acp-plugin:demo:eng',
    brand: 'Google Gemini',
    harnessBrand: 'antigravity',
    label: null,
    identity: 'dev@acme.dev',
    plan: 'AI Ultra',
    status: 'ready',
    windows: [],
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
    updatedAtMs: null,
    running: 0,
    pooled: true,
    accountKeys: ['plugin-verified:dev'],
    devices: [{ id: 'mac', name: 'Mac Studio' }],
    ...overrides,
  };
}

function makeOverview(days: UsageOverview['days']): UsageOverview {
  return {
    generatedAtMs: NOW,
    moneySymbol: '$',
    scope: 'local',
    balance: null,
    days,
    models: [],
  };
}

describe('UsageSettings', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    currentSnapshot = { ...EMPTY_USAGE_SNAPSHOT, hasOnlineRunner: true };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  function renderPage(patch: Partial<ProviderUsageSnapshot>): void {
    currentSnapshot = { ...EMPTY_USAGE_SNAPSHOT, hasOnlineRunner: true, ...patch };
    act(() => {
      root.render(<UsageSettings runners={[]} auth={null} />);
    });
  }

  function statValues(): string[] {
    return [...container.querySelectorAll('.nara-usage-stat-value')].map((el) => el.textContent ?? '');
  }

  function readoutEntries(): Array<[string, string]> {
    return [...container.querySelectorAll('.nara-usage-key')].map((el) => [
      el.querySelector('.nara-usage-key-name')?.textContent ?? '',
      el.querySelector('.nara-usage-key-value')?.textContent ?? '',
    ]);
  }

  it('lists official provider balances by currency instead of the empty state', () => {
    const balance = { providerId: 'ds', name: 'DeepSeek', currency: 'USD', totalBalance: '0', fetchedAtMs: NOW - 2 * MINUTE };
    renderPage({
      overview: {
        ...makeOverview([]),
        scope: 'all',
        providerBalances: [
          balance,
          { ...balance, currency: 'CNY', totalBalance: '1268.4', fetchedAtMs: NOW - 3 * HOUR },
          { ...balance, currency: 'EUR', totalBalance: '-0.004' },
          { ...balance, currency: 'JPY', totalBalance: '8.123456789012345678' },
        ],
      },
      overviewSourceName: 'Mac Studio',
    });

    const rows = [...container.querySelectorAll('.nara-usage-provider-balance')];
    expect(rows.map((row) => row.querySelector('.nara-usage-value')?.textContent)).toEqual(['$0.00', 'CN¥1,268.40', '-€0.004', '¥8.123456789012345678']);
    expect(rows[0]!.textContent).toContain('DeepSeek');
    expect(rows[0]!.textContent).toContain('Balance · Mac Studio');
    expect(rows.map((row) => row.querySelector('.nara-usage-reset')?.textContent)).toEqual(['2 min. ago', '3 hr. ago', '2 min. ago', '2 min. ago']);
    expect(rows[1]!.querySelector('.lucide-cloud-off')).not.toBeNull();
    expect(container.querySelector('.nara-usage-verdict')).toBeNull();
    expect(container.querySelector('.nara-empty-muted')).toBeNull();

    renderPage({ overview: makeOverview([]), overviewSourceName: 'Mac Studio' });
    expect(container.querySelector('.nara-usage-provider-balance')).toBeNull();
    expect(container.querySelector('.nara-empty-muted')).not.toBeNull();
  });

  it('blames only the subscriptions when a provider balance is left', () => {
    const accounts = [
      makePluginAccount({
        windows: [{ id: 'w', kind: 'week', label: null, usedPercent: 100, resetsAtMs: NOW + 5 * HOUR, windowMinutes: 10_080 }],
      }),
    ];
    const withBalance = (totalBalance: string, fetchedAtMs = NOW) => ({
      ...makeOverview([]),
      providerBalances: [{ providerId: 'ds', name: 'DeepSeek', currency: 'USD', totalBalance, fetchedAtMs }],
    });
    const verdictText = () => container.querySelector('.nara-usage-verdict-text')?.textContent;

    renderPage({ accounts, overview: withBalance('8.20') });
    expect(verdictText()).toBe('Subscriptions are used up');
    expect(container.querySelector('.nara-usage-verdict-detail')?.textContent).toContain('5h');

    renderPage({ accounts, overview: withBalance('0.00') });
    expect(verdictText()).toBe('Everything is used up');

    renderPage({ accounts, overview: withBalance('8.20', NOW - HOUR) });
    expect(verdictText()).toBe('Everything is used up');
    expect(container.querySelector('.nara-usage-provider-balance')).not.toBeNull();
  });

  it('shows No estimate instead of $0.00+ for unpriced ACP days without a quote and keeps ACP in the readout', () => {
    renderPage({
      overview: makeOverview([
        {
          day: '2026-12-11',
          value: { 'claude-code': 0, codex: 0, pi: 0, acp: 0 },
          paid: 0,
          tokens: 300_000,
          hasAcpTokens: true,
          unpriced: true,
        },
      ]),
    });

    expect(statValues()).toEqual(['No estimate', 'No estimate', 'No estimate']);
    expect(readoutEntries()).toEqual([['ACP', 'No estimate']]);
    expect(container.textContent).not.toContain('$0.00+');
    expect(container.querySelector('.nara-usage-chart')).toBeNull();
  });

  it('shows $0.00 without a plus sign for a genuine zero ACP quote and keeps ACP visible when tokens exist', () => {
    renderPage({
      overview: makeOverview([
        {
          day: '2026-12-11',
          value: { 'claude-code': 0, codex: 0, pi: 0, acp: 0 },
          paid: 0,
          tokens: 150_000,
          hasAcpQuote: true,
          hasAcpTokens: true,
        },
      ]),
    });

    expect(statValues()).toEqual(['$0.00', '$0.00', '$0.00']);
    expect(readoutEntries()).toEqual([['ACP', '$0.00']]);
  });

  it('formats sub-cent values as <$0.01 and appends + only when partially unpriced', () => {
    renderPage({
      overview: makeOverview([
        {
          day: '2026-12-11',
          value: { 'claude-code': 0, codex: 0, pi: 0, acp: 0.004 },
          paid: 0,
          tokens: 5_000,
          hasAcpQuote: true,
          hasAcpTokens: true,
        },
      ]),
    });

    expect(statValues()).toEqual(['<$0.01', '<$0.01', '<$0.01']);
    expect(readoutEntries()).toEqual([['ACP', '<$0.01']]);

    renderPage({
      overview: makeOverview([
        {
          day: '2026-12-11',
          value: { 'claude-code': 0, codex: 0, pi: 0, acp: 0.004 },
          paid: 0,
          tokens: 5_000,
          hasAcpQuote: true,
          hasAcpTokens: true,
          unpriced: true,
        },
      ]),
    });

    expect(statValues()).toEqual(['<$0.01+', '<$0.01+', '<$0.01+']);
    expect(readoutEntries()).toEqual([['ACP', '<$0.01+']]);
  });

  it('shows a + lower bound on combined totals while keeping ACP labeled No estimate', () => {
    renderPage({
      overview: makeOverview([
        {
          day: '2026-12-11',
          value: { 'claude-code': 4.5, codex: 0, pi: 0, acp: 0 },
          paid: 0,
          tokens: 200_000,
          hasAcpTokens: true,
          unpriced: true,
        },
      ]),
    });

    expect(statValues()).toEqual(['$4.50+', '$4.50+', '$4.50+']);
    expect(readoutEntries()).toEqual([
      ['Claude Code', '$4.50'],
      ['ACP', 'No estimate'],
    ]);
  });

  it('renders timed-out plugin account status without fallback windows instead of generic unavailable', () => {
    renderPage({
      accounts: [
        makePluginAccount({ id: 'mac:timed-out', identity: 'slow@acme.dev', usageRefreshTimedOut: true }),
        makePluginAccount({ id: 'mac:empty', identity: 'empty@acme.dev' }),
      ],
    });

    const rows = [...container.querySelectorAll<HTMLButtonElement>('button.nara-usage-account')].map((button) => [
      button.querySelector('.nara-usage-name-sub')?.textContent,
      button.querySelector('.nara-usage-reason')?.textContent,
    ]);
    expect(rows).toEqual([
      ['empty@acme.dev', 'No reading yet'],
      ['slow@acme.dev', 'Quota read timed out'],
    ]);
    expect(container.querySelectorAll('button')).toHaveLength(2);
  });

  it('keeps offline last-seen precedence on retained timed-out rows and omits bogus timestamps', () => {
    renderPage({
      accounts: [
        makePluginAccount({
          id: 'mac:a-offline',
          identity: 'offline@acme.dev',
          usageRefreshTimedOut: true,
          lastSeenAtMs: NOW - 30 * MINUTE,
          updatedAtMs: NOW - 45 * MINUTE,
          windows: [
            {
              id: 'Gemini Models · weekly',
              kind: 'week',
              label: null,
              usedPercent: 20,
              resetsAtMs: NOW + 4 * HOUR,
              windowMinutes: 10_080,
              group: 'Gemini Models',
            },
          ],
        }),
        makePluginAccount({
          id: 'mac:b-no-timestamp',
          identity: 'notime@acme.dev',
          usageRefreshTimedOut: true,
          updatedAtMs: 0,
          windows: [
            {
              id: 'Gemini Models · weekly',
              kind: 'week',
              label: null,
              usedPercent: 30,
              resetsAtMs: NOW + 4 * HOUR,
              windowMinutes: 10_080,
              group: 'Gemini Models',
            },
          ],
        }),
        makePluginAccount({
          id: 'mac:c-offline-empty',
          identity: 'offline-empty@acme.dev',
          usageRefreshTimedOut: true,
          lastSeenAtMs: NOW - 25 * MINUTE,
        }),
      ],
    });

    const buttons = [...container.querySelectorAll<HTMLButtonElement>('button.nara-usage-account')];
    expect(buttons[0]!.querySelector('.nara-usage-freshness')).toBeNull();
    expect(buttons[0]!.querySelector('.nara-usage-reset')?.textContent).toBe('30 min. ago');
    expect(buttons[1]!.querySelector('.nara-usage-freshness')?.textContent).toBe('Quota read timed out');
    expect(buttons[2]!.querySelector('.nara-usage-reason')?.textContent).toBe('No reading yet · 25 min. ago');
    expect(buttons[2]!.getAttribute('aria-label')).toContain('No reading yet · 25 min. ago');
    expect(buttons[2]!.textContent).not.toContain('Quota read timed out');
    act(() => {
      buttons[0]!.click();
    });
    expect(container.querySelector('.nara-usage-detail .nara-usage-facts')?.textContent).toContain(
      'Updated 45 min. ago',
    );
  });

  it('keeps fallback windows alongside a terse timeout freshness cue and surfaces updatedAtMs inside AccountDetail', () => {
    const updatedAtMs = NOW - 14 * MINUTE;
    renderPage({
      accounts: [
        makePluginAccount({
          id: 'mac:fallback',
          identity: 'cached@acme.dev',
          usageRefreshTimedOut: true,
          updatedAtMs,
          windows: [
            {
              id: 'Gemini Models · weekly',
              kind: 'week',
              label: null,
              usedPercent: 28,
              resetsAtMs: NOW + 4 * HOUR,
              windowMinutes: 10_080,
              group: 'Gemini Models',
            },
          ],
        }),
        makePluginAccount({
          id: 'mac:healthy',
          identity: 'ok@acme.dev',
          updatedAtMs: NOW - 2 * MINUTE,
          windows: [
            {
              id: 'Gemini Models · weekly',
              kind: 'week',
              label: null,
              usedPercent: 10,
              resetsAtMs: NOW + 4 * HOUR,
              windowMinutes: 10_080,
              group: 'Gemini Models',
            },
          ],
        }),
      ],
    });

    const buttons = [...container.querySelectorAll<HTMLButtonElement>('button.nara-usage-account')];
    expect(buttons).toHaveLength(2);
    expect(buttons[0]!.querySelector('.nara-usage-freshness')).toBeNull();
    expect(buttons[1]!.textContent).toContain('72%');
    expect(buttons[1]!.querySelector('.nara-usage-freshness')?.textContent).toBe(
      'Quota read timed out · Updated 14 min. ago',
    );
    expect(buttons[1]!.querySelector('.nara-usage-reset')?.textContent).toBe('4h');

    act(() => {
      buttons[0]!.click();
      buttons[1]!.click();
    });

    const facts = [...container.querySelectorAll('.nara-usage-detail .nara-usage-facts')].map((el) => el.textContent);
    expect(facts[0]).toContain('Updated 2 min. ago');
    expect(facts[1]).not.toContain('Updated 14 min. ago');
    expect(container.querySelectorAll('button')).toHaveLength(2);
  });

  it('resets the standalone readout to the latest day when a refresh removes all chartable values', () => {
    renderPage({
      overview: makeOverview([
        {
          day: '2026-12-10',
          value: { 'claude-code': 2, codex: 0, pi: 0, acp: 0 },
          paid: 0,
          tokens: 100,
        },
        {
          day: '2026-12-11',
          value: { 'claude-code': 5, codex: 0, pi: 0, acp: 0 },
          paid: 0,
          tokens: 200,
        },
      ]),
    });

    const firstCol = container.querySelectorAll<HTMLButtonElement>('.nara-usage-col')[0]!;
    act(() => {
      firstCol.focus();
    });
    expect(readoutEntries()).toEqual([['Claude Code', '$2.00']]);

    renderPage({
      overview: makeOverview([
        {
          day: '2026-12-10',
          value: { 'claude-code': 0, codex: 0, pi: 0, acp: 0 },
          paid: 0,
          tokens: 0,
        },
        {
          day: '2026-12-11',
          value: { 'claude-code': 0, codex: 0, pi: 0, acp: 0 },
          paid: 0,
          tokens: 500,
          hasAcpTokens: true,
          unpriced: true,
        },
      ]),
    });

    expect(container.querySelector('.nara-usage-readout-day')?.textContent).toBe('Today');
    expect(readoutEntries()).toEqual([['ACP', 'No estimate']]);
  });

  it('keeps exhausted and low-quota accounts folded inside collapsed provider pools until expanded', () => {
    const claudeAccount = (id: string, identity: string, leftPercent: number): UsageAccount => ({
      id: `mac:claude:${id}`,
      family: 'claude',
      providerId: 'anthropic',
      brand: 'Claude',
      label: null,
      identity,
      plan: 'Max 5×',
      status: 'ready',
      windows: [
        {
          id: 'week',
          kind: 'week',
          label: null,
          usedPercent: 100 - leftPercent,
          resetsAtMs: NOW + 24 * HOUR,
          windowMinutes: 10_080,
        },
      ],
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: NOW - 5 * MINUTE,
      running: 0,
      pooled: true,
      accountKeys: [`claude:identity:${identity}`],
      devices: [{ id: 'mac', name: 'Studio' }],
    });
    const geminiAccount = (id: string, identity: string, leftPercent: number): UsageAccount =>
      makePluginAccount({
        id: `mac:gemini:${id}`,
        identity,
        accountKeys: [`plugin-verified:${id}`],
        windows: [
          {
            id: 'Gemini Models · weekly',
            kind: 'week',
            label: null,
            usedPercent: 100 - leftPercent,
            resetsAtMs: NOW + 96 * HOUR,
            windowMinutes: 10_080,
            group: 'Gemini Models',
          },
        ],
      });

    renderPage({
      accounts: [
        claudeAccount('1', 'a@acme.dev', 90),
        claudeAccount('2', 'b@acme.dev', 80),
        claudeAccount('3', 'c@acme.dev', 70),
        claudeAccount('4', 'zero@acme.dev', 0),
        geminiAccount('1', 'g1@acme.dev', 95),
        geminiAccount('2', 'g2@acme.dev', 75),
        geminiAccount('3', 'one@acme.dev', 1),
      ],
    });

    const poolButtons = [...container.querySelectorAll<HTMLButtonElement>('button.nara-usage-pool')];
    expect(poolButtons).toHaveLength(2);
    expect(container.querySelectorAll('button.nara-usage-account')).toHaveLength(0);
    expect(container.querySelectorAll('.nara-usage-summary')).toHaveLength(0);
    expect(container.textContent).not.toContain('zero@acme.dev');
    expect(container.textContent).not.toContain('one@acme.dev');

    act(() => {
      poolButtons[0]!.click();
    });
    const expandedClaude = [...container.querySelectorAll<HTMLButtonElement>('button.nara-usage-account')];
    expect(expandedClaude).toHaveLength(4);
    expect(expandedClaude.map((button) => button.querySelector('.nara-usage-name-main')?.textContent)).toEqual([
      'a@acme.dev',
      'b@acme.dev',
      'c@acme.dev',
      'zero@acme.dev',
    ]);
    expect(container.textContent).not.toContain('one@acme.dev');

    act(() => {
      poolButtons[1]!.click();
    });
    expect(container.textContent).toContain('one@acme.dev');
  });
});
