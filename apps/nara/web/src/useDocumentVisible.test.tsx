// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  msUntilNextSecondBoundary,
  useDocumentVisible,
  useVisibleClock,
  useVisibleSecondCountdown,
} from './useDocumentVisible';

function setDocumentVisibility(state: DocumentVisibilityState): () => void {
  const prevVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  const prevHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
  act(() => {
    Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
    Object.defineProperty(document, 'hidden', { value: state === 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  return () => {
    act(() => {
      if (prevVis) Object.defineProperty(document, 'visibilityState', prevVis);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      if (prevHidden) Object.defineProperty(document, 'hidden', prevHidden);
      else delete (document as { hidden?: unknown }).hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
  };
}

describe('useDocumentVisible and visible timer hooks', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('computes exact delays to the next second boundary', () => {
    expect(msUntilNextSecondBoundary(3000)).toBe(1000);
    expect(msUntilNextSecondBoundary(3400)).toBe(400);
    expect(msUntilNextSecondBoundary(1)).toBe(1);
    expect(msUntilNextSecondBoundary(0.2)).toBe(1);
  });

  it('tracks document visibility transitions via visibilitychange', () => {
    const seen: boolean[] = [];
    function Probe() {
      const visible = useDocumentVisible();
      seen.push(visible);
      return <span>{String(visible)}</span>;
    }

    act(() => root.render(<Probe />));
    expect(container.textContent).toBe('true');

    const restoreHidden = setDocumentVisibility('hidden');
    try {
      expect(container.textContent).toBe('false');
      setDocumentVisibility('visible');
      expect(container.textContent).toBe('true');
    } finally {
      restoreHidden();
    }
    expect(seen).toContain(false);
    expect(seen.at(-1)).toBe(true);
  });

  it('pauses useVisibleClock while hidden and refreshes immediately on visibility return', () => {
    const start = new Date('2026-12-12T00:00:00.000Z').getTime();
    vi.setSystemTime(start);
    const renders: number[] = [];

    function ClockProbe({ enabled = true }: { enabled?: boolean }) {
      const now = useVisibleClock(1000, enabled);
      renders.push(now);
      return <span>{now - start}</span>;
    }

    act(() => root.render(<ClockProbe />));
    expect(container.textContent).toBe('0');
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(container.textContent).toBe('2000');

    const restore = setDocumentVisibility('hidden');
    try {
      expect(vi.getTimerCount()).toBe(0);
      const countBeforeHiddenAdvance = renders.length;
      act(() => {
        vi.advanceTimersByTime(15_000);
      });
      expect(renders.length).toBe(countBeforeHiddenAdvance);
      expect(container.textContent).toBe('2000');

      setDocumentVisibility('visible');
      expect(container.textContent).toBe('17000');
      expect(vi.getTimerCount()).toBe(1);

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(container.textContent).toBe('18000');
    } finally {
      restore();
    }
  });

  it('aligns useVisibleSecondCountdown to second boundaries, pauses while hidden, and stops at expiry', () => {
    const start = new Date('2026-12-12T00:00:00.000Z').getTime();
    vi.setSystemTime(start);
    const deadline = start + 3400;
    const secondsSeen: number[] = [];

    function CountdownProbe() {
      const now = useVisibleSecondCountdown(deadline);
      const seconds = Math.max(0, Math.ceil((deadline - now) / 1000));
      secondsSeen.push(seconds);
      return <span>{seconds}</span>;
    }

    act(() => root.render(<CountdownProbe />));
    expect(container.textContent).toBe('4');

    act(() => {
      vi.advanceTimersByTime(399);
    });
    expect(container.textContent).toBe('4');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(container.textContent).toBe('3');

    const restore = setDocumentVisibility('hidden');
    try {
      expect(vi.getTimerCount()).toBe(0);
      const lenWhileHidden = secondsSeen.length;
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(secondsSeen.length).toBe(lenWhileHidden);
      expect(container.textContent).toBe('3');

      setDocumentVisibility('visible');
      expect(container.textContent).toBe('0');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      restore();
    }
  });
});
