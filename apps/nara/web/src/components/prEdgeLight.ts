export const PR_EDGE_ORBIT_ANIMATION = 'nara-pr-orbit';

const LONG_SIDE_SHARE_OF_LAP = 0.407;
const SHORT_SIDE_SHARE_OF_LAP = 0.5 - LONG_SIDE_SHARE_OF_LAP;

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function edgeOrbitLapFractionNearest(
  pointerX: number,
  pointerY: number,
  width: number,
  height: number,
): number {
  if (width <= 0 || height <= 0) return 0;
  const across = clampUnit(pointerX / width);
  const down = clampUnit(pointerY / height);
  const toTop = down * height;
  const toBottom = (1 - down) * height;
  const toLeft = across * width;
  const toRight = (1 - across) * width;
  const nearest = Math.min(toTop, toBottom, toLeft, toRight);
  if (nearest === toTop) return LONG_SIDE_SHARE_OF_LAP * across;
  if (nearest === toBottom) return 0.5 + LONG_SIDE_SHARE_OF_LAP * (1 - across);
  if (nearest === toRight) return LONG_SIDE_SHARE_OF_LAP + SHORT_SIDE_SHARE_OF_LAP * down;
  return 0.5 + LONG_SIDE_SHARE_OF_LAP + SHORT_SIDE_SHARE_OF_LAP * (1 - down);
}

export function startEdgeOrbitAt(card: HTMLElement, lapFraction: number): void {
  if (typeof card.getAnimations !== 'function') return;
  for (const animation of card.getAnimations({ subtree: true })) {
    if ((animation as CSSAnimation).animationName !== PR_EDGE_ORBIT_ANIMATION) continue;
    const lapMs = Number(animation.effect?.getComputedTiming().duration);
    if (Number.isFinite(lapMs) && lapMs > 0) animation.currentTime = lapFraction * lapMs;
  }
}
