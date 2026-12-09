// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureVisibleTranscriptAnchors,
  clearThreadScrollStore,
  flushThreadScrollStore,
  getThreadScrollSnapshot,
  resolveRestoredScrollTop,
  saveThreadScrollSnapshot,
} from './threadScrollStore';

function mockRect(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    left: 0,
    right: 600,
    width: 600,
    height,
    x: 0,
    y: top,
    toJSON() {},
  } as DOMRect;
}

describe('threadScrollStore', () => {
  beforeEach(() => {
    sessionStorage.clear();
    clearThreadScrollStore();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    sessionStorage.clear();
    clearThreadScrollStore();
  });

  it('returns null for unseen threads and isolates snapshots by accountScope', () => {
    expect(getThreadScrollSnapshot('acct-a', 'dev-1::s-1')).toBeNull();

    saveThreadScrollSnapshot(
      'acct-a',
      'dev-1::s-1',
      { scrollTop: 320, visibleAnchors: [{ key: 'm-5', offsetFromContainerTop: 12 }], savedAt: 100 },
      { immediate: true },
    );

    expect(getThreadScrollSnapshot('acct-a', 'dev-1::s-1')).toEqual({
      scrollTop: 320,
      visibleAnchors: [{ key: 'm-5', offsetFromContainerTop: 12 }],
      savedAt: 100,
    });
    expect(getThreadScrollSnapshot('acct-b', 'dev-1::s-1')).toBeNull();
  });

  it('debounces sessionStorage writes and resets cleanly when sessionStorage is cleared', () => {
    saveThreadScrollSnapshot('acct-a', 'dev-1::s-1', {
      scrollTop: 480,
      visibleAnchors: [],
      savedAt: 1_000,
    });
    expect(sessionStorage.getItem('nara_thread_scroll_v1')).toBeNull();
    expect(getThreadScrollSnapshot('acct-a', 'dev-1::s-1')?.scrollTop).toBe(480);

    vi.advanceTimersByTime(300);
    expect(sessionStorage.getItem('nara_thread_scroll_v1')).toContain('dev-1::s-1');

    sessionStorage.clear();
    expect(getThreadScrollSnapshot('acct-a', 'dev-1::s-1')).toBeNull();
  });

  it('does not resurrect cleared entries when an older debounce timer fires', () => {
    saveThreadScrollSnapshot('acct-a', 'dev-1::s-1', {
      scrollTop: 220,
      visibleAnchors: [],
      savedAt: 500,
    });
    sessionStorage.clear();
    vi.advanceTimersByTime(300);
    expect(sessionStorage.getItem('nara_thread_scroll_v1')).toBeNull();
    expect(getThreadScrollSnapshot('acct-a', 'dev-1::s-1')).toBeNull();
  });

  it('flushes pending debounced snapshots on demand and clears scoped entries', () => {
    saveThreadScrollSnapshot('acct-a', 'dev-1::s-1', {
      scrollTop: 150,
      visibleAnchors: [],
      savedAt: 10,
    });
    saveThreadScrollSnapshot('acct-b', 'dev-1::s-2', {
      scrollTop: 250,
      visibleAnchors: [],
      savedAt: 20,
    });
    flushThreadScrollStore();
    expect(sessionStorage.getItem('nara_thread_scroll_v1')).toContain('dev-1::s-1');

    clearThreadScrollStore('acct-a');
    expect(getThreadScrollSnapshot('acct-a', 'dev-1::s-1')).toBeNull();
    expect(getThreadScrollSnapshot('acct-b', 'dev-1::s-2')?.scrollTop).toBe(250);
  });

  it('evicts the least-recently-used thread beyond capacity', () => {
    for (let i = 0; i < 125; i += 1) {
      saveThreadScrollSnapshot('acct-a', `dev-1::s-${i}`, {
        scrollTop: i * 10,
        visibleAnchors: [],
        savedAt: i,
      });
    }
    expect(getThreadScrollSnapshot('acct-a', 'dev-1::s-0')).toBeNull();
    expect(getThreadScrollSnapshot('acct-a', 'dev-1::s-4')).toBeNull();
    expect(getThreadScrollSnapshot('acct-a', 'dev-1::s-5')?.scrollTop).toBe(50);
    expect(getThreadScrollSnapshot('acct-a', 'dev-1::s-124')?.scrollTop).toBe(1240);
  });

  it('captures visible transcript anchors and resolves exact scrollTop across layout shifts', () => {
    const scroller = document.createElement('div');
    Object.defineProperty(scroller, 'clientHeight', { value: 500, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 2000, configurable: true });
    let scrollTop = 400;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = v;
      },
      configurable: true,
    });
    scroller.getBoundingClientRect = () => mockRect(100, 500);

    let shiftAbove = 0;
    const rows = [
      { key: 'm-1', contentTop: 0, height: 300 },
      { key: 'm-2', contentTop: 300, height: 220 },
      { key: 'm-3', contentTop: 520, height: 260 },
      { key: 'm-4', contentTop: 950, height: 200 },
    ];
    for (const row of rows) {
      const node = document.createElement('div');
      node.dataset.transcriptKey = row.key;
      node.getBoundingClientRect = () =>
        mockRect(100 + row.contentTop + shiftAbove - scrollTop, row.height);
      scroller.appendChild(node);
    }

    const anchors = captureVisibleTranscriptAnchors(scroller);
    expect(anchors).toEqual([
      { key: 'm-2', offsetFromContainerTop: -100 },
      { key: 'm-3', offsetFromContainerTop: 120 },
    ]);

    scrollTop = 0;
    shiftAbove = 280;
    Object.defineProperty(scroller, 'scrollHeight', { value: 2280, configurable: true });
    const restored = resolveRestoredScrollTop(scroller, {
      scrollTop: 400,
      visibleAnchors: anchors,
      savedAt: 1,
    });
    expect(restored).toEqual({ top: 680, matchedAnchor: true });

    const fallback = resolveRestoredScrollTop(scroller, {
      scrollTop: 9999,
      visibleAnchors: [{ key: 'missing-key', offsetFromContainerTop: 0 }],
      savedAt: 1,
    });
    expect(fallback).toEqual({ top: 1780, matchedAnchor: false });
  });

  it('rejects saved negative offsets that fall outside a collapsed fold row', () => {
    const scroller = document.createElement('div');
    Object.defineProperty(scroller, 'clientHeight', { value: 500, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', { value: 0, writable: true, configurable: true });
    scroller.getBoundingClientRect = () => mockRect(0, 500);

    const foldNode = document.createElement('div');
    foldNode.dataset.transcriptKey = 'fold-1';
    foldNode.getBoundingClientRect = () => mockRect(240, 44);
    scroller.appendChild(foldNode);

    const afterNode = document.createElement('div');
    afterNode.dataset.transcriptKey = 'm-after';
    afterNode.getBoundingClientRect = () => mockRect(300, 180);
    scroller.appendChild(afterNode);

    const withSurvivingSibling = resolveRestoredScrollTop(scroller, {
      scrollTop: 1400,
      visibleAnchors: [
        { key: 'fold-1', offsetFromContainerTop: -1200 },
        { key: 'm-after', offsetFromContainerTop: 120 },
      ],
      savedAt: 1,
    });
    expect(withSurvivingSibling).toEqual({ top: 180, matchedAnchor: true });

    const foldOnly = resolveRestoredScrollTop(scroller, {
      scrollTop: 1400,
      visibleAnchors: [{ key: 'fold-1', offsetFromContainerTop: -1200 }],
      savedAt: 1,
    });
    expect(foldOnly).toEqual({ top: 240, matchedAnchor: true });
  });
});
