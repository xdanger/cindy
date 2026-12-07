// @vitest-environment jsdom
// Basis: most thread icons are idle, so an idle icon is one element; the tree of edges exists
//   only from when a thread starts working until its icon is back at rest.
// Coverage gap: threadCrystal.test.ts covers the poses and the motion as pure functions; nothing
//   covered when the icon switches between its still and moving forms, or what the moving form
//   draws on its first frame.
// Minimal failing input: a list of idle threads mounted an SVG of gradients and lines per row;
//   and an icon whose thread started working after it appeared jumped straight to mid-turn
//   instead of easing away from the rest pose.
// Tier: unit
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CRYSTAL_REST_FRAME } from '../threadCrystal';
import { ThreadCrystal } from './ThreadCrystal';

let container: HTMLDivElement;
let root: Root;
let now = 0;
let frames: FrameRequestCallback[] = [];
let reducedMotion = false;

/** Lets `ms` pass in display frames, as a visible tab would. */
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

function render(running: boolean) {
  act(() => root.render(<ThreadCrystal running={running} />));
}

const still = () => container.querySelector('span.nara-thread-crystal.is-resting');
const moving = () => container.querySelector('svg.nara-thread-crystal');
const firstEdge = () => {
  const line = moving()!.querySelector('line')!;
  return ['x1', 'y1', 'x2', 'y2'].map((name) => Number(line.getAttribute(name)));
};
const restEdge = (() => {
  const edge = CRYSTAL_REST_FRAME.edges[0]!;
  return [edge.x1, edge.y1, edge.x2, edge.y2];
})();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  now = 10_000;
  frames = [];
  reducedMotion = false;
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
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
  // Everything is on screen as soon as it is watched.
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private readonly notify: IntersectionObserverCallback) {}
      observe(target: Element) {
        this.notify(
          [{ target, isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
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

describe('ThreadCrystal', () => {
  it('draws an idle icon as a single element', () => {
    render(false);
    expect(still()).not.toBeNull();
    expect(moving()).toBeNull();
    expect(container.querySelectorAll('*')).toHaveLength(1);
    expect(document.documentElement.style.getPropertyValue('--nara-thread-crystal-rest')).toContain(
      'data:image/svg+xml',
    );
    advance(500);
    expect(frames).toHaveLength(0);
  });

  it('is already mid-turn when its thread was working before it appeared', () => {
    render(true);
    expect(still()).toBeNull();
    advance(40);
    expect(firstEdge()).not.toEqual(restEdge);
    // Turning, so the facets carry their sheen somewhere around the turn.
    const sheens = new Set<string>();
    for (let i = 0; i < 60; i++) {
      advance(40);
      for (const facet of moving()!.querySelectorAll('polygon')) {
        sheens.add(facet.getAttribute('fill-opacity')!);
      }
    }
    expect(Math.max(...[...sheens].map(Number))).toBeGreaterThan(0.15);
  });

  it('eases away from the rest pose when its thread starts working later', () => {
    render(false);
    render(true);
    expect(moving()).not.toBeNull();
    expect(firstEdge()).toEqual(restEdge);
    advance(40);
    const [x1, y1] = firstEdge();
    expect(Math.hypot(x1! - restEdge[0]!, y1! - restEdge[1]!)).toBeLessThan(0.5);
    advance(3_000);
    expect(firstEdge()).not.toEqual(restEdge);
  });

  it('coasts to rest when the work ends, then goes back to a single element', () => {
    render(true);
    advance(1_000);
    render(false);
    expect(moving()).not.toBeNull();
    advance(400);
    expect(moving()).not.toBeNull();
    advance(7_000);
    expect(moving()).toBeNull();
    expect(still()).not.toBeNull();
    expect(frames).toHaveLength(0);
    // Having rested, the next start eases in instead of jumping to mid-turn.
    render(true);
    expect(firstEdge()).toEqual(restEdge);
  });

  it('stays still for someone who asked for less motion', () => {
    reducedMotion = true;
    render(true);
    expect(still()).not.toBeNull();
    expect(moving()).toBeNull();
    advance(500);
    expect(frames).toHaveLength(0);
  });
});
