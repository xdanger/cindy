import { describe, expect, it } from 'vitest';
import { emptyRateHistory } from '@cindy/maker-shared/usage-format';
import {
  applyLiveGenerationStatus,
  formatLiveTokenCount,
  formatTokenRate,
  liveRateShowable,
  liveStreaming,
  liveTokenCount,
  turnOutputRate,
} from './liveGeneration';
import { recordLiveGeneration } from './useLiveTokenRate';

function measuredSpeed(rate: number, atMs: number, measuredAt: number) {
  return {
    rate,
    average: rate,
    tokens: Math.round((rate * atMs) / 1000),
    elapsedMs: atMs,
    streaming: true,
    measurement: { latest: { kind: 'stream', rate, atMs, measuredAt }, average: rate },
  };
}

describe('applyLiveGenerationStatus', () => {
  it('starts a fresh turn with the status arrival time and no counters', () => {
    const generation = applyLiveGenerationStatus(null, { status: 'Thinking', isRunning: true }, 1_000);
    expect(generation).toEqual({
      startedAt: 1_000,
      receivedAt: 1_000,
      tokenUsage: 0,
      outputTokens: 0,
      generationDurationMs: 0,
      generationReliable: true,
    });
    expect(liveTokenCount(generation)).toBe(0);
  });

  it('keeps the earlier counters when a status carries only some of them', () => {
    const first = applyLiveGenerationStatus(
      null,
      { tokenUsage: 1_200, outputTokens: 300, generationDurationMs: 6_000 },
      1_000,
    );
    const partial = applyLiveGenerationStatus(first, { tokenUsage: 0, status: 'Read running...' }, 2_000);
    expect(partial).toMatchObject({
      startedAt: 1_000,
      receivedAt: 2_000,
      tokenUsage: 1_200,
      outputTokens: 300,
      generationDurationMs: 6_000,
    });
  });

  it('drops the speed snapshot once the host says timing is no longer reliable', () => {
    const measured = applyLiveGenerationStatus(null, { tokenSpeed: measuredSpeed(40, 2_000, 900) }, 1_000);
    expect(measured.tokenSpeed?.measurement?.latest?.rate).toBe(40);
    const kept = applyLiveGenerationStatus(measured, { tokenUsage: 10 }, 1_500);
    expect(kept.tokenSpeed?.measurement?.latest?.rate).toBe(40);
    const unreliable = applyLiveGenerationStatus(kept, { generationReliable: false }, 2_000);
    expect(unreliable.tokenSpeed).toBeUndefined();
    expect(unreliable.generationReliable).toBe(false);
  });

  it('ignores malformed counters and speed snapshots', () => {
    const generation = applyLiveGenerationStatus(
      null,
      { tokenUsage: -3, outputTokens: Number.NaN, generationDurationMs: '9', tokenSpeed: { rate: 'fast' } },
      1_000,
    );
    expect(generation.tokenUsage).toBe(0);
    expect(generation.outputTokens).toBe(0);
    expect(generation.generationDurationMs).toBe(0);
    expect(generation.tokenSpeed).toBeUndefined();
  });

  it('counts streamed output when the turn total is not reported yet', () => {
    const generation = applyLiveGenerationStatus(null, { tokenSpeed: measuredSpeed(30, 2_000, 900) }, 1_000);
    expect(liveTokenCount(generation)).toBe(60);
    expect(liveRateShowable(generation)).toBe(true);
  });
});

describe('liveStreaming', () => {
  const speed = (streaming: boolean) => ({ rate: 40, average: 40, tokens: 120, elapsedMs: 3_000, streaming });

  it('assumes tokens are streaming when the host says nothing about it', () => {
    expect(liveStreaming(applyLiveGenerationStatus(null, { tokenUsage: 100 }))).toBe(true);
  });

  it('follows the generation flag of a host that reports counters only', () => {
    const generating = applyLiveGenerationStatus(null, { tokenUsage: 100, generationActive: true });
    expect(liveStreaming(generating)).toBe(true);
    const runningATool = applyLiveGenerationStatus(generating, { generationActive: false });
    expect(liveStreaming(runningATool)).toBe(false);
    expect(liveStreaming(applyLiveGenerationStatus(runningATool, { tokenUsage: 140 }))).toBe(false);
  });

  it('trusts a speed snapshot over the generation flag sent with it', () => {
    const generation = applyLiveGenerationStatus(null, { generationActive: true, tokenSpeed: speed(false) });
    expect(liveStreaming(generation)).toBe(false);
  });

  it('reads the speed snapshot of a generation that never had its activity resolved', () => {
    const { streaming: _unresolved, ...fromAnOlderTab } = applyLiveGenerationStatus(null, { tokenSpeed: speed(false) });
    expect(liveStreaming(fromAnOlderTab)).toBe(false);
  });

  it('lets a later status without a speed snapshot stop a stream the last snapshot left running', () => {
    const streaming = applyLiveGenerationStatus(null, { tokenSpeed: speed(true) });
    expect(liveStreaming(streaming)).toBe(true);
    const runningATool = applyLiveGenerationStatus(streaming, { generationActive: false });
    expect(runningATool.tokenSpeed?.rate).toBe(40);
    expect(liveStreaming(runningATool)).toBe(false);
  });
});

describe('recordLiveGeneration', () => {
  it('reads the host-measured rate for the current turn', () => {
    const generation = applyLiveGenerationStatus(null, { tokenSpeed: measuredSpeed(42, 3_000, 4_000) }, 4_000);
    const history = recordLiveGeneration(emptyRateHistory(null), generation, false, 4_000);
    expect(history.latestRate).toBe(42);
    expect(history.startedAt).toBe(4_000);
  });

  it('derives a rate from counters when the host sends no speed snapshot', () => {
    const first = applyLiveGenerationStatus(null, { outputTokens: 100, generationDurationMs: 2_000 }, 1_000);
    const second = applyLiveGenerationStatus(first, { outputTokens: 300, generationDurationMs: 6_000 }, 5_000);
    let history = recordLiveGeneration(emptyRateHistory(null), first, false, 1_000);
    expect(history.latestRate).toBeNull();
    history = recordLiveGeneration(history, second, false, 5_000);
    expect(history.latestRate).toBe(50);
  });

  it('ages an unmeasured speed from when it arrived, not when it is redrawn', () => {
    const generation = applyLiveGenerationStatus(
      null,
      { tokenSpeed: { rate: 30, average: 30, tokens: 90, elapsedMs: 3_000, streaming: true } },
      1_000,
    );
    const later = applyLiveGenerationStatus(generation, { tokenUsage: 500 }, 50_000);
    let history = recordLiveGeneration(emptyRateHistory(null), generation, false);
    history = recordLiveGeneration(history, later, false);
    history = recordLiveGeneration(history, { ...later }, false);
    expect(history.latestRate).toBe(30);
    expect(history.latestSampleAt).toBe(1_000);
  });

  it('withholds the rate while the turn is recovering and after it ends', () => {
    const generation = applyLiveGenerationStatus(null, { tokenSpeed: measuredSpeed(42, 3_000, 4_000) }, 4_000);
    const measured = recordLiveGeneration(emptyRateHistory(null), generation, false, 4_000);
    expect(recordLiveGeneration(measured, generation, true, 4_500).latestRate).toBeNull();
    expect(recordLiveGeneration(measured, null, false, 4_500).latestRate).toBeNull();
  });

  it('starts over when a newer turn supersedes the measured one', () => {
    const older = applyLiveGenerationStatus(null, { tokenSpeed: measuredSpeed(42, 3_000, 4_000) }, 4_000);
    const measured = recordLiveGeneration(emptyRateHistory(null), older, false, 4_000);
    const newer = applyLiveGenerationStatus(null, { outputTokens: 10, generationDurationMs: 500 }, 9_000);
    const next = recordLiveGeneration(measured, newer, false, 9_000);
    expect(next.startedAt).toBe(9_000);
    expect(next.latestRate).toBeNull();
  });
});

describe('rate formatting', () => {
  it('formats rates like desktop and mobile', () => {
    expect(formatTokenRate(null)).toBeNull();
    expect(formatTokenRate(-1)).toBeNull();
    expect(formatTokenRate(0)).toBe('0');
    expect(formatTokenRate(0.05)).toBe('<0.1');
    expect(formatTokenRate(42)).toBe('42');
    expect(formatTokenRate(42.46)).toBe('42.5');
    expect(formatTokenRate(123.4)).toBe('123');
  });

  it('formats token counts compactly', () => {
    expect(formatLiveTokenCount(999)).toBe('999');
    expect(formatLiveTokenCount(12_345)).toBe('12.3k');
    expect(formatLiveTokenCount(2_400_000)).toBe('2.4M');
    expect(formatLiveTokenCount(999_999)).toBe('1.0M');
  });

  it('summarises a finished turn speed over the shorter of generation and turn time', () => {
    expect(turnOutputRate({ outputTokens: 600, durationMs: 15_000 })).toBe('40');
    expect(turnOutputRate({ outputTokens: 600, durationMs: 15_000, turnDurationMs: 12_000 })).toBe('50');
    expect(turnOutputRate({ outputTokens: 600 })).toBeNull();
    expect(turnOutputRate({ outputTokens: 0, durationMs: 1_000 })).toBeNull();
    expect(turnOutputRate(undefined)).toBeNull();
  });
});
