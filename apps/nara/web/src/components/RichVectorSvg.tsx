import { createElement, type CSSProperties } from 'react';
import { richVector, type RichNode, type RichPalette } from '@cindy/maker-shared/rich-answer';

export const RICH_ANSWER_PALETTE: RichPalette = {
  primary: 'var(--nara-fg)',
  secondary: 'var(--nara-fg-secondary)',
  tertiary: 'var(--nara-fg-muted)',
  success: 'var(--nara-green)',
  warning: 'var(--nara-amber)',
  danger: 'var(--nara-red)',
  border: 'var(--nara-border)',
};

export function RichVectorSvg({
  node,
  label,
  style,
  rawColors = false,
}: {
  node: RichNode;
  label?: string;
  style?: CSSProperties;
  rawColors?: boolean;
}) {
  const vector = richVector(node, RICH_ANSWER_PALETTE, { rawColors });
  return (
    <svg
      data-chat-rich-svg
      role="img"
      aria-label={label}
      viewBox={vector.viewBox}
      style={{ width: '100%', height: 'auto', display: 'block', fill: 'currentColor', ...style }}
    >
      {vector.shapes.map(({ type, props: { fill, stroke, ...props }, text, runs }, index) =>
        createElement(
          type,
          { ...props, style: { fill, stroke }, key: index },
          runs
            ? runs.map((run, at) => (
                <tspan key={at} style={run.fill ? { fill: run.fill } : undefined}>
                  {run.text}
                </tspan>
              ))
            : text,
        ),
      )}
    </svg>
  );
}
