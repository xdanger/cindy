// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

import { I18nProvider } from '../i18n';
import { RichAnswer } from './RichAnswer';

type ResizeCallback = (entries: ResizeObserverEntry[]) => void;

const observers: Array<{ callback: ResizeCallback; target: Element | null }> = [];
const pendingFrames: FrameRequestCallback[] = [];
let mockWidth = 640;

function flushFrames(): void {
  while (pendingFrames.length > 0) {
    const batch = pendingFrames.splice(0);
    for (const cb of batch) cb(16);
  }
}

class MockResizeObserver {
  private readonly record: { callback: ResizeCallback; target: Element | null };

  constructor(callback: ResizeCallback) {
    this.record = { callback, target: null };
    observers.push(this.record);
  }

  observe(target: Element): void {
    this.record.target = target;
    Object.defineProperty(target, 'clientWidth', {
      configurable: true,
      get: () => mockWidth,
    });
    this.record.callback([
      {
        target,
        contentRect: { width: mockWidth } as DOMRectReadOnly,
      } as ResizeObserverEntry,
    ]);
  }

  unobserve(): void {}

  disconnect(): void {
    this.record.target = null;
  }
}

function triggerResize(width: number): void {
  mockWidth = width;
  for (const record of observers) {
    if (!record.target) continue;
    record.callback([
      {
        target: record.target,
        contentRect: { width } as DOMRectReadOnly,
      } as ResizeObserverEntry,
    ]);
  }
  flushFrames();
}

function buildSource(
  nodes: Array<{ id: string; kind: string; parent?: string; props?: Record<string, unknown> }>,
): string {
  return nodes
    .map((node, index) =>
      JSON.stringify({ ...(index === 0 ? { version: 1 } : {}), seq: index + 1, op: 'create', ...node }),
    )
    .join('\n');
}

describe('RichAnswer narrow fixed-height layout relaxation', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    localStorage.setItem('nara-locale', 'en');
    observers.length = 0;
    pendingFrames.length = 0;
    mockWidth = 640;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      pendingFrames.push(cb);
      return pendingFrames.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  function renderRich(source: string, key = 'test-1'): void {
    act(() => {
      root.render(
        <I18nProvider>
          <RichAnswer source={source} complete stateKey={key} />
        </I18nProvider>,
      );
    });
    act(() => {
      flushFrames();
    });
  }

  it('marks wrapped narrow rows for container relaxation without measuring width and relaxes inline style when $width is read', () => {
    const staticSource = buildSource([
      { id: 'hdr', kind: 'row', props: { style: { height: 56 } } },
      { id: 'a', kind: 'text', parent: 'hdr', props: { text: 'Quarter summary' } },
      { id: 'b', kind: 'text', parent: 'hdr', props: { text: '$12,480.00' } },
    ]);
    mockWidth = 360;
    renderRich(staticSource, 'row-static');

    const staticRow = container.querySelector<HTMLElement>('[data-rich-node="hdr"]')!;
    expect(staticRow.hasAttribute('data-narrow-auto-height')).toBe(true);
    expect(staticRow.style.getPropertyValue('--rich-narrow-min-height')).toBe('56px');
    expect(staticRow.style.height).toBe('56px');
    expect(observers.every((o) => o.target === null)).toBe(true);

    const widthAwareSource = buildSource([
      { id: 'hdr', kind: 'row', props: { style: { height: 56 } } },
      { id: 'a', kind: 'text', parent: 'hdr', props: { text: 'Quarter summary' } },
      { id: 'b', kind: 'text', parent: 'hdr', props: { value: { ref: '$width' } } },
    ]);
    mockWidth = 601;
    renderRich(widthAwareSource, 'row-widen');

    const row = container.querySelector<HTMLElement>('[data-rich-node="hdr"]')!;
    expect(row.hasAttribute('data-narrow-auto-height')).toBe(true);
    expect(row.style.getPropertyValue('--rich-narrow-min-height')).toBe('56px');
    expect(row.style.height).toBe('56px');
    expect(row.style.minHeight).toBe('');

    act(() => triggerResize(600));
    expect(row.style.height).toBe('auto');
    expect(row.style.minHeight).toBe('56px');

    act(() => triggerResize(601));
    expect(row.style.height).toBe('56px');
    expect(row.style.minHeight).toBe('');
  });

  it('respects explicit minHeight and maxHeight bounds when narrowing', () => {
    const withMin = buildSource([
      { id: 'hdr', kind: 'grid', props: { columns: 2, mobileColumns: 1, style: { height: 56, minHeight: 72 } } },
      { id: 'a', kind: 'text', parent: 'hdr', props: { text: 'Left' } },
      { id: 'b', kind: 'text', parent: 'hdr', props: { value: { ref: '$width' } } },
    ]);
    mockWidth = 360;
    renderRich(withMin, 'bounds-min');
    const minGrid = container.querySelector<HTMLElement>('[data-rich-node="hdr"]')!;
    expect(minGrid.hasAttribute('data-narrow-auto-height')).toBe(true);
    expect(minGrid.style.getPropertyValue('--rich-narrow-min-height')).toBe('72px');
    expect(minGrid.style.height).toBe('auto');
    expect(minGrid.style.minHeight).toBe('72px');

    const withTightMax = buildSource([
      { id: 'hdr', kind: 'row', props: { style: { height: 56, maxHeight: 40 } } },
      { id: 'a', kind: 'text', parent: 'hdr', props: { text: 'Left' } },
      { id: 'b', kind: 'text', parent: 'hdr', props: { value: { ref: '$width' } } },
    ]);
    renderRich(withTightMax, 'bounds-tight-max');
    const tightRow = container.querySelector<HTMLElement>('[data-rich-node="hdr"]')!;
    expect(tightRow.hasAttribute('data-narrow-auto-height')).toBe(false);
    expect(tightRow.style.height).toBe('56px');

    const withRoomyMax = buildSource([
      { id: 'hdr', kind: 'row', props: { style: { height: 56, maxHeight: 80 } } },
      { id: 'a', kind: 'text', parent: 'hdr', props: { text: 'Left' } },
      { id: 'b', kind: 'text', parent: 'hdr', props: { value: { ref: '$width' } } },
    ]);
    renderRich(withRoomyMax, 'bounds-roomy-max');
    const roomyRow = container.querySelector<HTMLElement>('[data-rich-node="hdr"]')!;
    expect(roomyRow.hasAttribute('data-narrow-auto-height')).toBe(true);
    expect(roomyRow.style.getPropertyValue('--rich-narrow-min-height')).toBe('56px');
    expect(roomyRow.style.height).toBe('auto');
    expect(roomyRow.style.minHeight).toBe('56px');
    expect(roomyRow.style.maxHeight).toBe('80px');
  });

  it('relaxes grid height only when narrowing adds rows of visible children', () => {
    mockWidth = 360;
    const wraps = buildSource([
      { id: 'g', kind: 'grid', props: { columns: 3, mobileColumns: 2, style: { height: 64 } } },
      { id: 'c1', kind: 'text', parent: 'g', props: { text: 'A' } },
      { id: 'c2', kind: 'text', parent: 'g', props: { text: 'B' } },
      { id: 'c3', kind: 'text', parent: 'g', props: { value: { ref: '$width' } } },
    ]);
    renderRich(wraps, 'grid-wraps');
    const wrappedGrid = container.querySelector<HTMLElement>('[data-rich-node="g"]')!;
    expect(wrappedGrid.hasAttribute('data-narrow-auto-height')).toBe(true);
    expect(wrappedGrid.style.getPropertyValue('--rich-narrow-min-height')).toBe('64px');
    expect(wrappedGrid.style.height).toBe('auto');
    expect(wrappedGrid.style.minHeight).toBe('64px');

    const sameRows = buildSource([
      { id: 'g', kind: 'grid', props: { columns: 3, mobileColumns: 2, style: { height: 64 } } },
      { id: 'c1', kind: 'text', parent: 'g', props: { text: 'A' } },
      { id: 'c2', kind: 'text', parent: 'g', props: { value: { ref: '$width' } } },
    ]);
    renderRich(sameRows, 'grid-same-rows');
    const unchangedGrid = container.querySelector<HTMLElement>('[data-rich-node="g"]')!;
    expect(unchangedGrid.hasAttribute('data-narrow-auto-height')).toBe(false);
    expect(unchangedGrid.style.height).toBe('64px');
  });

  it.each([
    [
      'single visible child with hidden sibling',
      buildSource([
        { id: 'box', kind: 'row', props: { style: { height: 56 } } },
        { id: 'a', kind: 'text', parent: 'box', props: { text: 'Only visible' } },
        { id: 'b', kind: 'text', parent: 'box', props: { text: 'Hidden', hidden: true } },
      ]),
    ],
    [
      'aside layout',
      buildSource([
        { id: 'box', kind: 'row', props: { layout: 'aside', style: { height: 56 } } },
        { id: 'a', kind: 'text', parent: 'box', props: { text: 'Left' } },
        { id: 'b', kind: 'text', parent: 'box', props: { text: 'Right' } },
      ]),
    ],
    [
      'explicit column direction',
      buildSource([
        { id: 'box', kind: 'row', props: { style: { height: 56, flexDirection: 'column' } } },
        { id: 'a', kind: 'text', parent: 'box', props: { text: 'Top' } },
        { id: 'b', kind: 'text', parent: 'box', props: { text: 'Bottom' } },
      ]),
    ],
    [
      'explicit nowrap',
      buildSource([
        { id: 'box', kind: 'row', props: { style: { height: 56, flexWrap: 'nowrap' } } },
        { id: 'a', kind: 'text', parent: 'box', props: { text: 'Left' } },
        { id: 'b', kind: 'text', parent: 'box', props: { text: 'Right' } },
      ]),
    ],
    [
      'stack container',
      buildSource([
        { id: 'box', kind: 'stack', props: { style: { height: 56 } } },
        { id: 'a', kind: 'text', parent: 'box', props: { text: 'Top' } },
        { id: 'b', kind: 'text', parent: 'box', props: { text: 'Bottom' } },
      ]),
    ],
  ])('preserves fixed height for %s on narrow screens', (_label, source) => {
    mockWidth = 360;
    renderRich(source, `neg-${_label}`);
    const box = container.querySelector<HTMLElement>('[data-rich-node="box"]')!;
    expect(box.hasAttribute('data-narrow-auto-height')).toBe(false);
    expect(box.style.height).toBe('56px');
  });

  it('locates a rejected create between readable components without enabling actions', () => {
    const source = [
      JSON.stringify({ seq: 1, op: 'create', id: 'a', kind: 'text', props: { text: 'Visible first' } }),
      JSON.stringify({ seq: 2, op: 'create', id: 'bad', props: { text: 'Dropped' } }),
      JSON.stringify({ seq: 3, op: 'create', id: 'b', kind: 'text', props: { text: 'Visible last' } }),
    ].join('\n');
    renderRich(source, 'line-diagnostic');
    expect(container.textContent).toContain('Visible first');
    expect(container.textContent).toContain('Visible last');
    expect(container.textContent).not.toContain('Dropped');
    const status = container.querySelector<HTMLElement>('[role="status"]');
    expect(status?.textContent).toContain('Line 2 · seq=2 · id=bad · Missing kind');
    expect(container.querySelector('button')).toBeNull();
  });
});
