import { describe, expect, it } from 'vitest';
import {
  FIT_VIEW,
  IDLE_GESTURE,
  insidePicture,
  IDLE_TRACKPAD,
  MAX_ZOOM,
  clampView,
  followView,
  gestureDown,
  gestureMove,
  gestureUp,
  movePointer,
  panView,
  pinchView,
  screenPoint,
  trackpadCancel,
  trackpadDown,
  trackpadMove,
  trackpadTimer,
  trackpadUp,
  viewPoint,
  type GestureState,
  type TrackpadState,
  type ViewFrame,
} from './touchGestures';

const FRAME: ViewFrame = {
  viewport: { width: 400, height: 600 },
  picture: { x: 0, y: 175, width: 400, height: 250 },
};

function twoFingers(): GestureState {
  const first = gestureDown(IDLE_GESTURE, { pointerId: 1, x: 100, y: 300 });
  expect(first.kind).toBe('track');
  const second = gestureDown(first.state, { pointerId: 2, x: 200, y: 300 });
  expect(second).toMatchObject({ kind: 'begin', first: { pointerId: 1, x: 100, y: 300 } });
  return second.state;
}

describe('two-finger gesture', () => {
  it('stays undecided inside both thresholds', () => {
    const moved = gestureMove(twoFingers(), { pointerId: 2, x: 204, y: 304 });
    expect(moved.kind).toBe('pending');
    expect(moved.state.anchor.centroid).toEqual({ x: 150, y: 300 });
  });

  it('becomes a pinch once the fingers spread by 8 pixels and stays one', () => {
    const half = gestureMove(twoFingers(), { pointerId: 1, x: 92, y: 300 });
    expect(half.kind).toBe('pending');
    const pinched = gestureMove(half.state, { pointerId: 2, x: 208, y: 300 });
    expect(pinched).toMatchObject({ kind: 'zoom', from: { spread: 50 }, to: { spread: 58 } });
    const dragged = gestureMove(pinched.state, { pointerId: 1, x: 100, y: 380 });
    expect(dragged.kind).toBe('zoom');
  });

  it('becomes a drag once the fingers travel 12 pixels together', () => {
    let state = twoFingers();
    state = gestureMove(state, { pointerId: 1, x: 100, y: 312 }).state;
    const dragged = gestureMove(state, { pointerId: 2, x: 200, y: 312 });
    expect(dragged).toMatchObject({ kind: 'scroll', deltaX: 0, deltaY: 12 });
    const next = gestureMove(dragged.state, { pointerId: 1, x: 100, y: 322 });
    expect(next).toMatchObject({ kind: 'scroll', deltaY: 5 });
  });

  it('does not mistake a quick parallel swipe for a pinch while only one finger has reported', () => {
    const half = gestureMove(twoFingers(), { pointerId: 1, x: 120, y: 300 });
    expect(half.kind).toBe('pending');
    expect(gestureMove(half.state, { pointerId: 2, x: 220, y: 300 })).toMatchObject({ kind: 'scroll', deltaX: 20 });
  });

  it('waits for the other finger however far the first one jumped in a single report', () => {
    const half = gestureMove(twoFingers(), { pointerId: 1, x: 130, y: 300, at: 1000 });
    expect(half.kind).toBe('pending');
    expect(gestureMove(half.state, { pointerId: 2, x: 230, y: 300, at: 1004 })).toMatchObject({
      kind: 'scroll',
      deltaX: 30,
    });
  });

  it('decides from one finger alone once the other has rested for 80 ms', () => {
    const early = gestureMove(twoFingers(), { pointerId: 2, x: 216, y: 300, at: 1000 });
    expect(early.kind).toBe('pending');
    expect(gestureMove(early.state, { pointerId: 2, x: 220, y: 300, at: 1060 }).kind).toBe('pending');
    const settled = gestureMove(early.state, { pointerId: 2, x: 220, y: 300, at: 1085 });
    expect(settled).toMatchObject({ kind: 'zoom', to: { spread: 60 } });
  });

  it('stops scrolling and zooming once only one finger is left', () => {
    let state = twoFingers();
    state = gestureMove(state, { pointerId: 1, x: 100, y: 320 }).state;
    state = gestureMove(state, { pointerId: 2, x: 200, y: 320 }).state;
    expect(state.mode).toBe('scroll');
    const lifted = gestureUp(state, 2);
    expect(gestureMove(lifted.state, { pointerId: 1, x: 100, y: 400 }).kind).toBe('pending');
    expect(gestureUp(lifted.state, 1)).toMatchObject({ suppress: true, tapped: false });
  });

  it('reports a tap only when both fingers lift undecided', () => {
    const state = twoFingers();
    const one = gestureUp(state, 1);
    expect(one).toMatchObject({ suppress: true, tapped: false });
    expect(gestureUp(one.state, 2)).toMatchObject({ suppress: true, tapped: true });
    const widened = gestureMove(state, { pointerId: 1, x: 80, y: 300 }).state;
    const pinched = gestureMove(widened, { pointerId: 2, x: 220, y: 300 }).state;
    expect(pinched.mode).toBe('zoom');
    expect(gestureUp(gestureUp(pinched, 1).state, 2)).toMatchObject({ suppress: true, tapped: false });
  });

  it('leaves a lone finger to the trackpad and ignores unknown pointers', () => {
    const one = gestureDown(IDLE_GESTURE, { pointerId: 1, x: 10, y: 10 }).state;
    expect(gestureMove(one, { pointerId: 1, x: 80, y: 10 }).kind).toBe('track');
    expect(gestureMove(one, { pointerId: 9, x: 80, y: 10 }).kind).toBe('ignore');
    expect(gestureUp(one, 1)).toMatchObject({ suppress: false, tapped: false });
  });

  it('lets a third finger join without restarting the gesture', () => {
    const joined = gestureDown(twoFingers(), { pointerId: 3, x: 150, y: 360 });
    expect(joined.kind).toBe('join');
    expect(joined.state.touches.size).toBe(3);
  });
});

describe('zoomed view', () => {
  it('keeps the point under the fingers in place while pinching', () => {
    const from = { centroid: { x: 300, y: 300 }, spread: 50 };
    const to = { centroid: { x: 300, y: 300 }, spread: 100 };
    const view = pinchView(FIT_VIEW, from, to, FRAME);
    expect(view.scale).toBe(2);
    const under = screenPoint(FIT_VIEW, from.centroid, FRAME);
    expect(viewPoint(view, under, FRAME)).toEqual({ x: 300, y: 300 });
  });

  it('never zooms below fit or above the limit', () => {
    const anchor = { centroid: { x: 200, y: 300 }, spread: 50 };
    expect(pinchView(FIT_VIEW, anchor, { ...anchor, spread: 10 }, FRAME)).toBe(FIT_VIEW);
    expect(pinchView(FIT_VIEW, anchor, { ...anchor, spread: 5000 }, FRAME).scale).toBe(MAX_ZOOM);
  });

  it('centres an axis that still fits and stops the other at the picture edge', () => {
    const view = clampView({ scale: 2, x: 500, y: 500 }, FRAME);
    expect(view).toEqual({ scale: 2, x: 0, y: -300 });
    expect(clampView({ scale: 2, x: -5000, y: 0 }, FRAME).x).toBe(-400);
  });

  it('pans until the edge and hands the rest over as scrolling', () => {
    const zoomed = clampView({ scale: 4, x: -600, y: -900 }, FRAME);
    const inside = panView(zoomed, 30, -20, FRAME);
    expect(inside).toMatchObject({ restX: 0, restY: 0 });
    expect(inside.view.x).toBe(zoomed.x + 30);
    const past = panView(zoomed, 900, 0, FRAME);
    expect(past.view.x).toBe(0);
    expect(past.restX).toBe(300);
    expect(panView(FIT_VIEW, 0, 40, FRAME)).toMatchObject({ view: FIT_VIEW, restY: 40 });
  });

  it('tells the picture from the letterbox around it', () => {
    expect(insidePicture(FIT_VIEW, { x: 200, y: 300 }, FRAME)).toBe(true);
    expect(insidePicture(FIT_VIEW, { x: 200, y: 100 }, FRAME)).toBe(false);
    expect(insidePicture({ scale: 2, x: 0, y: -300 }, { x: 200, y: 100 }, FRAME)).toBe(true);
  });

  it('follows the pointer when it nears the edge of a zoomed view', () => {
    const zoomed = clampView({ scale: 4, x: -600, y: -900 }, FRAME);
    expect(followView(zoomed, { x: 200, y: 300 }, FRAME, 32)).toBe(zoomed);
    expect(followView(zoomed, { x: 390, y: 300 }, FRAME, 32).x).toBe(zoomed.x - 22);
    expect(followView(FIT_VIEW, { x: 399, y: 300 }, FRAME, 32)).toBe(FIT_VIEW);
  });

  it('moves the pointer less per swipe the further in the view is zoomed', () => {
    const centre = { x: 0.5, y: 0.5 };
    expect(movePointer(centre, 40, 0, FIT_VIEW, FRAME).x).toBeCloseTo(0.6);
    expect(movePointer(centre, 40, 0, { scale: 4, x: 0, y: 0 }, FRAME).x).toBeCloseTo(0.525);
    expect(movePointer(centre, 9000, -9000, FIT_VIEW, FRAME)).toEqual({ x: 1, y: 0 });
  });
});

function touchAt(x: number, y: number, at: number) {
  return { pointerId: 1, x, y, at };
}

function tap(state: TrackpadState, at: number) {
  const down = trackpadDown(state, touchAt(50, 50, at));
  const up = trackpadUp(down.state, touchAt(50, 50, at + 40));
  return { down, up };
}

describe('one-finger trackpad', () => {
  it('clicks a tap only after waiting for a second touch', () => {
    const { down, up } = tap(IDLE_TRACKPAD, 0);
    expect(down).toMatchObject({ actions: [], timerMs: 500 });
    expect(up).toMatchObject({ actions: [], timerMs: 300 });
    expect(trackpadTimer(up.state)).toMatchObject({
      state: IDLE_TRACKPAD,
      actions: [{ kind: 'click', button: 'left' }],
    });
  });

  it('moves the pointer past the slop, faster for a quick swipe, without clicking', () => {
    const down = trackpadDown(IDLE_TRACKPAD, touchAt(50, 50, 0));
    expect(trackpadMove(down.state, touchAt(55, 50, 10)).actions).toEqual([]);
    const slow = trackpadMove(down.state, touchAt(70, 50, 400));
    expect(slow.actions).toEqual([{ kind: 'move', deltaX: 20, deltaY: 0 }]);
    const quick = trackpadMove(down.state, touchAt(70, 50, 10));
    expect(quick.actions).toEqual([{ kind: 'move', deltaX: 50, deltaY: 0 }]);
    expect(trackpadUp(slow.state, touchAt(70, 50, 500))).toMatchObject({ state: IDLE_TRACKPAD, actions: [] });
  });

  it('right-clicks when the finger rests, and then ignores its movement', () => {
    const down = trackpadDown(IDLE_TRACKPAD, touchAt(50, 50, 0));
    const held = trackpadTimer(down.state);
    expect(held.actions).toEqual([{ kind: 'click', button: 'right' }]);
    expect(trackpadMove(held.state, touchAt(200, 200, 900)).actions).toEqual([]);
    expect(trackpadUp(held.state, touchAt(200, 200, 950))).toMatchObject({ state: IDLE_TRACKPAD, actions: [] });
  });

  it('drags when a touch follows a tap, releasing where it lifts', () => {
    const { up } = tap(IDLE_TRACKPAD, 0);
    const grab = trackpadDown(up.state, touchAt(60, 55, 200));
    expect(grab.actions).toEqual([{ kind: 'press', button: 'left' }]);
    const dragged = trackpadMove(grab.state, touchAt(120, 55, 900));
    expect(dragged.actions).toEqual([{ kind: 'move', deltaX: 60, deltaY: 0 }]);
    expect(trackpadUp(dragged.state, touchAt(120, 55, 950)).actions).toEqual([{ kind: 'release', button: 'left' }]);
  });

  it('double-clicks on tap, tap', () => {
    const { up } = tap(IDLE_TRACKPAD, 0);
    const second = tap(up.state, 150);
    expect([...second.down.actions, ...second.up.actions]).toEqual([
      { kind: 'press', button: 'left' },
      { kind: 'release', button: 'left' },
      { kind: 'click', button: 'left' },
    ]);
    expect(second.up.state.lastTap?.clicks).toBe(2);
    expect(trackpadTimer(second.up.state).handled).toBe(false);
  });

  it('clicks the first tap before starting over when the second touch is late or far', () => {
    const { up } = tap(IDLE_TRACKPAD, 0);
    expect(trackpadDown(up.state, touchAt(50, 50, 500))).toMatchObject({
      state: { phase: 'touching' },
      actions: [{ kind: 'click', button: 'left' }],
    });
    expect(trackpadDown(up.state, touchAt(300, 50, 100)).state.phase).toBe('touching');
  });

  it('lets go of a drag and delivers an owed click when cancelled', () => {
    const { up } = tap(IDLE_TRACKPAD, 0);
    expect(trackpadCancel(up.state).actions).toEqual([{ kind: 'click', button: 'left' }]);
    const grab = trackpadDown(up.state, touchAt(50, 50, 100));
    expect(trackpadCancel(grab.state)).toMatchObject({
      state: IDLE_TRACKPAD,
      actions: [{ kind: 'release', button: 'left' }],
    });
    expect(trackpadCancel(IDLE_TRACKPAD).handled).toBe(false);
  });
});
