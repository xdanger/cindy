import {
  formatCompactTokens,
  receiveTokenSpeedSnapshot,
  type TokenSpeedSnapshot,
} from '@cindy/maker-shared/usage-format';

export interface LiveGeneration {
  startedAt: number;
  receivedAt: number;
  speedReceivedAt?: number;
  tokenUsage: number;
  outputTokens: number;
  generationDurationMs: number;
  generationReliable: boolean;
  streaming?: boolean;
  tokenSpeed?: TokenSpeedSnapshot;
}

function readCount(data: Record<string, unknown>, key: string): number | null {
  const value = data[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function applyLiveGenerationStatus(
  current: LiveGeneration | null,
  data: Record<string, unknown>,
  now = Date.now(),
): LiveGeneration {
  const base: LiveGeneration = current ?? {
    startedAt: now,
    receivedAt: now,
    tokenUsage: 0,
    outputTokens: 0,
    generationDurationMs: 0,
    generationReliable: true,
  };
  const tokenUsage = readCount(data, 'tokenUsage');
  const outputTokens = readCount(data, 'outputTokens');
  const generationDurationMs = readCount(data, 'generationDurationMs');
  const receivedSpeed = receiveTokenSpeedSnapshot(data.tokenSpeed, current?.tokenSpeed, now);
  const tokenSpeed = receivedSpeed ?? (data.generationReliable === false ? undefined : base.tokenSpeed);
  const speedReceivedAt = receivedSpeed ? now : base.speedReceivedAt;
  const streaming = receivedSpeed
    ? receivedSpeed.streaming
    : typeof data.generationActive === 'boolean'
      ? data.generationActive
      : base.streaming;
  return {
    startedAt: base.startedAt,
    receivedAt: now,
    tokenUsage: tokenUsage !== null && tokenUsage > 0 ? tokenUsage : base.tokenUsage,
    outputTokens: outputTokens ?? base.outputTokens,
    generationDurationMs: generationDurationMs ?? base.generationDurationMs,
    generationReliable:
      typeof data.generationReliable === 'boolean' ? data.generationReliable : base.generationReliable,
    ...(streaming !== undefined ? { streaming } : {}),
    ...(tokenSpeed ? { tokenSpeed } : {}),
    ...(tokenSpeed && speedReceivedAt !== undefined ? { speedReceivedAt } : {}),
  };
}

function sameSpeedReading(
  a: NonNullable<TokenSpeedSnapshot['measurement']>['latest'],
  b: NonNullable<TokenSpeedSnapshot['measurement']>['latest'],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.kind === b.kind &&
    a.rate === b.rate &&
    a.atMs === b.atMs &&
    a.measuredAt === b.measuredAt
  );
}

function sameGenerationTrace(
  a: TokenSpeedSnapshot['trace'],
  b: TokenSpeedSnapshot['trace'],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.durationMs !== b.durationMs ||
    a.requests !== b.requests ||
    a.reportedOutputTokens !== b.reportedOutputTokens ||
    a.reportedThinkingTokens !== b.reportedThinkingTokens ||
    a.speed.length !== b.speed.length ||
    a.marks.length !== b.marks.length ||
    (a.requestRateTimes?.length ?? 0) !== (b.requestRateTimes?.length ?? 0)
  ) {
    return false;
  }
  for (let i = 0; i < a.speed.length; i += 1) {
    if (a.speed[i]![0] !== b.speed[i]![0] || a.speed[i]![1] !== b.speed[i]![1]) return false;
  }
  for (let i = 0; i < a.marks.length; i += 1) {
    if (
      a.marks[i]![0] !== b.marks[i]![0] ||
      a.marks[i]![1] !== b.marks[i]![1] ||
      a.marks[i]![2] !== b.marks[i]![2]
    ) {
      return false;
    }
  }
  const rtA = a.requestRateTimes;
  const rtB = b.requestRateTimes;
  if (rtA && rtB) {
    for (let i = 0; i < rtA.length; i += 1) {
      if (rtA[i] !== rtB[i]) return false;
    }
  }
  return true;
}

function sameTokenSpeedSnapshot(
  a: TokenSpeedSnapshot | undefined,
  b: TokenSpeedSnapshot | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.localSampleAt !== b.localSampleAt ||
    a.rate !== b.rate ||
    a.average !== b.average ||
    a.tokens !== b.tokens ||
    a.elapsedMs !== b.elapsedMs ||
    a.streaming !== b.streaming ||
    a.peak !== b.peak ||
    a.totalOutputTokens !== b.totalOutputTokens
  ) {
    return false;
  }
  if (a.measurement !== b.measurement) {
    if (!a.measurement || !b.measurement) return false;
    if (
      a.measurement.average !== b.measurement.average ||
      a.measurement.sampleAgeMs !== b.measurement.sampleAgeMs ||
      !sameSpeedReading(a.measurement.latest, b.measurement.latest)
    ) {
      return false;
    }
  }
  if (a.request !== b.request) {
    if (!a.request || !b.request) return false;
    if (
      a.request.index !== b.request.index ||
      a.request.atMs !== b.request.atMs ||
      a.request.thinkingTokens !== b.request.thinkingTokens ||
      a.request.outputTokens !== b.request.outputTokens
    ) {
      return false;
    }
  }
  return sameGenerationTrace(a.trace, b.trace);
}

export function sameLiveGeneration(
  a: LiveGeneration | null | undefined,
  b: LiveGeneration | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  return (
    a.startedAt === b.startedAt &&
    a.receivedAt === b.receivedAt &&
    a.speedReceivedAt === b.speedReceivedAt &&
    a.tokenUsage === b.tokenUsage &&
    a.outputTokens === b.outputTokens &&
    a.generationDurationMs === b.generationDurationMs &&
    a.generationReliable === b.generationReliable &&
    a.streaming === b.streaming &&
    sameTokenSpeedSnapshot(a.tokenSpeed, b.tokenSpeed)
  );
}

export function liveRateInputs(generation: LiveGeneration): {
  outputTokens: number;
  generationDurationMs: number;
  generationReliable: boolean;
} {
  return {
    outputTokens: generation.tokenSpeed?.tokens ?? generation.outputTokens,
    generationDurationMs: generation.tokenSpeed?.elapsedMs ?? generation.generationDurationMs,
    generationReliable: generation.tokenSpeed ? true : generation.generationReliable,
  };
}

export function liveTokenCount(generation: LiveGeneration): number {
  if (generation.tokenUsage > 0) return generation.tokenUsage;
  const output = liveRateInputs(generation).outputTokens;
  return generation.tokenSpeed?.streaming && output > 0 ? output : 0;
}

export function liveRateShowable(generation: LiveGeneration): boolean {
  const speed = generation.tokenSpeed;
  return !speed || Boolean(speed.measurement) || (speed.streaming && speed.rate > 0);
}

export function liveStreaming(generation: LiveGeneration): boolean {
  return generation.streaming ?? generation.tokenSpeed?.streaming ?? true;
}

export function formatTokenRate(rate: number | null): string | null {
  if (rate === null || !Number.isFinite(rate) || rate < 0) return null;
  if (rate === 0) return '0';
  if (rate < 0.1) return '<0.1';
  return rate >= 100 ? rate.toFixed(0) : rate.toFixed(1).replace(/\.0$/, '');
}

export function formatLiveTokenCount(tokens: number): string {
  return formatCompactTokens(Math.max(0, Math.round(tokens)));
}

export function turnOutputRate(details: Record<string, unknown> | undefined): string | null {
  if (!details) return null;
  const outputTokens = details.outputTokens;
  const durationMs = details.durationMs;
  const turnDurationMs = details.turnDurationMs;
  if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens) || outputTokens <= 0) return null;
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) return null;
  const window =
    typeof turnDurationMs === 'number' && Number.isFinite(turnDurationMs) && turnDurationMs > 0
      ? Math.min(durationMs, turnDurationMs)
      : durationMs;
  const rate = (outputTokens * 1000) / window;
  return rate > 0 ? formatTokenRate(rate) : null;
}
