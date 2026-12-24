// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  getModelContextLimit: vi.fn(),
  getClaudeSessionRoute: vi.fn(),
  getThreadContextUsage: vi.fn(),
  getSessionEstimatedValue: vi.fn(),
}));

vi.mock('../api', () => ({
  api: apiMocks,
}));

import { I18nProvider } from '../i18n';
import { applyLiveGenerationStatus } from '../liveGeneration';
import type { UsageAccount } from '../providerUsage';
import { ProviderUsageScopeContext, type ProviderUsageScope } from '../providerUsageScope';
import { ProviderUsageStore, type UsageRunner } from '../providerUsageStore';
import { ThreadSessionStore } from '../threadSessionStore';
import {
  HOST_ENDPOINTS,
  createEndpointInvoker,
  type EndpointHost,
  type EndpointTimeoutTable,
} from '../net/endpoints';
import {
  buildClaudeSessionRouteCacheKey,
  buildModelContextLimitCacheKey,
  ensureClaudeSessionRouteLoaded,
  ensureModelContextLimitLoaded,
  markClaudeSessionRouteStaleForThread,
  observeThreadUsageRuntimeEvent,
  peekCachedClaudeSessionRoute,
  peekCachedModelContextLimit,
  resetThreadUsageCache,
  subscribeModelContextLimitKey,
} from '../threadUsageCache';
import { ThreadUsageSection, type ThreadSidebarUsageInput } from './ThreadUsageSection';

function flushAsync() {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function makeBaseUsage(overrides: Partial<ThreadSidebarUsageInput> = {}): ThreadSidebarUsageInput {
  return {
    threadId: 'dev-1::sess-1',
    executorId: 'dev-1',
    executorOnline: true,
    controllerOnline: true,
    sessionUsage: {
      contextTokens: 136_000,
      contextWindow: 200_000,
      totalTokenUsage: 320_000,
      totalMoney: { amount: 1.24, currency: 'USD', kind: 'value-estimate', approximate: true },
      totalCostUsd: 1.24,
      totalCostUsdIsApproximate: true,
      compacting: false,
      claudeRoute: 'subscription',
    },
    catalogContextWindow: 200_000,
    modelTarget: {
      harness: 'claude-code',
      providerId: 'anthropic',
      modelId: 'claude-opus-5-5',
      displayName: 'Claude Opus 5.5',
      quotaDeviceId: 'dev-1',
    },
    visibleTokenStats: {
      inputTokens: 14_000,
      outputTokens: 6_000,
      cacheReadTokens: 86_000,
      cacheCreateTokens: 10_000,
      totalTokens: 116_000,
      cacheHitRate: 0.78,
      localActualAmounts: [],
      localEstimatedAmounts: [],
      hasUnmaterializedWork: false,
      modelMismatch: null,
    },
    hasMoreOlder: false,
    turnsSettled: 1,
    inTurn: false,
    paused: false,
    liveGeneration: null,
    compactChannel: 'claude-input',
    compactDisabledReason: null,
    onCompact: vi.fn().mockResolvedValue({ kind: 'started', error: null, inputProjection: null }),
    ...overrides,
  };
}

function makeQuotaScope(accounts: UsageAccount[]): ProviderUsageScope {
  const runner: UsageRunner = { deviceId: 'dev-1', name: 'Studio', online: true };
  const store = new ProviderUsageStore({
    readDevice: async (deviceId) => ({
      deviceId,
      accounts,
      failedProviderIds: [],
      readAtMs: Date.now(),
    }),
    readOverview: async () => null,
    now: () => Date.now(),
  });
  return {
    accountScope: 'scope-1',
    runners: [runner],
    connect: () => store,
  };
}

describe('ThreadUsageSection', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('nara_locale', 'en');
    resetThreadUsageCache();
    apiMocks.getModelContextLimit.mockReset();
    apiMocks.getClaudeSessionRoute.mockReset();
    apiMocks.getThreadContextUsage.mockReset();
    apiMocks.getSessionEstimatedValue.mockReset();
    apiMocks.getModelContextLimit.mockResolvedValue({
      limit: 200_000,
      compactionPct: 90,
    });
    apiMocks.getClaudeSessionRoute.mockResolvedValue('subscription');
    apiMocks.getThreadContextUsage.mockResolvedValue({
      status: 'ok',
      usage: {
        totalTokens: 136_000,
        rawMaxTokens: 200_000,
        categories: [
          { name: 'System prompt', tokens: 12_000 },
          { name: 'Messages', tokens: 124_000 },
        ],
      },
    });
    apiMocks.getSessionEstimatedValue.mockResolvedValue({
      totalValueMoney: { amount: 1.24, currency: 'USD', kind: 'value-estimate', approximate: true },
      totalValueAmounts: [{ amount: 1.24, currency: 'USD', kind: 'value-estimate', approximate: true }],
      totalValueUsd: 1.24,
      recordedTaskTokens: 320_000,
      costBreakdown: [
        {
          model: 'claude-opus-5-5',
          category: 'conversation',
          providerId: 'anthropic',
          providerName: 'Anthropic',
          billingSource: 'subscription',
          money: { amount: 1.1, currency: 'USD', kind: 'value-estimate', approximate: true },
        },
        {
          model: 'claude-haiku-5',
          category: 'additional',
          providerId: 'anthropic',
          providerName: 'Anthropic',
          billingSource: 'subscription',
          money: { amount: 0.14, currency: 'USD', kind: 'value-estimate', approximate: true },
        },
      ],
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
  });

  it('renders context meter with auto-compact tick, lazy context/session breakdowns, and compact confirmation', async () => {
    const usage = makeBaseUsage();
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={usage}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();

    expect(container.textContent).toContain('68%');
    expect(container.textContent).toContain('136K / 200K');
    expect(container.querySelector('.nara-rside-meter-tick')).not.toBeNull();
    expect(container.textContent).toContain('~$1.24');
    expect(container.textContent).toContain('78% cache');
    expect(container.textContent).toContain('Subscription');

    const subToggles = container.querySelectorAll<HTMLButtonElement>('.nara-rside-usage-subtoggle');
    expect(subToggles).toHaveLength(2);

    act(() => subToggles[0]!.click());
    await flushAsync();
    expect(apiMocks.getThreadContextUsage).toHaveBeenCalledWith('dev-1::sess-1');
    expect(container.textContent).toContain('System prompt');
    expect(container.textContent).toContain('Messages');

    act(() => subToggles[1]!.click());
    await flushAsync();
    expect(apiMocks.getSessionEstimatedValue).toHaveBeenCalledWith('dev-1::sess-1', {
      includeBreakdown: true,
    });
    expect(container.textContent).toContain('claude-opus-5-5');
    expect(container.textContent).toContain('claude-haiku-5');
    expect(container.textContent).toContain('Conversation');
    expect(container.textContent).toContain('Additional');

    const compactBtn = container.querySelector<HTMLButtonElement>('.nara-rside-usage-icon-btn')!;
    act(() => compactBtn.click());
    const dialog = document.querySelector<HTMLElement>('.nara-confirm-dialog')!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('136K / 200K (68%)');

    const confirmBtn = dialog.querySelector<HTMLButtonElement>('button.nara-confirm-pill-primary')!;
    act(() => confirmBtn.click());
    await flushAsync();
    expect(usage.onCompact).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.nara-confirm-dialog')).toBeNull();
  });

  it('shows idle message when context breakdown returns idle and hides breakdown chevron for codex', async () => {
    apiMocks.getThreadContextUsage.mockResolvedValueOnce({ status: 'idle' });
    const usage = makeBaseUsage();
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={usage}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();

    const ctxToggle = container.querySelectorAll<HTMLButtonElement>('.nara-rside-usage-subtoggle')[0]!;
    act(() => ctxToggle.click());
    await flushAsync();
    expect(container.textContent).toContain('Available while session is active');

    const codexUsage = makeBaseUsage({
      modelTarget: {
        harness: 'codex',
        providerId: 'openai',
        modelId: 'gpt-6.2-astra',
        displayName: 'GPT-6.2 Astra',
        quotaDeviceId: 'dev-1',
      },
      compactChannel: null,
    });
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={codexUsage}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(container.querySelectorAll('.nara-rside-usage-subtoggle')).toHaveLength(1);
    expect(container.querySelector('.nara-rside-usage-icon-btn')).toBeNull();
  });

  it('renders current model quota windows and caps multi-account pools to 3 rows with a /usage link', async () => {
    const nowMs = Date.now();
    const singleAccount: UsageAccount = {
      id: 'acc-1',
      family: 'claude',
      providerId: 'anthropic',
      brand: 'Claude',
      label: 'Claude Max',
      identity: 'dev@example.com',
      plan: 'Max',
      status: 'ready',
      pooled: false,
      windows: [
        {
          id: 'five-hour',
          kind: 'session',
          label: null,
          group: null,
          usedPercent: 62,
          resetsAtMs: nowMs + 2 * 60 * 60 * 1000,
          windowMinutes: 300,
        },
        {
          id: 'seven-day',
          kind: 'week',
          label: null,
          group: null,
          usedPercent: 31,
          resetsAtMs: nowMs + 3 * 24 * 60 * 60 * 1000,
          windowMinutes: 10_080,
        },
      ],
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: nowMs,
      devices: [{ deviceId: 'dev-1', name: 'Studio' }],
      accountKeys: [],
    };

    const singleScope = makeQuotaScope([singleAccount]);
    const usage = makeBaseUsage();
    act(() => {
      root.render(
        <I18nProvider>
          <ProviderUsageScopeContext.Provider value={singleScope}>
            <ThreadUsageSection
              usage={usage}
              collapsed={false}
              onToggle={vi.fn()}
              isMobile={false}
              onClose={vi.fn()}
            />
          </ProviderUsageScopeContext.Provider>
        </I18nProvider>,
      );
    });
    await flushAsync();

    expect(container.querySelectorAll('.nara-rside-quota-row')).toHaveLength(2);
    expect(container.textContent).toContain('38%');
    expect(container.textContent).toContain('69%');

    const poolAccounts: UsageAccount[] = [10, 40, 70, 90].map((used, idx) => ({
      ...singleAccount,
      id: `pool-${idx}`,
      label: `Account ${idx + 1}`,
      pooled: true,
      windows: [
        {
          id: 'five-hour',
          kind: 'session',
          label: null,
          group: null,
          usedPercent: used,
          resetsAtMs: nowMs + 60 * 60 * 1000,
          windowMinutes: 300,
        },
      ],
    }));
    const poolScope = makeQuotaScope(poolAccounts);
    act(() => {
      root.render(
        <I18nProvider>
          <ProviderUsageScopeContext.Provider value={poolScope}>
            <ThreadUsageSection
              usage={usage}
              collapsed={false}
              onToggle={vi.fn()}
              isMobile={false}
              onClose={vi.fn()}
            />
          </ProviderUsageScopeContext.Provider>
        </I18nProvider>,
      );
    });
    await flushAsync();

    expect(container.querySelectorAll('.nara-rside-quota-row')).toHaveLength(3);
    expect(container.textContent).toContain('+1 more');
  });

  it('shows a spent window that credits or a prepaid balance still cover as working, and says what pays', async () => {
    const nowMs = Date.now();
    const weekWindow = (usedPercent: number): UsageAccount['windows'][number] => ({
      id: 'week',
      kind: 'week',
      label: null,
      group: null,
      usedPercent,
      resetsAtMs: nowMs + 2 * 24 * 60 * 60 * 1000,
      windowMinutes: 10_080,
    });
    const sessionWindow = (usedPercent: number): UsageAccount['windows'][number] => ({
      ...weekWindow(usedPercent),
      id: 'session',
      kind: 'session',
      windowMinutes: 300,
    });
    const account = (id: string, extra: Partial<UsageAccount>): UsageAccount => ({
      id,
      family: 'codex',
      providerId: 'openai',
      brand: 'Codex',
      label: id,
      identity: null,
      plan: 'Pro',
      status: 'ready',
      pooled: false,
      windows: [weekWindow(100)],
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: nowMs,
      devices: [{ id: 'dev-1', name: 'Studio' }],
      accountKeys: [],
      ...extra,
    });
    const usage = makeBaseUsage({
      modelTarget: {
        harness: 'codex',
        providerId: 'openai',
        modelId: 'gpt-6.2-astra',
        displayName: 'GPT-6.2 Astra',
        quotaDeviceId: 'dev-1',
      },
    });
    const show = async (...accounts: UsageAccount[]) => {
      act(() => {
        root.render(
          <I18nProvider>
            <ProviderUsageScopeContext.Provider value={makeQuotaScope(accounts)}>
              <ThreadUsageSection usage={usage} collapsed={false} onToggle={vi.fn()} isMobile={false} onClose={vi.fn()} />
            </ProviderUsageScopeContext.Provider>
          </I18nProvider>,
        );
      });
      await flushAsync();
      const rows = [...container.querySelectorAll<HTMLElement>('.nara-rside-quota-row')];
      const markOf = (el: Element | null | undefined) => {
        const mark = el?.querySelector('.nara-quota-backup');
        return mark ? [mark.getAttribute('aria-label'), mark.textContent] : null;
      };
      return {
        head: markOf(rows[0]!.closest('.nara-rside-usage-block')!.querySelector('.nara-rside-usage-block-head')),
        rows: rows.map((row) => ({
          level: ['warn', 'error'].find((level) => row.classList.contains(level)) ?? 'normal',
          value: row.querySelector('.nara-rside-quota-val')!.textContent,
          urgent: row.querySelector('.is-urgent') !== null,
          mark: markOf(row),
        })),
      };
    };
    const calm = (value: string) => ({ level: 'normal', value, urgent: false, mark: null });

    expect(await show(account('a', { credits: 33_000, windows: [sessionWindow(22), weekWindow(100)] }))).toEqual({
      head: ['Credits · 33,000', '33K'],
      rows: [calm('78%'), calm('0%')],
    });
    expect(await show(account('a', { credits: 33_000, windows: [sessionWindow(100), weekWindow(100)] }))).toEqual({
      head: ['Credits · 33,000', '33K'],
      rows: [calm('0%'), calm('0%')],
    });
    expect(await show(account('a', { creditsUnlimited: true }))).toEqual({
      head: ['Credits · Unlimited', '∞'],
      rows: [calm('0%')],
    });
    expect(await show(account('a', { prepaidUsd: 18.4 }))).toEqual({
      head: ['Prepaid balance · $18.40', '$18.40'],
      rows: [calm('0%')],
    });
    expect(await show(account('a', { credits: 33_000, windows: [weekWindow(95)] }))).toEqual({
      head: null,
      rows: [calm('5%')],
    });
    expect((await show(account('a', { credits: 33_000, coolingScopes: { '': nowMs + 10 * 60 * 1000 } }))).head).toBeNull();
    expect(await show(account('a', { windows: [sessionWindow(22), weekWindow(100)] }))).toEqual({
      head: null,
      rows: [calm('78%'), { level: 'error', value: '0%', urgent: true, mark: null }],
    });
    expect(
      await show(
        account('a', { pooled: true, credits: 33_000 }),
        account('b', { pooled: true }),
        account('c', { pooled: true, windows: [weekWindow(40)] }),
      ),
    ).toEqual({
      head: null,
      rows: [
        { level: 'normal', value: '0%', urgent: false, mark: ['Credits · 33,000', ''] },
        { level: 'error', value: '0%', urgent: true, mark: null },
        calm('60%'),
      ],
    });
  });

  it('shows collapsed summary without firing detail fetches and hides when completely empty', async () => {
    const usage = makeBaseUsage();
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={usage}
            collapsed={true}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();

    expect(container.querySelector('.nara-rside-usage-summary')!.textContent).toContain('68%');
    expect(container.querySelector('.nara-rside-usage-summary')!.textContent).toContain('~$1.24');
    expect(apiMocks.getModelContextLimit).not.toHaveBeenCalled();

    const emptyUsage = makeBaseUsage({
      sessionUsage: null,
      catalogContextWindow: null,
      visibleTokenStats: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        totalTokens: 0,
        cacheHitRate: null,
        localActualAmounts: [],
        localEstimatedAmounts: [],
        hasUnmaterializedWork: false,
        modelMismatch: null,
      },
      modelTarget: null,
    });
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={emptyUsage}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(container.querySelector('.nara-rside-section')).toBeNull();
  });

  it('passes sessionId to context limit, honors cooldowns, clears stale routes, suppresses partial breakdowns, invalidates estimates, and localizes compact errors', async () => {
    const nowMs = Date.now();
    const coolingAccount: UsageAccount = {
      id: 'acc-cool',
      providerId: 'anthropic',
      family: 'claude',
      brand: 'Claude',
      label: 'Pro',
      identity: 'a@example.com',
      plan: 'Pro',
      status: 'ready',
      pooled: false,
      coolingScopes: { 'claude:opus': nowMs + 15 * 60 * 1000 },
      windows: [
        {
          id: 'five-hour',
          kind: 'session',
          label: null,
          group: null,
          usedPercent: 30,
          resetsAtMs: nowMs + 2 * 60 * 60 * 1000,
          windowMinutes: 300,
        },
      ],
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: nowMs,
      devices: [{ deviceId: 'dev-1', name: 'Studio' }],
      accountKeys: [],
    };
    const scope = makeQuotaScope([coolingAccount]);

    const onCompact = vi.fn().mockResolvedValue({
      kind: 'started',
      error: 'Cannot compact while the session is busy',
      inputProjection: null,
    });
    apiMocks.getClaudeSessionRoute.mockResolvedValue('subscription');
    apiMocks.getSessionEstimatedValue.mockResolvedValue({
      totalValueMoney: {
        amount: 0.8,
        currency: 'USD',
        kind: 'value-estimate',
        approximate: true,
      },
      totalValueAmounts: [
        { amount: 0.8, currency: 'USD', kind: 'value-estimate', approximate: true },
      ],
      totalValueUsd: 0.8,
      costBreakdown: [],
    });

    const base = makeBaseUsage({
      sessionUsage: {
        contextTokens: 100_000,
        contextWindow: 200_000,
        totalTokenUsage: 200_000,
        totalMoney: null,
        totalCostUsd: 0,
        compacting: false,
      },
      hasMoreOlder: true,
      onCompact,
    });

    act(() => {
      root.render(
        <I18nProvider>
          <ProviderUsageScopeContext.Provider value={scope}>
            <ThreadUsageSection
              usage={base}
              collapsed={false}
              onToggle={vi.fn()}
              isMobile={false}
              onClose={vi.fn()}
            />
          </ProviderUsageScopeContext.Provider>
        </I18nProvider>,
      );
    });
    await flushAsync();

    expect(apiMocks.getModelContextLimit).toHaveBeenCalledWith('dev-1', {
      providerId: 'anthropic',
      agent: 'claude-code',
      modelId: 'claude-opus-5-5',
      sessionId: 'sess-1',
    });
    expect(container.querySelector('.nara-rside-quota-val')?.textContent).toBe('0%');
    expect(container.textContent).not.toContain('70%');
    expect(container.textContent).not.toContain('cache');
    expect(container.textContent).toContain('Subscription');

    const expandBtns = container.querySelectorAll<HTMLButtonElement>('.nara-rside-usage-subtoggle');
    act(() => expandBtns[1]!.click());
    await flushAsync();
    expect(container.querySelector('.nara-rside-token-grid')).toBeNull();
    act(() => expandBtns[1]!.click());
    await flushAsync();

    const compactBtn = container.querySelector<HTMLButtonElement>('.nara-rside-usage-icon-btn')!;
    act(() => compactBtn.click());
    await flushAsync();
    const confirmBtn = document.querySelector<HTMLButtonElement>('button.nara-confirm-pill-primary')!;
    act(() => confirmBtn.click());
    await flushAsync();
    expect(container.querySelector('.nara-rside-usage-error')?.textContent).toBe(
      'Wait for the current turn to finish',
    );

    apiMocks.getClaudeSessionRoute.mockResolvedValue(null);
    act(() => {
      root.render(
        <I18nProvider>
          <ProviderUsageScopeContext.Provider value={scope}>
            <ThreadUsageSection
              usage={{
                ...base,
                hasMoreOlder: false,
                turnsSettled: 2,
                sessionUsage: {
                  ...base.sessionUsage!,
                  claudeRoute: null,
                  claudeRouteSeq: 2,
                },
                visibleTokenStats: {
                  ...base.visibleTokenStats,
                  totalTokens: 260_000,
                  localEstimatedAmounts: [
                    { amount: 2.35, currency: 'USD', kind: 'value-estimate', approximate: true },
                  ],
                },
              }}
              collapsed={false}
              onToggle={vi.fn()}
              isMobile={false}
              onClose={vi.fn()}
            />
          </ProviderUsageScopeContext.Provider>
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(container.textContent).not.toContain('Subscription');
    expect(container.textContent).toContain('~$2.35');

    act(() => {
      root.render(
        <I18nProvider>
          <ProviderUsageScopeContext.Provider value={scope}>
            <ThreadUsageSection
              usage={{
                ...base,
                sessionUsage: {
                  ...base.sessionUsage!,
                  claudeRoute: 'subscription',
                },
                modelTarget: {
                  harness: 'codex',
                  providerId: 'openai',
                  modelId: 'gpt-5',
                  displayName: 'GPT-5',
                  quotaDeviceId: 'dev-1',
                },
              }}
              collapsed={false}
              onToggle={vi.fn()}
              isMobile={false}
              onClose={vi.fn()}
            />
          </ProviderUsageScopeContext.Provider>
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(container.textContent).not.toContain('Subscription');
  });

  it('shares Codex context window across collapsed/expanded/confirm, revalidates compact eligibility, keeps quota-only collapsed header, resets breakdown on harness switch, re-probes routes, and localizes fallback metrics', async () => {
    apiMocks.getModelContextLimit.mockResolvedValue({
      limit: 272_000,
      compactionPct: 90,
      codexContext: {
        contextWindow: 272_000,
        usableContextWindow: 258_400,
        autoCompactTokenLimit: 244_800,
      },
    });
    const codexUsage = makeBaseUsage({
      sessionUsage: {
        contextTokens: 235_000,
        contextWindow: 258_400,
        totalTokenUsage: 235_000,
        totalMoney: null,
        totalCostUsd: 0,
        compacting: false,
      },
      modelTarget: {
        harness: 'codex',
        providerId: 'codex',
        modelId: 'gpt-5',
        displayName: 'GPT-5',
        quotaDeviceId: 'dev-1',
      },
      compactChannel: 'compact-session',
    });

    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={codexUsage}
            collapsed={true}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(container.querySelector('.nara-rside-usage-summary')?.textContent).toContain('86%');

    const onCompact = vi.fn().mockResolvedValue({ kind: 'completed', noop: true });
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={{ ...codexUsage, onCompact }}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(container.querySelector('.nara-rside-usage-val')?.textContent).toBe('86%');

    act(() => {
      container.querySelector<HTMLButtonElement>('.nara-rside-usage-icon-btn')!.click();
    });
    expect(document.querySelector('.nara-confirm-dialog')?.textContent).toContain('86%');

    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={{ ...codexUsage, onCompact, compactDisabledReason: 'Busy' }}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(document.querySelector('.nara-confirm-dialog')).toBeNull();
    expect(onCompact).not.toHaveBeenCalled();

    const quotaOnlyUsage = makeBaseUsage({
      sessionUsage: null,
      catalogContextWindow: null,
      visibleTokenStats: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        totalTokens: 0,
        cacheHitRate: null,
        localActualAmounts: [],
        localEstimatedAmounts: [],
        hasUnmaterializedWork: false,
        modelMismatch: null,
      },
    });
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={quotaOnlyUsage}
            collapsed={true}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(container.querySelector('.nara-rside-section-toggle')).not.toBeNull();

    apiMocks.getThreadContextUsage.mockResolvedValue({
      status: 'ok',
      usage: {
        categories: [],
        apiUsage: { input_tokens: 12_000, cache_read_input_tokens: 8_000, output_tokens: 1_500 },
      },
    });
    apiMocks.getClaudeSessionRoute.mockResolvedValue('gateway');
    const piUsage = makeBaseUsage({
      threadId: 'dev-1::sess-pi',
      sessionUsage: {
        contextTokens: 12_000,
        contextWindow: 200_000,
        totalTokenUsage: 12_000,
        totalMoney: null,
        totalCostUsd: 0,
        compacting: false,
        claudeRoute: 'subscription',
        claudeRouteSeq: 1,
      },
      modelTarget: {
        harness: 'claude-code',
        providerId: 'anthropic',
        modelId: 'claude-opus-5-5',
        displayName: 'Claude Opus 5.5',
        quotaDeviceId: 'dev-1',
      },
    });
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={piUsage}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(container.textContent).toContain('Gateway');
    act(() => {
      container.querySelector<HTMLButtonElement>('.nara-rside-usage-subtoggle')!.click();
    });
    await flushAsync();
    expect(container.textContent).toContain('Input');
    expect(container.textContent).not.toContain('API input');

    apiMocks.getThreadContextUsage.mockClear();
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={{
              ...piUsage,
              turnsSettled: 2,
              modelTarget: {
                harness: 'codex',
                providerId: 'codex',
                modelId: 'gpt-5',
                displayName: 'GPT-5',
                quotaDeviceId: 'dev-1',
              },
            }}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(container.querySelector('.nara-rside-kv-list')).toBeNull();
    expect(apiMocks.getThreadContextUsage).not.toHaveBeenCalled();
  });

  it('refreshes dormant Codex context limits on turn start, retries cancelled estimates after reconnect, and treats unmaterialized work as incomplete', async () => {
    apiMocks.getModelContextLimit
      .mockResolvedValueOnce({ limit: null, compactionPct: null })
      .mockResolvedValueOnce({
        limit: 272_000,
        compactionPct: 90,
        codexContext: {
          contextWindow: 272_000,
          usableContextWindow: 258_400,
          autoCompactTokenLimit: 244_800,
        },
      })
      .mockResolvedValueOnce(null);
    const dormantCodex = makeBaseUsage({
      threadId: 'dev-1::sess-dormant-codex',
      sessionUsage: {
        contextTokens: 235_000,
        contextWindow: 258_400,
        totalTokenUsage: 235_000,
        totalMoney: null,
        totalCostUsd: 0,
        compacting: false,
      },
      modelTarget: {
        harness: 'codex',
        providerId: 'codex',
        modelId: 'gpt-5',
        displayName: 'GPT-5',
        quotaDeviceId: 'dev-1',
      },
      inTurn: false,
    });
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={dormantCodex}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(container.querySelector('.nara-rside-usage-val')?.textContent).toBe('91%');

    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={{ ...dormantCodex, inTurn: true }}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(container.querySelector('.nara-rside-usage-val')?.textContent).toBe('86%');

    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={{ ...dormantCodex, inTurn: false, turnsSettled: 2 }}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(container.querySelector('.nara-rside-usage-val')?.textContent).toBe('86%');

    let resolveFirstEstimate: ((val: unknown) => void) | null = null;
    apiMocks.getSessionEstimatedValue
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstEstimate = resolve;
          }),
      )
      .mockResolvedValueOnce({
        totalValueMoney: {
          amount: 1.75,
          currency: 'USD',
          kind: 'value-estimate',
          approximate: true,
        },
        totalValueAmounts: [
          { amount: 1.75, currency: 'USD', kind: 'value-estimate', approximate: true },
        ],
        totalValueUsd: 1.75,
        costBreakdown: [],
      });

    const foldedUsage = makeBaseUsage({
      threadId: 'dev-1::sess-folded-retry',
      sessionUsage: {
        contextTokens: 100_000,
        contextWindow: 200_000,
        totalTokenUsage: 150_000,
        totalMoney: null,
        totalCostUsd: 0,
        compacting: false,
      },
      hasMoreOlder: false,
      visibleTokenStats: {
        inputTokens: 10_000,
        outputTokens: 2_000,
        cacheReadTokens: 30_000,
        cacheCreateTokens: 0,
        totalTokens: 42_000,
        cacheHitRate: 0.75,
        localActualAmounts: [],
        localEstimatedAmounts: [
          { amount: 0.3, currency: 'USD', kind: 'value-estimate', approximate: true },
        ],
        hasUnmaterializedWork: true,
        modelMismatch: null,
      },
    });

    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={foldedUsage}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(apiMocks.getSessionEstimatedValue).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('75% cache');
    expect(container.textContent).not.toContain('~$0.30');

    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={{ ...foldedUsage, executorOnline: false }}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    resolveFirstEstimate?.({
      totalValueMoney: { amount: 9.99, currency: 'USD', kind: 'value-estimate', approximate: true },
      totalValueAmounts: [],
      totalValueUsd: 9.99,
      costBreakdown: [],
    });
    await flushAsync();

    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={{ ...foldedUsage, executorOnline: true }}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(apiMocks.getSessionEstimatedValue).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('~$1.75');
  });

  it('renders live sidebar token rate through telemetrySource when liveGeneration prop is null', async () => {
    const store = new ThreadSessionStore(true);
    const threadId = 'dev-1::s-1';
    store.setThreadId(threadId);
    const usage = makeBaseUsage({
      threadId,
      inTurn: true,
      liveGeneration: null,
      telemetrySource: store.telemetrySource,
    });

    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={usage}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(container.querySelector('.nara-rside-live-rate')).toBeNull();

    const now = Date.now();
    const g1 = applyLiveGenerationStatus(
      null,
      { isRunning: true, tokenUsage: 120, outputTokens: 80, generationDurationMs: 1_000 },
      now,
    );
    act(() => {
      store.patch({ liveGeneration: { threadId, generation: g1 } });
    });
    await flushAsync();

    const g2 = applyLiveGenerationStatus(
      g1,
      { isRunning: true, tokenUsage: 200, outputTokens: 160, generationDurationMs: 2_000 },
      now + 250,
    );
    act(() => {
      store.patch({ liveGeneration: { threadId, generation: g2 } });
    });
    await flushAsync();
    expect(container.querySelector('.nara-rside-live-rate')?.textContent).toContain('80');

    const g3 = applyLiveGenerationStatus(
      g2,
      { isRunning: true, tokenUsage: 320, outputTokens: 280, generationDurationMs: 3_000 },
      now + 500,
    );
    act(() => {
      store.patch({ liveGeneration: { threadId, generation: g3 } });
    });
    await flushAsync();
    expect(container.querySelector('.nara-rside-live-rate')?.textContent).toContain('120');

    act(() => {
      store.patch({ liveGeneration: null });
    });
    await flushAsync();
    expect(container.querySelector('.nara-rside-live-rate')).toBeNull();
  });

  it('deduplicates and reuses shared context-limit and route caches with auth-scope, link-reset, model-switch, and live-push fencing', async () => {
    let resolveLimit!: (value: { limit: number; compactionPct: number }) => void;
    let resolveRoute!: (value: 'gateway' | 'subscription' | null) => void;
    apiMocks.getModelContextLimit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLimit = resolve;
        }),
    );
    apiMocks.getClaudeSessionRoute.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRoute = resolve;
        }),
    );

    const usageA = makeBaseUsage({
      accountScope: 'cn:user-1',
      threadId: 'dev-1::sess-shared',
      sessionUsage: {
        contextTokens: 100_000,
        contextWindow: 200_000,
        totalTokenUsage: 100_000,
        totalMoney: null,
        totalCostUsd: 0,
        compacting: false,
      },
    });

    act(() => {
      root.render(
        <I18nProvider>
          <>
            <ThreadUsageSection
              usage={usageA}
              collapsed={false}
              onToggle={vi.fn()}
              isMobile={false}
              onClose={vi.fn()}
            />
            <ThreadUsageSection
              usage={usageA}
              collapsed={false}
              onToggle={vi.fn()}
              isMobile={false}
              onClose={vi.fn()}
            />
          </>
        </I18nProvider>,
      );
    });
    await flushAsync();

    expect(apiMocks.getModelContextLimit).toHaveBeenCalledTimes(1);
    expect(apiMocks.getClaudeSessionRoute).toHaveBeenCalledTimes(1);

    resolveLimit({ limit: 200_000, compactionPct: 90 });
    resolveRoute('gateway');
    await flushAsync();
    expect(container.textContent).toContain('Gateway');

    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={usageA}
            collapsed={true}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={usageA}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(apiMocks.getModelContextLimit).toHaveBeenCalledTimes(1);
    expect(apiMocks.getClaudeSessionRoute).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Gateway');

    apiMocks.getModelContextLimit.mockResolvedValue({ limit: 200_000, compactionPct: 85 });
    apiMocks.getClaudeSessionRoute.mockResolvedValue('subscription');
    act(() => {
      observeThreadUsageRuntimeEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
    });
    await flushAsync();
    expect(apiMocks.getModelContextLimit).toHaveBeenCalledTimes(1);
    expect(apiMocks.getClaudeSessionRoute).toHaveBeenCalledTimes(1);

    act(() => {
      observeThreadUsageRuntimeEvent({ type: 'link-accept', data: { deviceId: 'dev-1' } });
    });
    await flushAsync();
    expect(apiMocks.getModelContextLimit).toHaveBeenCalledTimes(2);
    expect(apiMocks.getClaudeSessionRoute).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Subscription');

    let resolveSlowRoute!: (value: 'gateway' | 'subscription' | null) => void;
    apiMocks.getClaudeSessionRoute.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSlowRoute = resolve;
        }),
    );
    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={{
              ...usageA,
              turnsSettled: 2,
              modelTarget: {
                ...usageA.modelTarget!,
                modelId: 'claude-sonnet-4-6',
                displayName: 'Claude Sonnet 4.6',
              },
            }}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(apiMocks.getModelContextLimit).toHaveBeenCalledTimes(3);
    expect(apiMocks.getClaudeSessionRoute).toHaveBeenCalledTimes(3);

    act(() => {
      observeThreadUsageRuntimeEvent({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'maker:claude-session-route-changed',
          payload: { sessionId: 'sess-shared', route: 'gateway' },
        },
      });
    });
    resolveSlowRoute('subscription');
    await flushAsync();
    expect(container.textContent).not.toContain('Subscription');

    apiMocks.getModelContextLimit.mockResolvedValueOnce({ limit: 150_000, compactionPct: 80 });
    apiMocks.getClaudeSessionRoute.mockResolvedValueOnce('gateway');
    act(() => {
      resetThreadUsageCache();
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={{ ...usageA, accountScope: 'cn:user-2' }}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(apiMocks.getModelContextLimit).toHaveBeenCalledTimes(4);
    expect(apiMocks.getClaudeSessionRoute).toHaveBeenCalledTimes(4);
    expect(container.textContent).toContain('Gateway');
  });

  it('does not poison context-limit cache on error and fences pre-disconnect route errors from unsupported backoff', async () => {
    apiMocks.getModelContextLimit
      .mockRejectedValueOnce(new Error('transient timeout'))
      .mockResolvedValueOnce({ limit: 200_000, compactionPct: 90 });

    let rejectPreDisconnectRoute!: (err: Error) => void;
    apiMocks.getClaudeSessionRoute
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectPreDisconnectRoute = reject;
          }),
      )
      .mockResolvedValueOnce('gateway');

    const usage = makeBaseUsage({
      accountScope: 'cn:user-err',
      threadId: 'dev-2::sess-err',
      executorId: 'dev-2',
      sessionUsage: {
        contextTokens: 100_000,
        contextWindow: 200_000,
        totalTokenUsage: 100_000,
        totalMoney: null,
        totalCostUsd: 0,
        compacting: false,
      },
    });

    act(() => {
      root.render(
        <I18nProvider>
          <ThreadUsageSection
            usage={usage}
            collapsed={false}
            onToggle={vi.fn()}
            isMobile={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flushAsync();
    expect(apiMocks.getModelContextLimit).toHaveBeenCalledTimes(1);
    expect(apiMocks.getClaudeSessionRoute).toHaveBeenCalledTimes(1);

    act(() => {
      observeThreadUsageRuntimeEvent({ type: 'status', data: { status: 'offline' } });
    });
    rejectPreDisconnectRoute(
      Object.assign(new Error('[CHANNEL_NOT_ALLOWED]'), { code: 'CHANNEL_NOT_ALLOWED' }),
    );
    await flushAsync();

    act(() => {
      observeThreadUsageRuntimeEvent({ type: 'status', data: { status: 'online' } });
    });
    await flushAsync();
    expect(apiMocks.getModelContextLimit).toHaveBeenCalledTimes(2);
    expect(apiMocks.getClaudeSessionRoute).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Gateway');
  });

  it('preserves route RPC errors through the real endpoint boundary without caching them as null', async () => {
    const invoke = vi
      .fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce('gateway')
      .mockRejectedValueOnce(
        Object.assign(new Error('[CHANNEL_NOT_ALLOWED]'), { code: 'CHANNEL_NOT_ALLOWED' }),
      )
      .mockResolvedValueOnce(null);

    const timeouts: EndpointTimeoutTable = {
      runnerInvoke: 10_000,
      listSchedules: 10_000,
      discoverSso: 10_000,
      orcaWorkerArchiveRpc: 10_000,
      orcaWorkerArchiveInvoke: 10_000,
      remoteDesktopRpc: 10_000,
      mcpAppsOpenRpc: 10_000,
      pluginOauthRpc: 10_000,
    };
    const realEndpoint = createEndpointInvoker(
      'getClaudeSessionRoute',
      HOST_ENDPOINTS.getClaudeSessionRoute,
      timeouts,
    );
    const host = {
      controller: {
        ensureLink: vi.fn(async () => undefined),
        invoke,
        discardUploadedAttachment: vi.fn(async () => undefined),
        loadRemoteDesktopIce: vi.fn(async () => ({ iceServers: [] })),
      },
      runOrProxy: <T,>(_method: string, _args: readonly unknown[], localFn: () => Promise<T>) =>
        localFn(),
    } as unknown as EndpointHost;

    const callRealRoute = (threadId: string) =>
      realEndpoint(host, threadId) as Promise<'gateway' | 'subscription' | null>;

    const key1 = buildClaudeSessionRouteCacheKey({
      accountScope: 'cn:ep',
      executorId: 'dev-ep',
      threadId: 'dev-ep::s-1',
      modelSignature: 'claude-code|anthropic|claude-opus',
    });

    ensureClaudeSessionRouteLoaded({
      key: key1,
      executorId: 'dev-ep',
      threadId: 'dev-ep::s-1',
      turnsSettled: 1,
      liveRouteSeq: 0,
      fetch: () => callRealRoute('dev-ep::s-1'),
    });
    await flushAsync();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(peekCachedClaudeSessionRoute(key1)).toBeNull();

    ensureClaudeSessionRouteLoaded({
      key: key1,
      executorId: 'dev-ep',
      threadId: 'dev-ep::s-1',
      turnsSettled: 1,
      liveRouteSeq: 0,
      fetch: () => callRealRoute('dev-ep::s-1'),
    });
    await flushAsync();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(peekCachedClaudeSessionRoute(key1)?.route).toBe('gateway');

    const keyUnsupported = buildClaudeSessionRouteCacheKey({
      accountScope: 'cn:ep',
      executorId: 'dev-old',
      threadId: 'dev-old::s-2',
      modelSignature: 'claude-code|anthropic|claude-opus',
    });
    ensureClaudeSessionRouteLoaded({
      key: keyUnsupported,
      executorId: 'dev-old',
      threadId: 'dev-old::s-2',
      turnsSettled: 1,
      liveRouteSeq: 0,
      fetch: () => callRealRoute('dev-old::s-2'),
    });
    await flushAsync();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(peekCachedClaudeSessionRoute(keyUnsupported)).toBeNull();

    ensureClaudeSessionRouteLoaded({
      key: keyUnsupported,
      executorId: 'dev-old',
      threadId: 'dev-old::s-2',
      turnsSettled: 1,
      liveRouteSeq: 0,
      fetch: () => callRealRoute('dev-old::s-2'),
    });
    await flushAsync();
    expect(invoke).toHaveBeenCalledTimes(3);

    observeThreadUsageRuntimeEvent({ type: 'link-accept', data: { deviceId: 'dev-old' } });
    ensureClaudeSessionRouteLoaded({
      key: keyUnsupported,
      executorId: 'dev-old',
      threadId: 'dev-old::s-2',
      turnsSettled: 1,
      liveRouteSeq: 0,
      fetch: () => callRealRoute('dev-old::s-2'),
    });
    await flushAsync();
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(peekCachedClaudeSessionRoute(keyUnsupported)?.route).toBeNull();
    expect(peekCachedClaudeSessionRoute(keyUnsupported)?.turnsSettled).toBe(1);

    ensureClaudeSessionRouteLoaded({
      key: keyUnsupported,
      executorId: 'dev-old',
      threadId: 'dev-old::s-2',
      turnsSettled: 1,
      liveRouteSeq: 0,
      fetch: () => callRealRoute('dev-old::s-2'),
    });
    await flushAsync();
    expect(invoke).toHaveBeenCalledTimes(4);

    invoke.mockResolvedValueOnce('subscription');
    markClaudeSessionRouteStaleForThread('dev-old::s-2');
    expect(peekCachedClaudeSessionRoute(keyUnsupported)?.stale).toBe(true);
    ensureClaudeSessionRouteLoaded({
      key: keyUnsupported,
      executorId: 'dev-old',
      threadId: 'dev-old::s-2',
      turnsSettled: 1,
      liveRouteSeq: 0,
      fetch: () => callRealRoute('dev-old::s-2'),
    });
    await flushAsync();
    expect(invoke).toHaveBeenCalledTimes(5);
    expect(peekCachedClaudeSessionRoute(keyUnsupported)?.route).toBe('subscription');
    expect(peekCachedClaudeSessionRoute(keyUnsupported)?.stale).toBe(false);
  });

  it('supersedes conflicting in-flight model context-limit requests when returning to a fresh cached refreshKey', async () => {
    const key = buildModelContextLimitCacheKey({
      accountScope: 'cn:sup',
      executorId: 'dev-sup',
      threadId: 'dev-sup::sess-sup',
      sessionId: 'sess-sup',
      harness: 'codex',
      providerId: 'codex',
      modelId: 'gpt-5',
    });
    const listener = vi.fn();
    const unsub = subscribeModelContextLimitKey(key, listener);

    ensureModelContextLimitLoaded({
      key,
      executorId: 'dev-sup',
      refreshKey: 'turn-A',
      fetch: async () => ({ limit: 200_000, compactionPct: 90 }),
    });
    await flushAsync();
    expect(peekCachedModelContextLimit(key)?.limit).toBe(200_000);
    expect(listener).toHaveBeenCalledTimes(1);

    let resolveB!: (value: { limit: number; compactionPct: number }) => void;
    ensureModelContextLimitLoaded({
      key,
      executorId: 'dev-sup',
      refreshKey: 'turn-B',
      fetch: () =>
        new Promise((resolve) => {
          resolveB = resolve;
        }),
    });

    ensureModelContextLimitLoaded({
      key,
      executorId: 'dev-sup',
      refreshKey: 'turn-A',
      fetch: async () => ({ limit: 999_999, compactionPct: 50 }),
    });

    resolveB({ limit: 400_000, compactionPct: 75 });
    await flushAsync();

    expect(peekCachedModelContextLimit(key)?.limit).toBe(200_000);
    expect(listener).toHaveBeenCalledTimes(1);
    unsub();
  });

  it('drops the placeholder compaction percent of a model nobody customised', async () => {
    const invoke = vi.fn();
    const endpoint = createEndpointInvoker(
      'getModelContextLimit',
      HOST_ENDPOINTS.getModelContextLimit,
      { invoke: 1000 } as unknown as EndpointTimeoutTable,
    );
    const host = {
      controller: { ensureLink: async () => undefined, invoke },
      runOrProxy: <T,>(_method: string, _args: readonly unknown[], localFn: () => Promise<T>) => localFn(),
    } as unknown as EndpointHost;
    const read = async (raw: Record<string, unknown>) => {
      invoke.mockResolvedValueOnce(raw);
      return endpoint(host, 'dev-1', { providerId: 'anthropic', agent: 'claude-code', modelId: 'opus' });
    };
    expect(await read({ limit: 200_000, compaction: { pct: 90, isCustomized: false } })).toEqual({
      limit: 200_000,
      compactionPct: null,
    });
    expect(await read({ compaction: { pct: 80, isCustomized: true } })).toMatchObject({ compactionPct: 80 });
    expect(await read({ compaction: { pct: 90 } })).toMatchObject({ compactionPct: 90 });
    const codexContext = { contextWindow: 272_000, usableContextWindow: 258_400, autoCompactTokenLimit: 244_800 };
    expect(await read({ compaction: { pct: 90, isCustomized: false }, codexContext })).toEqual({
      limit: null,
      compactionPct: null,
      codexContext,
    });
  });
});
