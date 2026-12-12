// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
import {
  collectVisibleTokenStats,
  localizeCompactError,
  readCollapsedSidebarSections,
  resolveAutoCompactThresholdPct,
  resolveCompactChannel,
  resolveContextLevel,
  resolveContextPercent,
  resolveDisplaySessionAmounts,
  resolveEffectiveContextWindow,
  resolveRightSidebarAttention,
  RIGHT_SIDEBAR_COLLAPSED_STORAGE_KEY,
  shouldProbeClaudeSessionRoute,
  writeCollapsedSidebarSections,
} from './threadSidebarUsage';
import { translate, type MessageKey } from './i18n';
import type { RawMessage } from './types';

describe('threadSidebarUsage', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('collects visible token stats without double counting userTurnUsageDetails and skips synthetic cards for mismatch', () => {
    const messages: RawMessage[] = [
      { id: 'u1', role: 'user', content: 'hi' },
      {
        id: 'a1',
        role: 'assistant',
        content: 'first',
        agentMeta: {
          turnUsageDetails: {
            inputTokens: 1000,
            outputTokens: 200,
            cacheReadTokens: 3000,
            cacheCreateTokens: 1000,
            totalTokens: 5200,
            estimatedAmounts: [
              { amount: 1.5, currency: 'CNY', kind: 'value-estimate', approximate: true },
            ],
          },
          userTurnUsageDetails: {
            inputTokens: 99999,
            outputTokens: 99999,
            totalTokens: 199998,
          },
          turnCost: { amount: 0.25, currency: 'USD', kind: 'actual-cost', approximate: false },
          modelMismatch: { selected: 'claude-opus-5', actual: 'claude-sonnet-4-5' },
        },
      },
      {
        id: 'a2',
        role: 'assistant',
        content: '',
        agentMeta: { modelChange: { fromModel: 'a', toModel: 'b', modelOnly: true } },
      },
      {
        id: 'a3',
        role: 'assistant',
        content: '',
        agentMeta: { compactBoundary: { trigger: 'manual', preTokens: 10000, postTokens: 2000 } },
      },
    ];

    const stats = collectVisibleTokenStats(messages);
    expect(stats.inputTokens).toBe(1000);
    expect(stats.outputTokens).toBe(200);
    expect(stats.cacheReadTokens).toBe(3000);
    expect(stats.cacheCreateTokens).toBe(1000);
    expect(stats.totalTokens).toBe(5200);
    expect(stats.cacheHitRate).toBeCloseTo(0.6);
    expect(stats.localActualAmounts).toEqual([
      { amount: 0.25, currency: 'USD', kind: 'actual-cost', approximate: false },
    ]);
    expect(stats.localEstimatedAmounts).toEqual([
      { amount: 1.5, currency: 'CNY', kind: 'value-estimate', approximate: true },
    ]);
    expect(stats.hasUnmaterializedWork).toBe(false);
    expect(
      collectVisibleTokenStats([
        ...messages,
        { id: 'hw1', role: 'nara_history_work', content: { kind: 'history_work' } },
      ]).hasUnmaterializedWork,
    ).toBe(true);
    expect(stats.modelMismatch).toEqual({
      selected: 'claude-opus-5',
      actual: 'claude-sonnet-4-5',
    });

    const cleared = collectVisibleTokenStats([
      ...messages,
      { id: 'a4', role: 'assistant', content: 'ok now' },
    ]);
    expect(cleared.modelMismatch).toBeNull();
  });

  it('resolves manual compact channel per harness and capability', () => {
    expect(
      resolveCompactChannel(
        { status: 'active', agentKind: 'claude-code', workingDir: '/w' },
        undefined,
        false,
      ),
    ).toBe('claude-input');
    expect(
      resolveCompactChannel(
        { status: 'active', agentKind: 'claude-code', workingDir: '' },
        undefined,
        false,
      ),
    ).toBeNull();
    expect(
      resolveCompactChannel(
        { status: 'active', agentKind: 'codex', workingDir: '/w' },
        { codex: { manualCompact: true } },
        false,
      ),
    ).toBe('compact-session');
    expect(
      resolveCompactChannel(
        { status: 'active', agentKind: 'codex', workingDir: '/w' },
        { codex: { manualCompact: false } },
        false,
      ),
    ).toBeNull();
    expect(
      resolveCompactChannel(
        { status: 'active', agentKind: 'pi', workingDir: '/w', remoteHostId: 'ssh-1' },
        { pi: { manualCompact: true } },
        false,
      ),
    ).toBeNull();
    expect(
      resolveCompactChannel(
        { status: 'active', agentKind: 'acp', workingDir: '/w' },
        undefined,
        false,
      ),
    ).toBe('compact-session');
    expect(
      resolveCompactChannel(
        { status: 'archived', agentKind: 'claude-code', workingDir: '/w' },
        undefined,
        false,
      ),
    ).toBeNull();
    expect(
      resolveCompactChannel(
        { status: 'active', agentKind: 'claude-code', workingDir: '/w' },
        undefined,
        true,
      ),
    ).toBeNull();
  });

  it('resolves context window, auto-compact threshold, occupancy level, and attention priority', () => {
    const codexWin = resolveEffectiveContextWindow({
      harness: 'codex',
      sessionWindow: 128_000,
      catalogWindow: 200_000,
      codexContext: {
        contextWindow: 272_000,
        usableContextWindow: 258_000,
        autoCompactTokenLimit: 244_800,
      },
    });
    expect(codexWin).toBe(272_000);
    expect(
      resolveAutoCompactThresholdPct({
        harness: 'codex',
        contextWindow: codexWin,
        modelContextLimit: {
          limit: 272_000,
          compactionPct: 85,
          codexContext: {
            contextWindow: 272_000,
            usableContextWindow: 258_000,
            autoCompactTokenLimit: 244_800,
          },
        },
      }),
    ).toBe(90);

    expect(resolveContextPercent(180_000, 200_000)).toBe(90);
    expect(resolveContextLevel(60, 90)).toBe('normal');
    expect(resolveContextLevel(81, 90)).toBe('warn');
    expect(resolveContextLevel(90, 90)).toBe('critical');

    expect(resolveRightSidebarAttention('bad', 95)).toEqual({ tone: 'bad', kind: 'pr-bad' });
    expect(resolveRightSidebarAttention('running', 95)).toEqual({
      tone: 'running',
      kind: 'pr-running',
    });
    expect(resolveRightSidebarAttention('wait', 95)).toEqual({ tone: 'wait', kind: 'pr-wait' });
    expect(resolveRightSidebarAttention(null, 92)).toEqual({
      tone: 'wait',
      kind: 'context-high',
      contextPercent: 92,
    });
    expect(resolveRightSidebarAttention(null, 89)).toBeNull();
  });

  it('combines recorded paid spend with separate subscription estimates without double counting', () => {
    const local = [{ amount: 0.4, currency: 'USD' as const, kind: 'value-estimate' as const, approximate: true }];
    expect(
      resolveDisplaySessionAmounts({
        sessionUsage: {
          contextTokens: 0,
          contextWindow: 0,
          totalTokenUsage: 0,
          totalMoney: { amount: 1.2, currency: 'USD', kind: 'actual-cost', approximate: false },
          totalCostUsd: 1.2,
          compacting: false,
        },
        estimatedValue: {
          totalValueMoney: { amount: 0.9, currency: 'USD', kind: 'value-estimate', approximate: true },
          totalValueAmounts: [],
          totalValueUsd: 0.9,
          costBreakdown: [],
        },
        localEstimatedAmounts: local,
        localActualAmounts: [
          { amount: 1.2, currency: 'USD', kind: 'actual-cost', approximate: false },
        ],
        hasMoreOlder: false,
      }),
    ).toEqual([{ amount: 2.1, currency: 'USD', kind: 'value-estimate', approximate: true }]);

    expect(
      resolveDisplaySessionAmounts({
        sessionUsage: {
          contextTokens: 0,
          contextWindow: 0,
          totalTokenUsage: 0,
          totalMoney: { amount: 1.2, currency: 'USD', kind: 'actual-cost', approximate: false },
          totalCostUsd: 1.2,
          compacting: false,
        },
        estimatedValue: null,
        localEstimatedAmounts: [],
        localActualAmounts: [
          { amount: 1.2, currency: 'USD', kind: 'actual-cost', approximate: false },
        ],
        hasMoreOlder: false,
      }),
    ).toEqual([{ amount: 1.2, currency: 'USD', kind: 'actual-cost', approximate: false }]);

    expect(
      resolveDisplaySessionAmounts({
        sessionUsage: null,
        estimatedValue: null,
        localEstimatedAmounts: local,
        hasMoreOlder: true,
      }),
    ).toEqual([]);

    expect(
      resolveDisplaySessionAmounts({
        sessionUsage: null,
        estimatedValue: null,
        localEstimatedAmounts: local,
        hasMoreOlder: false,
        hasUnmaterializedWork: true,
      }),
    ).toEqual([]);

    expect(
      resolveDisplaySessionAmounts({
        sessionUsage: {
          contextTokens: 0,
          contextWindow: 0,
          totalTokenUsage: 0,
          totalMoney: { amount: 8.5, currency: 'CNY', kind: 'actual-cost', approximate: false },
          totalCostUsd: 0.42,
          totalCostUsdIsApproximate: true,
          compacting: false,
        },
        estimatedValue: null,
        localEstimatedAmounts: [],
        hasMoreOlder: false,
      }),
    ).toEqual([
      { amount: 8.5, currency: 'CNY', kind: 'actual-cost', approximate: false },
      { amount: 0.42, currency: 'USD', kind: 'actual-cost', approximate: true },
    ]);

    expect(
      resolveDisplaySessionAmounts({
        sessionUsage: null,
        estimatedValue: null,
        localEstimatedAmounts: local,
        hasMoreOlder: false,
      }),
    ).toEqual(local);
  });

  it('localizes compact errors instead of leaking raw English host strings', () => {
    const tEn = (key: MessageKey, params?: Record<string, string | number>) =>
      translate('en', key, params);
    expect(localizeCompactError('Cannot compact while the session is busy', tEn, 'en')).toBe(
      tEn('thread.sidebar.usage.compactBusy'),
    );
    expect(
      localizeCompactError('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] sign in', tEn, 'en'),
    ).toBe(tEn('thread.error.subLoginRequired'));
    expect(localizeCompactError('unexpected raw error', tEn, 'en')).toBe(
      tEn('thread.sidebar.usage.compactFailed'),
    );
  });

  it('persists collapsed section ids and ignores unknown values', () => {
    expect([...readCollapsedSidebarSections()]).toEqual([]);
    writeCollapsedSidebarSections(new Set(['usage', 'details']));
    expect([...readCollapsedSidebarSections()]).toEqual(['usage', 'details']);
    localStorage.setItem(RIGHT_SIDEBAR_COLLAPSED_STORAGE_KEY, JSON.stringify(['files', 'bogus']));
    expect([...readCollapsedSidebarSections()]).toEqual(['files']);
    localStorage.setItem(RIGHT_SIDEBAR_COLLAPSED_STORAGE_KEY, '{not-json');
    expect([...readCollapsedSidebarSections()]).toEqual([]);
  });

  it('gates claude session route probing to default claude-code routes', () => {
    expect(
      shouldProbeClaudeSessionRoute({ harness: 'claude-code', providerId: null, modelId: 'claude-opus-5' }),
    ).toBe(true);
    expect(
      shouldProbeClaudeSessionRoute({ harness: 'claude-code', providerId: 'anthropic', modelId: 'claude-opus-5' }),
    ).toBe(true);
    expect(
      shouldProbeClaudeSessionRoute({ harness: 'claude-code', providerId: 'xd', modelId: 'claude-opus-5' }),
    ).toBe(true);
    expect(
      shouldProbeClaudeSessionRoute({ harness: 'claude-code', providerId: 'custom', modelId: 'claude-opus-5' }),
    ).toBe(false);
    expect(
      shouldProbeClaudeSessionRoute({ harness: 'claude-code', providerId: null, modelId: 'chatgpt/gpt-5' }),
    ).toBe(false);
    expect(
      shouldProbeClaudeSessionRoute({ harness: 'codex', providerId: null, modelId: 'gpt-5' }),
    ).toBe(false);
  });
});
