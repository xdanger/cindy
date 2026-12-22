import { useMemo, useRef, type MouseEvent, type PointerEvent } from 'react';

interface PointerSpot {
  rowId: string;
  x: number;
  y: number;
}

export function usePointerRow() {
  const spot = useRef<PointerSpot | null>(null);
  return useMemo(
    () => ({
      note(event: PointerEvent, rowId: string) {
        const { clientX: x, clientY: y } = event;
        if (spot.current && spot.current.x === x && spot.current.y === y) return;
        spot.current = { rowId, x, y };
      },
      slidUnder(event: MouseEvent, rowId: string): boolean {
        return event.detail > 0 && spot.current !== null && spot.current.rowId !== rowId;
      },
    }),
    [],
  );
}
