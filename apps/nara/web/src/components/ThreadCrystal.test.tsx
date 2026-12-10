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
import { CRYSTAL_REST_EDGES, crystalEdges, crystalPoseAt } from '../threadCrystal';
import { ThreadCrystal } from './ThreadCrystal';

let container: HTMLDivElement;
let root: Root;
let now = 0;
let frames: FrameRequestCallback[] = [];
let reducedMotion = false;
let motionListeners: Array<() => void> = [];
let onScreen: ((visible: boolean) => void) | null = null;
let docHidden = false;
const drawnByCanvas = new WeakMap<HTMLCanvasElement, number[][]>();

function setDocumentHidden(hidden: boolean) {
  docHidden = hidden;
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

function preferReducedMotion(reduce: boolean) {
  reducedMotion = reduce;
  act(() => {
    for (const listener of [...motionListeners]) listener();
  });
}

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
const moving = () => container.querySelector('canvas.nara-thread-crystal') as HTMLCanvasElement | null;
const drawnEdges = () => drawnByCanvas.get(moving()!) ?? [];
const firstEdge = () => drawnEdges()[0]!;
const restEdge = (() => {
  const edge = CRYSTAL_REST_EDGES.find((item) => item.opacity1 > 0 || item.opacity2 > 0)!;
  return [edge.x1, edge.y1, edge.x2, edge.y2];
})();
function drift() {
  const drawn = drawnEdges();
  const gap = (a: number[], b: number[]) =>
    Math.max(Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!), Math.hypot(a[2]! - b[2]!, a[3]! - b[3]!));
  return Math.max(
    ...drawn.map((edge) =>
      Math.min(
        ...CRYSTAL_REST_EDGES.flatMap((rest) => [
          gap(edge, [rest.x1, rest.y1, rest.x2, rest.y2]),
          gap(edge, [rest.x2, rest.y2, rest.x1, rest.y1]),
        ]),
      ),
    ),
  );
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // The icons share one frame clock that outlives a test, so time only ever moves forward.
  now += 10_000;
  frames = [];
  reducedMotion = false;
  motionListeners = [];
  onScreen = null;
  docHidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => docHidden });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    const target = this;
    let curX = 0;
    let curY = 0;
    const ensure = () => {
      let list = drawnByCanvas.get(target);
      if (!list) {
        list = [];
        drawnByCanvas.set(target, list);
      }
      return list;
    };
    return {
      globalCompositeOperation: 'source-over',
      lineCap: 'round',
      lineWidth: 1,
      strokeStyle: '#000',
      fillStyle: '#000',
      setTransform() {},
      clearRect() {
        drawnByCanvas.set(target, []);
      },
      createLinearGradient() {
        return { addColorStop() {} };
      },
      beginPath() {},
      moveTo(x: number, y: number) {
        curX = x;
        curY = y;
      },
      lineTo(x: number, y: number) {
        ensure().push([curX, curY, x, y]);
      },
      stroke() {},
      fillRect() {},
      drawImage(source: HTMLCanvasElement) {
        drawnByCanvas.set(target, (drawnByCanvas.get(source) ?? []).map((seg) => [...seg]));
      },
    } as unknown as CanvasRenderingContext2D;
  });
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
  // Everything is on screen as soon as it is watched.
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
    // Its first frame is wherever the shared clock has every working icon, not an ease away
    // from the rest pose.
    for (let i = 0; i < 4; i++) {
      advance(40);
      const expected = crystalEdges(crystalPoseAt({ phase: 'turning' }, now).turn, 0)[0]!;
      expect(firstEdge()).toEqual([expected.x1, expected.y1, expected.x2, expected.y2]);
    }
    // And somewhere in the turn it is well open.
    let widest = 0;
    for (let i = 0; i < 80; i++) {
      advance(40);
      widest = Math.max(widest, drift());
    }
    expect(widest).toBeGreaterThan(1.5);
  });

  it('eases away from the rest pose when its thread starts working later', () => {
    render(false);
    render(true);
    expect(moving()).not.toBeNull();
    expect(firstEdge()).toEqual(restEdge);
    advance(40);
    expect(drift()).toBeLessThan(0.5);
    advance(1_000);
    expect(drift()).toBeGreaterThan(0.5);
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

  it('rests at once when less motion is asked for mid-turn, and eases in afterwards', () => {
    render(true);
    advance(1_000);
    preferReducedMotion(true);
    expect(moving()).toBeNull();
    expect(still()).not.toBeNull();
    render(false);
    preferReducedMotion(false);
    render(true);
    // It was seen at rest, so it starts from there instead of jumping to mid-turn.
    expect(firstEdge()).toEqual(restEdge);
  });

  it('drops the edge tree when its thread stops while the icon is off screen', () => {
    render(true);
    advance(1_000);
    act(() => onScreen!(false));
    render(false);
    expect(moving()).toBeNull();
    expect(still()).not.toBeNull();
  });

  it('drops the edge tree when the icon leaves the screen while coasting to a stop', () => {
    render(true);
    advance(1_000);
    render(false);
    advance(100);
    expect(moving()).not.toBeNull();
    act(() => onScreen!(false));
    expect(moving()).toBeNull();
    expect(still()).not.toBeNull();
  });

  it('pauses frame scheduling while the document is hidden and resumes when visible', () => {
    render(true);
    expect(frames.length).toBeGreaterThan(0);
    setDocumentHidden(true);
    expect(frames).toHaveLength(0);
    setDocumentHidden(false);
    expect(frames.length).toBeGreaterThan(0);
  });
});
