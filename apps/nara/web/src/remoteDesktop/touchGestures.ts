export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Rect extends Point, Size {}

export interface Anchor {
  centroid: Point;
  spread: number;
}

export type GestureMode = 'pending' | 'zoom' | 'scroll';

export interface GestureState {
  touches: ReadonlyMap<number, Point>;
  active: boolean;
  mode: GestureMode;
  anchor: Anchor;
  origin: ReadonlyMap<number, Point>;
  reported: ReadonlySet<number>;
  roundAt: number | null;
}

export const IDLE_GESTURE: GestureState = {
  touches: new Map(),
  active: false,
  mode: 'pending',
  anchor: { centroid: { x: 0, y: 0 }, spread: 0 },
  origin: new Map(),
  reported: new Set(),
  roundAt: null,
};

const SCROLL_SLOP = 12;
const ZOOM_SLOP = 8;
const LONE_MOVER_MS = 80;

export function anchorOf(touches: ReadonlyMap<number, Point>): Anchor {
  let x = 0;
  let y = 0;
  for (const touch of touches.values()) {
    x += touch.x;
    y += touch.y;
  }
  const count = Math.max(1, touches.size);
  const centroid = { x: x / count, y: y / count };
  let spread = 0;
  for (const touch of touches.values()) spread += Math.hypot(touch.x - centroid.x, touch.y - centroid.y);
  return { centroid, spread: spread / count };
}

export interface TouchSample extends Point {
  at?: number;
  pointerId: number;
}

export type GestureDown =
  | { kind: 'ignore'; state: GestureState }
  | { kind: 'track'; state: GestureState }
  | { kind: 'begin'; state: GestureState; first: TouchSample }
  | { kind: 'join'; state: GestureState };

export function gestureDown(state: GestureState, touch: TouchSample): GestureDown {
  const touches = new Map(state.touches);
  touches.set(touch.pointerId, { x: touch.x, y: touch.y });
  if (state.active) {
    return {
      kind: 'join',
      state: { ...state, touches, anchor: anchorOf(touches), origin: touches, reported: new Set(), roundAt: null },
    };
  }
  if (touches.size < 2) return { kind: 'track', state: { ...state, touches } };
  let first: TouchSample | null = null;
  for (const [pointerId, point] of state.touches) {
    if (pointerId !== touch.pointerId) {
      first = { pointerId, x: point.x, y: point.y };
      break;
    }
  }
  if (!first) return { kind: 'track', state: { ...state, touches } };
  return {
    kind: 'begin',
    state: {
      touches,
      active: true,
      mode: 'pending',
      anchor: anchorOf(touches),
      origin: touches,
      reported: new Set(),
      roundAt: null,
    },
    first,
  };
}

export type GestureMove =
  | { kind: 'ignore'; state: GestureState }
  | { kind: 'track'; state: GestureState }
  | { kind: 'pending'; state: GestureState }
  | { kind: 'zoom'; state: GestureState; from: Anchor; to: Anchor }
  | { kind: 'scroll'; state: GestureState; deltaX: number; deltaY: number };

export function gestureMove(state: GestureState, touch: TouchSample): GestureMove {
  if (!state.touches.has(touch.pointerId)) return { kind: 'ignore', state };
  const touches = new Map(state.touches);
  touches.set(touch.pointerId, { x: touch.x, y: touch.y });
  if (!state.active) return { kind: 'track', state: { ...state, touches } };
  if (touches.size < 2) return { kind: 'pending', state: { ...state, touches } };
  const from = state.anchor;
  const to = anchorOf(touches);
  const deltaX = to.centroid.x - from.centroid.x;
  const deltaY = to.centroid.y - from.centroid.y;
  let mode = state.mode;
  if (mode === 'pending') {
    const reported = new Set(state.reported).add(touch.pointerId);
    const now = touch.at ?? 0;
    const roundAt = state.roundAt ?? now;
    const paired = reported.size >= touches.size;
    const othersRest = now - roundAt >= LONE_MOVER_MS;
    if (!paired && !othersRest) return { kind: 'pending', state: { ...state, touches, reported, roundAt } };
    if (Math.abs(to.spread - from.spread) >= ZOOM_SLOP) mode = 'zoom';
    else if (Math.hypot(deltaX, deltaY) >= SCROLL_SLOP) mode = 'scroll';
    else return { kind: 'pending', state: { ...state, touches, reported: new Set(), roundAt: null } };
  }
  const next: GestureState = { ...state, touches, active: true, mode, anchor: to };
  return mode === 'zoom'
    ? { kind: 'zoom', state: next, from, to }
    : { kind: 'scroll', state: next, deltaX, deltaY };
}

export interface GestureUp {
  state: GestureState;
  suppress: boolean;
  tapped: boolean;
}

export function gestureUp(state: GestureState, pointerId: number): GestureUp {
  if (!state.touches.has(pointerId)) return { state, suppress: false, tapped: false };
  const touches = new Map(state.touches);
  touches.delete(pointerId);
  return {
    state: {
      ...state,
      touches,
      active: state.active && touches.size > 0,
      anchor: anchorOf(touches),
      reported: new Set(),
      roundAt: null,
    },
    suppress: state.active,
    tapped: state.active && touches.size === 0 && state.mode === 'pending',
  };
}

export interface View {
  scale: number;
  x: number;
  y: number;
}

export const FIT_VIEW: View = { scale: 1, x: 0, y: 0 };
export const MAX_ZOOM = 5;

export interface ViewFrame {
  viewport: Size;
  picture: Rect;
}

function clampAxis(offset: number, scale: number, viewport: number, start: number, length: number): number {
  const scaled = scale * length;
  if (scaled <= viewport) return (viewport - scaled) / 2 - scale * start;
  return Math.min(-scale * start, Math.max(viewport - scale * (start + length), offset)) + 0;
}

export function clampView(view: View, frame: ViewFrame): View {
  const { viewport, picture } = frame;
  if (viewport.width <= 0 || viewport.height <= 0 || picture.width <= 0 || picture.height <= 0) return FIT_VIEW;
  const scale = Math.min(MAX_ZOOM, Math.max(1, view.scale));
  if (scale === 1) return FIT_VIEW;
  return {
    scale,
    x: clampAxis(view.x, scale, viewport.width, picture.x, picture.width),
    y: clampAxis(view.y, scale, viewport.height, picture.y, picture.height),
  };
}

export function pinchView(view: View, from: Anchor, to: Anchor, frame: ViewFrame): View {
  const ratio = from.spread > 0 && to.spread > 0 ? to.spread / from.spread : 1;
  const scale = Math.min(MAX_ZOOM, Math.max(1, view.scale * ratio));
  const applied = scale / view.scale;
  return clampView(
    {
      scale,
      x: to.centroid.x - (from.centroid.x - view.x) * applied,
      y: to.centroid.y - (from.centroid.y - view.y) * applied,
    },
    frame,
  );
}

export function panView(
  view: View,
  deltaX: number,
  deltaY: number,
  frame: ViewFrame,
): { view: View; restX: number; restY: number } {
  const from = clampView(view, frame);
  const to = clampView({ ...from, x: from.x + deltaX, y: from.y + deltaY }, frame);
  return { view: to, restX: deltaX - (to.x - from.x), restY: deltaY - (to.y - from.y) };
}

export function viewPoint(view: View, at: Point, frame: ViewFrame): Point {
  const { picture } = frame;
  return {
    x: view.x + view.scale * (picture.x + at.x * picture.width),
    y: view.y + view.scale * (picture.y + at.y * picture.height),
  };
}

export function insidePicture(view: View, at: Point, frame: ViewFrame): boolean {
  const { picture } = frame;
  const x = (at.x - view.x) / view.scale;
  const y = (at.y - view.y) / view.scale;
  return x >= picture.x && x <= picture.x + picture.width && y >= picture.y && y <= picture.y + picture.height;
}

export function screenPoint(view: View, at: Point, frame: ViewFrame): Point {
  const { picture } = frame;
  const unit = (value: number) => Math.min(1, Math.max(0, value));
  if (picture.width <= 0 || picture.height <= 0) return { x: 0.5, y: 0.5 };
  return {
    x: unit(((at.x - view.x) / view.scale - picture.x) / picture.width),
    y: unit(((at.y - view.y) / view.scale - picture.y) / picture.height),
  };
}

export function followView(view: View, at: Point, frame: ViewFrame, margin: number): View {
  if (view.scale === 1) return view;
  const push = (value: number, length: number) =>
    value < margin ? margin - value : value > length - margin ? length - margin - value : 0;
  const dx = push(at.x, frame.viewport.width);
  const dy = push(at.y, frame.viewport.height);
  return dx === 0 && dy === 0 ? view : clampView({ ...view, x: view.x + dx, y: view.y + dy }, frame);
}

export function movePointer(pointer: Point, deltaX: number, deltaY: number, view: View, frame: ViewFrame): Point {
  const width = frame.picture.width * view.scale;
  const height = frame.picture.height * view.scale;
  if (width <= 0 || height <= 0) return pointer;
  const unit = (value: number) => Math.min(1, Math.max(0, value));
  return { x: unit(pointer.x + deltaX / width), y: unit(pointer.y + deltaY / height) };
}

export interface TimedPoint extends Point {
  at: number;
}

export type TrackpadPhase = 'idle' | 'touching' | 'moving' | 'dragging' | 'held';

export interface TrackpadState {
  phase: TrackpadPhase;
  pointerId: number | null;
  down: TimedPoint;
  last: TimedPoint;
  clicksBefore: number;
  dragMoved: boolean;
  lastTap: (TimedPoint & { clicks: number }) | null;
}

export type TrackpadAction =
  | { kind: 'move'; deltaX: number; deltaY: number }
  | { kind: 'press' | 'release' | 'click'; button: 'left' | 'right' };

export interface TrackpadStep {
  state: TrackpadState;
  actions: TrackpadAction[];
  handled: boolean;
  timerMs?: number;
}

const ORIGIN: TimedPoint = { x: 0, y: 0, at: 0 };

export const IDLE_TRACKPAD: TrackpadState = {
  phase: 'idle',
  pointerId: null,
  down: ORIGIN,
  last: ORIGIN,
  clicksBefore: 0,
  dragMoved: false,
  lastTap: null,
};

const TAP_SLOP = 10;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_REACH = 60;
const HOLD_MS = 500;

const LEFT_CLICK: TrackpadAction = { kind: 'click', button: 'left' };

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function acceleration(pixels: number, milliseconds: number): number {
  const speed = pixels / Math.max(milliseconds, 1);
  return 1 + Math.min(1.5, Math.max(0, (speed - 0.25) * 1.5));
}

function owedClick(state: TrackpadState): TrackpadAction[] {
  return state.lastTap?.clicks === 0 ? [LEFT_CLICK] : [];
}

export interface TrackpadTouch extends TimedPoint {
  pointerId: number;
}

export function trackpadDown(state: TrackpadState, touch: TrackpadTouch): TrackpadStep {
  if (state.phase !== 'idle') return { state, actions: [], handled: false };
  const at: TimedPoint = { x: touch.x, y: touch.y, at: touch.at };
  const tap = state.lastTap;
  if (tap !== null && touch.at - tap.at <= DOUBLE_TAP_MS && distance(tap, at) <= DOUBLE_TAP_REACH) {
    return {
      state: {
        phase: 'dragging',
        pointerId: touch.pointerId,
        down: at,
        last: at,
        clicksBefore: tap.clicks,
        dragMoved: false,
        lastTap: null,
      },
      actions: [{ kind: 'press', button: 'left' }],
      handled: true,
    };
  }
  return {
    state: { ...IDLE_TRACKPAD, phase: 'touching', pointerId: touch.pointerId, down: at, last: at },
    actions: owedClick(state),
    handled: true,
    timerMs: HOLD_MS,
  };
}

export function trackpadMove(state: TrackpadState, touch: TrackpadTouch): TrackpadStep {
  if (state.pointerId !== touch.pointerId) return { state, actions: [], handled: false };
  const at: TimedPoint = { x: touch.x, y: touch.y, at: touch.at };
  const resting = state.phase === 'touching' || (state.phase === 'dragging' && !state.dragMoved);
  if (state.phase === 'held' || (resting && distance(state.down, at) < TAP_SLOP)) {
    return { state, actions: [], handled: true };
  }
  const deltaX = at.x - state.last.x;
  const deltaY = at.y - state.last.y;
  const gain = acceleration(Math.hypot(deltaX, deltaY), at.at - state.last.at);
  return {
    state: {
      ...state,
      phase: state.phase === 'touching' ? 'moving' : state.phase,
      last: at,
      dragMoved: state.phase === 'dragging',
    },
    actions: [{ kind: 'move', deltaX: deltaX * gain, deltaY: deltaY * gain }],
    handled: true,
  };
}

export function trackpadUp(state: TrackpadState, touch: TrackpadTouch): TrackpadStep {
  if (state.pointerId !== touch.pointerId) return { state, actions: [], handled: false };
  switch (state.phase) {
    case 'touching':
      return {
        state: { ...IDLE_TRACKPAD, lastTap: { x: touch.x, y: touch.y, at: touch.at, clicks: 0 } },
        actions: [],
        handled: true,
        timerMs: DOUBLE_TAP_MS,
      };
    case 'dragging': {
      if (state.dragMoved) {
        return { state: IDLE_TRACKPAD, actions: [{ kind: 'release', button: 'left' }], handled: true };
      }
      const actions: TrackpadAction[] = [{ kind: 'release', button: 'left' }];
      if (state.clicksBefore === 0) actions.push(LEFT_CLICK);
      return {
        state: {
          ...IDLE_TRACKPAD,
          lastTap: {
            x: touch.x,
            y: touch.y,
            at: touch.at,
            clicks: state.clicksBefore === 0 ? 2 : state.clicksBefore + 1,
          },
        },
        actions,
        handled: true,
      };
    }
    default:
      return { state: IDLE_TRACKPAD, actions: [], handled: true };
  }
}

export function trackpadAwaitsTimer(state: TrackpadState): boolean {
  return state.phase === 'touching' || state.lastTap?.clicks === 0;
}

export function trackpadTimer(state: TrackpadState): TrackpadStep {
  if (state.phase === 'touching') {
    return { state: { ...state, phase: 'held' }, actions: [{ kind: 'click', button: 'right' }], handled: true };
  }
  if (state.phase === 'idle' && state.lastTap?.clicks === 0) {
    return { state: IDLE_TRACKPAD, actions: [LEFT_CLICK], handled: true };
  }
  return { state, actions: [], handled: false };
}

export function trackpadCancel(state: TrackpadState): TrackpadStep {
  const actions: TrackpadAction[] =
    state.phase === 'dragging' ? [{ kind: 'release', button: 'left' }] : owedClick(state);
  if (state.phase === 'idle' && actions.length === 0) return { state, actions, handled: false };
  return { state: IDLE_TRACKPAD, actions, handled: true };
}
