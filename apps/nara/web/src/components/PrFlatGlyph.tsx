import { memo } from 'react';
import type { PrStatusKind } from '@cindy/maker-shared';

const SHAPES: Readonly<Record<PrStatusKind, { lines: string; solid: string }>> = {
  open: {
    lines: 'M3.5 5.5v5M12.5 10.5V6a2 2 0 0 0-2-2H7.6M9.6 1.7 7.3 4l2.3 2.3',
    solid: '',
  },
  draft: {
    lines: 'M3.5 5.5v5',
    solid: 'M11.4 2.1h2.2v2.2h-2.2zM11.4 6.1h2.2v2.2h-2.2z',
  },
  merged: {
    lines: 'M3.5 5v6M3.5 5c.5 3 3 4.5 7 4.5',
    solid: '',
  },
  closed: {
    lines: 'M3.5 5.5v5M12.5 10.5V8.3M10.2 1.7l4.6 4.6M14.8 1.7l-4.6 4.6',
    solid: '',
  },
};

const NODES: Readonly<Record<PrStatusKind, ReadonlyArray<readonly [number, number]>>> = {
  open: [[3.5, 3.5], [3.5, 12.5], [12.5, 12.5]],
  draft: [[3.5, 3.5], [3.5, 12.5], [12.5, 12.5]],
  merged: [[3.5, 3.5], [3.5, 12.5], [12.5, 9.5]],
  closed: [[3.5, 3.5], [3.5, 12.5], [12.5, 12.5]],
};

export const PrFlatGlyph = memo(function PrFlatGlyph({
  state,
  size,
}: {
  state: PrStatusKind;
  size: number;
}) {
  const known = Object.hasOwn(SHAPES, state) ? state : 'open';
  const { lines, solid } = SHAPES[known];
  return (
    <svg
      className="nara-pr-flat"
      viewBox="0 0 16 16"
      width={size}
      height={size}
      data-shape={known}
      aria-hidden="true"
    >
      <path d={lines} />
      {solid && <path d={solid} className="nara-pr-flat-solid" />}
      {NODES[known].map(([cx, cy]) => (
        <circle
          key={`${cx}:${cy}`}
          cx={cx}
          cy={cy}
          r={known === 'merged' ? 2.4 : 1.9}
          className={known === 'merged' ? 'nara-pr-flat-solid' : undefined}
        />
      ))}
    </svg>
  );
});
