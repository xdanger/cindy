// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrStatusKind } from '@cindy/maker-shared';
import { prGlyphPoseAt, prGlyphStrokes, swayingPrGlyph } from '../prGlyph';
import { PrGlyph } from './PrGlyph';

let container: HTMLDivElement;
let root: Root;
let now = 0;
let frames: FrameRequestCallback[] = [];
let reducedMotion = false;
let motionListeners: Array<() => void> = [];
let onScreen: ((visible: boolean) => void) | null = null;

function preferReducedMotion(reduce: boolean) {
  reducedMotion = reduce;
  act(() => {
    for (const listener of [...motionListeners]) listener();
  });
}

function advance(ms: number) {
  const end = now + ms;
  while (now < end) {
    now = Math.min(end, now + 40);
    const due = frames;
    frames = [];
    act(() => {
      for (const frame of due) frame(now);
    });
  }
}

function render(state: PrStatusKind, working: boolean) {
  act(() => root.render(<PrGlyph state={state} working={working} />));
}

const drawn = () => [...container.querySelectorAll('polyline')].map((line) => line.getAttribute('points'));
const fades = () =>
  [...container.querySelectorAll('linearGradient')].map((fade) =>
    ['x1', 'y1', 'x2', 'y2'].map((name) => Number(fade.getAttribute(name))),
  );
const posed = (state: PrStatusKind, yaw?: number) => prGlyphStrokes(state, yaw).map((stroke) => stroke.points);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  now += 12_000;
  frames = [];
  reducedMotion = false;
  motionListeners = [];
  onScreen = null;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', () => {
    frames = [];
  });
  vi.stubGlobal(
    'matchMedia',
    () =>
      ({
        get matches() {
          return reducedMotion;
        },
        addEventListener: (_type: string, listener: () => void) => motionListeners.push(listener),
        removeEventListener: (_type: string, listener: () => void) => {
          motionListeners = motionListeners.filter((kept) => kept !== listener);
        },
      }) as unknown as MediaQueryList,
  );
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private readonly notify: IntersectionObserverCallback) {}
      observe(target: Element) {
        onScreen = (visible) =>
          this.notify(
            [{ target, isIntersecting: visible } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          );
        onScreen(true);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('PrGlyph', () => {
  it('draws the rest pose and asks for no frames when nothing is running', () => {
    render('open', false);
    expect(drawn()).toEqual(posed('open'));
    expect(frames).toHaveLength(0);
    act(() => onScreen!(false));
    act(() => onScreen!(true));
    expect(frames).toHaveLength(0);
    advance(200);
    expect(drawn()).toEqual(posed('open'));
    expect(frames).toHaveLength(0);
  });

  it('gives every stroke a fade of its own', () => {
    render('closed', false);
    const strokes = [...container.querySelectorAll('polyline')].map((line) => line.getAttribute('stroke'));
    const ids = [...container.querySelectorAll('linearGradient')].map((fade) => `url(#${fade.id})`);
    expect(strokes).toEqual(ids);
    expect(new Set(ids).size).toBe(6);
  });

  it('is already swaying when its checks were running as it appeared', () => {
    render('open', true);
    advance(400);
    expect(drawn()).toEqual(posed('open', prGlyphPoseAt(swayingPrGlyph(), now).yaw));
    expect(drawn()).not.toEqual(posed('open'));
    expect(frames).toHaveLength(1);
  });

  it('moves each fade with its stroke', () => {
    render('merged', true);
    advance(400);
    const yaw = prGlyphPoseAt(swayingPrGlyph(), now).yaw;
    expect(fades()).toEqual(prGlyphStrokes('merged', yaw).map((stroke) => [stroke.x1, stroke.y1, stroke.x2, stroke.y2]));
  });

  it('eases into the sway when checks start later, and back to rest when they finish', () => {
    render('open', false);
    advance(100);
    render('open', true);
    advance(40);
    expect(drawn()).not.toEqual(posed('open', prGlyphPoseAt(swayingPrGlyph(), now).yaw));
    advance(1000);
    expect(drawn()).toEqual(posed('open', prGlyphPoseAt(swayingPrGlyph(), now).yaw));
    render('open', false);
    advance(700);
    expect(drawn()).toEqual(posed('open'));
    expect(frames).toHaveLength(0);
  });

  it('draws the new state when the pull request changes while it sways', () => {
    render('open', true);
    advance(400);
    render('merged', true);
    advance(80);
    expect(drawn()).toEqual(posed('merged', prGlyphPoseAt(swayingPrGlyph(), now).yaw));
  });

  it('holds still for people who asked for less motion', () => {
    preferReducedMotion(true);
    render('draft', true);
    expect(frames).toHaveLength(0);
    advance(400);
    expect(drawn()).toEqual(posed('draft'));
    expect(frames).toHaveLength(0);
  });

  it('returns to rest at once when less motion is asked for mid-sway', () => {
    render('open', true);
    advance(400);
    preferReducedMotion(true);
    expect(drawn()).toEqual(posed('open'));
    expect(frames).toHaveLength(0);
  });

  it('asks for no frames while it is off screen', () => {
    render('open', true);
    advance(200);
    act(() => onScreen!(false));
    expect(frames).toHaveLength(0);
    const frozen = drawn();
    advance(400);
    expect(drawn()).toEqual(frozen);
    act(() => onScreen!(true));
    advance(80);
    expect(drawn()).toEqual(posed('open', prGlyphPoseAt(swayingPrGlyph(), now).yaw));
  });

  it('settles on the rest pose when its checks finished while it was off screen', () => {
    render('open', true);
    advance(400);
    act(() => onScreen!(false));
    render('open', false);
    advance(1000);
    expect(drawn()).not.toEqual(posed('open'));
    act(() => onScreen!(true));
    advance(80);
    expect(drawn()).toEqual(posed('open'));
    expect(frames).toHaveLength(0);
  });
});
