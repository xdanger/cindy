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
