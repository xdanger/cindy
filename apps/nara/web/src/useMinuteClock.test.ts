import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMinuteClock } from './useMinuteClock';

describe('createMinuteClock', () => {
  let nowMs = 0;
  let hidden = false;
  const win = new EventTarget() as unknown as Window;
  const doc = Object.defineProperty(new EventTarget(), 'hidden', {
    get: () => hidden,
  }) as unknown as Document;

  beforeEach(() => {
    vi.useFakeTimers();
    nowMs = 1_000_000;
    hidden = false;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('re-reads the device time as soon as the page returns from the background', () => {
    const clock = createMinuteClock({ now: () => nowMs, win, doc });
    const listener = vi.fn();
    const unsubscribe = clock.subscribe(listener);

    hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    nowMs += 3 * 60 * 60_000;
    vi.advanceTimersByTime(3 * 60 * 60_000);
    expect(listener).not.toHaveBeenCalled();

    hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(clock.getSnapshot()).toBe(nowMs);
    expect(listener).toHaveBeenCalledTimes(1);

    nowMs += 60_000;
    win.dispatchEvent(new Event('pageshow'));
    expect(clock.getSnapshot()).toBe(nowMs);
    unsubscribe();
  });

  it('ticks once a minute while visible and stops after the last subscriber leaves', () => {
    const clock = createMinuteClock({ now: () => nowMs, win, doc });
    const listener = vi.fn();
    const unsubscribe = clock.subscribe(listener);

    nowMs += 60_000;
    vi.advanceTimersByTime(60_000);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });
});
