export interface ParseRetryAfterOptions {
  nowMs?: number;
  minMs?: number;
  maxMs?: number;
  roundUpSeconds?: boolean;
  allowZeroSeconds?: boolean;
  integerSecondsOnly?: boolean;
  ignorePastDate?: boolean;
}

export function openBroadcastChannel<T>(
  name: string,
  onMessage: (data: T) => void,
): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  try {
    const channel = new BroadcastChannel(name);
    channel.onmessage = (event: MessageEvent<T>) => {
      onMessage(event.data);
    };
    return channel;
  } catch {
    return null;
  }
}

function clampDurationMs(value: number, minMs?: number, maxMs?: number): number {
  const floored = minMs !== undefined ? Math.max(minMs, value) : value;
  return maxMs !== undefined ? Math.min(maxMs, floored) : floored;
}

export function parseRetryAfterMs(
  header: string | null,
  options: ParseRetryAfterOptions = {},
): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  const {
    nowMs = Date.now(),
    minMs,
    maxMs,
    roundUpSeconds = false,
    allowZeroSeconds = false,
    integerSecondsOnly = false,
    ignorePastDate = false,
  } = options;
  if (!integerSecondsOnly || /^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    const validSeconds = allowZeroSeconds ? seconds >= 0 : seconds > 0;
    if (Number.isFinite(seconds) && validSeconds) {
      const delayMs = roundUpSeconds ? Math.ceil(seconds * 1000) : seconds * 1000;
      return clampDurationMs(delayMs, minMs, maxMs);
    }
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) return null;
  const deltaMs = dateMs - nowMs;
  if (ignorePastDate && deltaMs <= 0) return null;
  return clampDurationMs(Math.max(0, deltaMs), minMs, maxMs);
}

function defaultAbortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

export function raceWithAbort<T>(
  work: Promise<T>,
  signal?: AbortSignal,
  createAbortError: (signal: AbortSignal) => unknown = defaultAbortError,
): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export function isDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

export function isDocumentStrictlyVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}
