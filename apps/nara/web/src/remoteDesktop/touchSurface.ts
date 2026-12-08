import type { DesktopInput } from '@cindy/device-link';
import {
  FIT_VIEW,
  IDLE_GESTURE,
  IDLE_TRACKPAD,
  clampView,
  followView,
  gestureDown,
  gestureMove,
  gestureUp,
  insidePicture,
  movePointer,
  panView,
  pinchView,
  screenPoint,
  trackpadAwaitsTimer,
  trackpadCancel,
  trackpadDown,
  trackpadMove,
  trackpadTimer,
  trackpadUp,
  viewPoint,
  type Anchor,
  type GestureState,
  type Point,
  type TrackpadState,
  type TrackpadStep,
  type TrackpadTouch,
  type View,
  type ViewFrame,
} from './touchGestures';

export interface TouchSurfaceHost {
  inject(events: DesktopInput[]): void;
  trackpad(): boolean;
  keyboardOpen(): boolean;
  refocusKeyboard(): void;
}

const EDGE_FOLLOW_MARGIN = 32;
const TWO_FINGER_TAP_MS = 300;
const DIRECT_DRAG_SLOP = 10;
const SCROLL_LIMIT = 2000;
const POINTER_PATH = 'M2 2 L2 19.5 L6.6 15.2 L9.7 22 L13 20.6 L9.9 13.9 L16.2 13.6 Z';
const SVG_NS = 'http://www.w3.org/2000/svg';

export class RemoteDesktopTouchSurface {
  private gesture: GestureState = IDLE_GESTURE;
  private pad: TrackpadState = IDLE_TRACKPAD;
  private padTimer: ReturnType<typeof setTimeout> | null = null;
  private view: View = FIT_VIEW;
  private pointer: Point = { x: 0.5, y: 0.5 };
  private pointerShown = false;
  private firstTouch: { at: number; x: number; y: number } | null = null;
  private directTouch: { pointerId: number; start: Point; pressed: boolean } | null = null;
  private lastPointerType = '';
  private scrollX = 0;
  private scrollY = 0;
  private scrollFrame: number | null = null;
  private enabled = false;
  private readonly stage: HTMLElement;
  private readonly arrow: SVGSVGElement;
  private readonly resize: ResizeObserver | null;
  private readonly cleanups: (() => void)[] = [];

  constructor(
    private readonly root: HTMLElement,
    private readonly host: TouchSurfaceHost,
  ) {
    this.stage = root.querySelector<HTMLElement>('#stage')!;
    this.arrow = document.createElementNS(SVG_NS, 'svg');
    this.arrow.setAttribute('viewBox', '0 0 24 24');
    this.arrow.setAttribute('aria-hidden', 'true');
    this.arrow.classList.add('nara-rd-pointer');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', POINTER_PATH);
    this.arrow.append(path);
    this.arrow.style.display = 'none';
    root.append(this.arrow);

    const listen = <K extends keyof HTMLElementEventMap>(
      type: K,
      handler: (event: HTMLElementEventMap[K]) => void,
    ) => {
      root.addEventListener(type, handler, { capture: true, passive: false });
      this.cleanups.push(() => root.removeEventListener(type, handler, { capture: true }));
    };
    listen('pointerdown', (event) => this.onDown(event));
    listen('pointermove', (event) => this.onMove(event));
    listen('pointerup', (event) => this.onUp(event));
    listen('pointercancel', (event) => this.onUp(event));
    listen('wheel', () => this.resetView());
    listen('mousedown', (event) => {
      if (this.touchKeepsKeyboard(event)) event.preventDefault();
    });
    listen('click', (event) => {
      if (this.touchKeepsKeyboard(event)) this.host.refocusKeyboard();
    });
    this.resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.reflow());
    this.resize?.observe(root);
  }

  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.cancel();
      this.resetView();
      this.pointerShown = false;
      this.paint();
    }
  }

  modeChanged(): void {
    this.cancel();
    this.pointerShown = false;
    this.paint();
  }

  cancel(): void {
    if (this.scrollFrame !== null) cancelAnimationFrame(this.scrollFrame);
    this.scrollFrame = null;
    this.scrollX = 0;
    this.scrollY = 0;
    this.gesture = IDLE_GESTURE;
    this.firstTouch = null;
    this.endDirectTouch(false);
    this.applyPad(trackpadCancel(this.pad));
  }

  dispose(): void {
    this.enabled = false;
    this.clearPadTimer();
    if (this.scrollFrame !== null) cancelAnimationFrame(this.scrollFrame);
    this.resize?.disconnect();
    for (const cleanup of this.cleanups) cleanup();
    this.stage.style.transform = '';
    this.arrow.remove();
  }

  private onStage(event: Event): boolean {
    return event.target instanceof Node && this.stage.contains(event.target);
  }

  private touchKeepsKeyboard(event: Event): boolean {
    return this.onStage(event) && this.lastPointerType === 'touch' && this.host.keyboardOpen();
  }

  private frame(): ViewFrame {
    const viewport = { width: this.stage.clientWidth, height: this.stage.clientHeight };
    for (const id of ['video', 'image']) {
      const el = this.stage.querySelector<HTMLElement>(`#${id}`);
      if (el && el.offsetWidth > 0 && el.offsetHeight > 0) {
        return {
          viewport,
          picture: { x: el.offsetLeft, y: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight },
        };
      }
    }
    return { viewport, picture: { x: 0, y: 0, width: 0, height: 0 } };
  }

  private remotePixelsPerPanePixel(frame: ViewFrame): number {
    const video = this.stage.querySelector<HTMLVideoElement>('#video');
    const image = this.stage.querySelector<HTMLImageElement>('#image');
    const natural = video?.videoWidth || image?.naturalWidth || 0;
    const shown = frame.picture.width * this.view.scale;
    return natural > 0 && shown > 0 ? natural / shown : 1;
  }

  private local(event: PointerEvent): Point {
    const bounds = this.root.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  private setView(view: View): void {
    if (view === this.view) return;
    this.view = view;
    this.stage.style.transformOrigin = '0 0';
    this.stage.style.transform =
      view.scale === 1 ? '' : `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
    this.paint();
  }

  private resetView(): void {
    this.setView(FIT_VIEW);
  }

  private mouseTookOver(): void {
    this.resetView();
    if (!this.pointerShown) return;
    this.pointerShown = false;
    this.paint();
  }

  private reflow(): void {
    this.setView(this.view.scale === 1 ? FIT_VIEW : clampView(this.view, this.frame()));
    this.paint();
  }

  private paint(): void {
    const frame = this.frame();
    const visible = this.enabled && this.pointerShown && this.host.trackpad() && frame.picture.width > 0;
    this.arrow.style.display = visible ? 'block' : 'none';
    if (!visible) return;
    const at = viewPoint(this.view, this.pointer, frame);
    this.arrow.style.transform = `translate(${at.x - 2}px, ${at.y - 2}px)`;
  }

  private button(button: 0 | 2, down: boolean, at: Point = this.pointer): DesktopInput {
    return { kind: 'button', button, down, x: at.x, y: at.y };
  }

  private click(button: 0 | 2, at: Point = this.pointer): void {
    this.host.inject([this.button(button, true, at), this.button(button, false, at)]);
  }

  private clearPadTimer(): void {
    if (this.padTimer !== null) clearTimeout(this.padTimer);
    this.padTimer = null;
  }

  private applyPad(step: TrackpadStep): void {
    this.pad = step.state;
    const events: DesktopInput[] = [];
    for (const action of step.actions) {
      if (action.kind === 'move') {
        const frame = this.frame();
        this.pointer = movePointer(this.pointer, action.deltaX, action.deltaY, this.view, frame);
        this.setView(
          followView(this.view, viewPoint(this.view, this.pointer, frame), frame, EDGE_FOLLOW_MARGIN),
        );
        events.push({ kind: 'move', x: this.pointer.x, y: this.pointer.y });
        continue;
      }
      const button = action.button === 'left' ? 0 : 2;
      if (action.kind === 'press') events.push(this.button(button, true));
      else if (action.kind === 'release') events.push(this.button(button, false));
      else events.push(this.button(button, true), this.button(button, false));
    }
    if (events.length > 0) this.host.inject(events);
    this.paint();
    if (step.timerMs !== undefined) {
      this.clearPadTimer();
      this.padTimer = setTimeout(() => {
        this.padTimer = null;
        this.applyPad(trackpadTimer(this.pad));
      }, step.timerMs);
    } else if (!trackpadAwaitsTimer(this.pad)) this.clearPadTimer();
  }

  private padTouch(event: PointerEvent): TrackpadTouch {
    return { pointerId: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp };
  }

  private capture(pointerId: number): void {
    try {
      this.root.setPointerCapture(pointerId);
    } catch {
      return;
    }
  }

  private endDirectTouch(tapped: boolean): void {
    const direct = this.directTouch;
    if (direct === null) return;
    this.directTouch = null;
    if (direct.pressed) this.host.inject([this.button(0, false)]);
    else if (tapped) this.click(0);
  }

  private claim(event: Event): void {
    event.stopPropagation();
    event.preventDefault();
  }

  private onDown(event: PointerEvent): void {
    if (!this.onStage(event)) return;
    this.lastPointerType = event.pointerType;
    if (event.pointerType !== 'touch') {
      this.mouseTookOver();
      return;
    }
    this.claim(event);
    if (!this.enabled) return;
    if (this.host.keyboardOpen()) this.host.refocusKeyboard();
    const at = this.local(event);
    const step = gestureDown(this.gesture, { pointerId: event.pointerId, x: at.x, y: at.y });
    this.gesture = step.state;
    this.capture(event.pointerId);
    if (step.kind === 'track') {
      if (this.host.trackpad()) {
        this.pointerShown = true;
        this.applyPad(trackpadDown(this.pad, this.padTouch(event)));
        return;
      }
      const frame = this.frame();
      if (!insidePicture(this.view, at, frame)) return;
      this.pointer = screenPoint(this.view, at, frame);
      this.directTouch = { pointerId: event.pointerId, start: at, pressed: false };
      this.host.inject([{ kind: 'move', x: this.pointer.x, y: this.pointer.y }]);
      return;
    }
    if (step.kind !== 'begin') return;
    this.firstTouch = { at: event.timeStamp, x: step.first.x, y: step.first.y };
    if (this.pad.phase !== 'idle') this.applyPad(trackpadCancel(this.pad));
    this.endDirectTouch(false);
  }

  private onMove(event: PointerEvent): void {
    if (event.pointerType !== 'touch') {
      if (this.onStage(event)) this.mouseTookOver();
      return;
    }
    if (!this.gesture.touches.has(event.pointerId)) return;
    this.claim(event);
    const at = this.local(event);
    const step = gestureMove(this.gesture, { pointerId: event.pointerId, x: at.x, y: at.y, at: event.timeStamp });
    this.gesture = step.state;
    if (step.kind === 'track') {
      const direct = this.directTouch;
      if (direct?.pointerId === event.pointerId) {
        if (!direct.pressed && Math.hypot(at.x - direct.start.x, at.y - direct.start.y) < DIRECT_DRAG_SLOP) return;
        const events: DesktopInput[] = [];
        if (!direct.pressed) {
          direct.pressed = true;
          events.push(this.button(0, true));
        }
        this.pointer = screenPoint(this.view, at, this.frame());
        events.push({ kind: 'move', x: this.pointer.x, y: this.pointer.y });
        this.host.inject(events);
      } else if (this.pad.phase !== 'idle') this.applyPad(trackpadMove(this.pad, this.padTouch(event)));
      return;
    }
    if (step.kind === 'zoom') this.pinch(step.from, step.to);
    else if (step.kind === 'scroll') this.scroll(step.deltaX, step.deltaY);
  }

  private pinch(from: Anchor, to: Anchor): void {
    this.setView(pinchView(this.view, from, to, this.frame()));
  }

  private scroll(deltaX: number, deltaY: number): void {
    const frame = this.frame();
    const panned = panView(this.view, deltaX, deltaY, frame);
    this.setView(panned.view);
    const ratio = this.remotePixelsPerPanePixel(frame);
    this.scrollX -= panned.restX * ratio;
    this.scrollY -= panned.restY * ratio;
    this.scrollFrame ??= requestAnimationFrame(() => this.flushScroll());
  }

  private flushScroll(): void {
    this.scrollFrame = null;
    const dx = Math.trunc(this.scrollX);
    const dy = Math.trunc(this.scrollY);
    this.scrollX -= dx;
    this.scrollY -= dy;
    if (dx === 0 && dy === 0) return;
    const bound = (value: number) => Math.max(-SCROLL_LIMIT, Math.min(SCROLL_LIMIT, value));
    this.host.inject([{ kind: 'scroll', dx: bound(dx), dy: bound(dy) }]);
  }

  private onUp(event: PointerEvent): void {
    if (event.pointerType !== 'touch' || !this.gesture.touches.has(event.pointerId)) return;
    this.claim(event);
    const lifted = event.type === 'pointerup';
    const step = gestureUp(this.gesture, event.pointerId);
    this.gesture = step.state;
    if (step.suppress) {
      const first = this.firstTouch;
      if (step.tapped && lifted && first !== null && event.timeStamp - first.at <= TWO_FINGER_TAP_MS) {
        const frame = this.frame();
        if (this.host.trackpad()) this.click(2);
        else if (insidePicture(this.view, first, frame)) this.click(2, screenPoint(this.view, first, frame));
      }
      if (!step.state.active) this.firstTouch = null;
      return;
    }
    if (this.directTouch?.pointerId === event.pointerId) {
      this.endDirectTouch(lifted);
      return;
    }
    if (this.pad.pointerId !== event.pointerId) return;
    this.applyPad(lifted ? trackpadUp(this.pad, this.padTouch(event)) : trackpadCancel(this.pad));
  }
}
