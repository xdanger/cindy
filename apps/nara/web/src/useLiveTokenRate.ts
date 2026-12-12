import { useEffect, useRef, useState } from 'react';
import {
  emptyRateHistory,
  loadCachedRateHistory,
  recordRunningTokenRate,
  recordTokenSpeed,
  saveCachedRateHistory,
  RATE_SAMPLE_FRESH_MS,
  type RateHistory,
} from '@cindy/maker-shared/usage-format';
import {
  liveRateInputs,
  liveRateShowable,
  liveStreaming,
  liveTokenCount,
  type LiveGeneration,
} from './liveGeneration';

export interface LiveTokenRate {
  tokens: number;
  rate: number | null;
  recentRates: number[];
  streaming: boolean;
}

function seedHistory(sessionKey: string | null, startedAt: number | null): RateHistory {
  const cached = sessionKey ? loadCachedRateHistory(sessionKey) : null;
  if (!cached) return emptyRateHistory(startedAt);
  return startedAt !== null ? cached : { ...cached, baseline: null, lastReport: null, latestRate: null };
}

export function recordLiveGeneration(
  history: RateHistory,
  generation: LiveGeneration | null,
  paused: boolean,
  now = (generation?.tokenSpeed ? generation.speedReceivedAt : generation?.receivedAt) ?? Date.now(),
): RateHistory {
  const startedAt = generation?.startedAt ?? null;
  const inputs = generation
    ? liveRateInputs(generation)
    : { outputTokens: 0, generationDurationMs: 0, generationReliable: false };
  const reliable = inputs.generationReliable && !paused;
  return generation?.tokenSpeed && reliable
    ? recordTokenSpeed(history, { startedAt, speed: generation.tokenSpeed, now })
    : recordRunningTokenRate(history, { startedAt, ...inputs, generationReliable: reliable, now });
}

export function useLiveTokenRate(
  sessionKey: string | null,
  generation: LiveGeneration | null,
  paused: boolean,
  opts?: { visible?: boolean; persist?: boolean },
): LiveTokenRate {
  const visible = opts?.visible !== false;
  const persist = opts?.persist !== false;
  const startedAt = generation?.startedAt ?? null;
  const [history, setHistory] = useState<RateHistory>(() => seedHistory(sessionKey, startedAt));
  const loadedSessionKey = useRef(sessionKey);
  const wasHiddenRef = useRef(!visible);
  useEffect(() => {
    if (!visible) {
      wasHiddenRef.current = true;
      if (!paused) return;
      setHistory((previous) => {
        const switched = loadedSessionKey.current !== sessionKey;
        loadedSessionKey.current = sessionKey;
        const base = switched ? seedHistory(sessionKey, null) : previous;
        return recordLiveGeneration(base, null, true);
      });
      return;
    }
    const resumedFromHidden = wasHiddenRef.current;
    wasHiddenRef.current = false;
    setHistory((previous) => {
      const switched = loadedSessionKey.current !== sessionKey;
      loadedSessionKey.current = sessionKey;
      let base = switched ? seedHistory(sessionKey, startedAt) : previous;
      const resumedUnchangedFresh =
        resumedFromHidden &&
        !generation?.tokenSpeed &&
        generation !== null &&
        !paused &&
        base.startedAt === startedAt &&
        base.lastReport !== null &&
        base.lastReport.outputTokens === generation.outputTokens &&
        base.lastReport.durationMs === generation.generationDurationMs &&
        base.latestSampleAt !== undefined &&
        Date.now() - base.latestSampleAt < RATE_SAMPLE_FRESH_MS;
      if (resumedFromHidden && !generation?.tokenSpeed && !resumedUnchangedFresh) {
        base = recordLiveGeneration(base, null, true);
      }
      return recordLiveGeneration(base, generation, paused);
    });
  }, [sessionKey, generation, paused, startedAt, visible]);
  useEffect(() => {
    if (persist && sessionKey) saveCachedRateHistory(sessionKey, history);
  }, [persist, sessionKey, history]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!visible) return;
    const sampledAt = history.latestSampleAt;
    if (sampledAt === undefined || history.latestRate === null) return;
    const nowMs = Date.now();
    setNow(nowMs);
    const remainingMs = sampledAt + RATE_SAMPLE_FRESH_MS - nowMs;
    if (remainingMs <= 0) return;
    const timer = window.setTimeout(() => setNow(Date.now()), remainingMs);
    return () => window.clearTimeout(timer);
  }, [history.latestSampleAt, history.latestRate, visible]);
  if (!generation) return { tokens: 0, rate: null, recentRates: [], streaming: false };
  const sameTurn = history.startedAt === startedAt;
  const fresh =
    sameTurn &&
    history.latestRate !== null &&
    history.latestSampleAt !== undefined &&
    Math.max(now, Date.now()) - history.latestSampleAt < RATE_SAMPLE_FRESH_MS;
  const rate = fresh && !paused && liveRateShowable(generation) ? history.latestRate : null;
  return {
    tokens: liveTokenCount(generation),
    rate,
    recentRates: rate !== null ? history.samples.map((sample) => sample.rate) : [],
    streaming: rate !== null && liveStreaming(generation),
  };
}
