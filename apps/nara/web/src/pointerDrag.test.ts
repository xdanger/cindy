// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { trackPointerDrag } from './pointerDrag';

function send(type: string, pointerId: number) {
  window.dispatchEvent(Object.assign(new Event(type), { pointerId }));
}

describe('trackPointerDrag', () => {
  it.each([
    ['pointerup', true],
    ['pointercancel', false],
  ])('ends once on %s with committed=%s and ignores other pointers', (type, committed) => {
    const onMove = vi.fn();
    const onEnd = vi.fn();
    trackPointerDrag(1, onMove, onEnd);
    send('pointermove', 2);
    send('pointercancel', 2);
    send('pointerup', 2);
    expect(onEnd).not.toHaveBeenCalled();
    send('pointermove', 1);
    send(type, 1);
    send('pointermove', 1);
    send('pointerup', 1);
    send('pointercancel', 1);
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onEnd.mock.calls).toEqual([[committed]]);
  });
});
