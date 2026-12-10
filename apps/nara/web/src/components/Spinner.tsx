import type { CSSProperties } from 'react';
import { Loader2 } from 'lucide-react';

export interface SpinnerProps {
  size?: number;
  strokeWidth?: number;
  className?: string;
  style?: CSSProperties;
}

export function Spinner({ size = 14, strokeWidth, className, style }: SpinnerProps) {
  return (
    <span
      className={className ? `nara-spin ${className}` : 'nara-spin'}
      style={style}
      aria-hidden="true"
    >
      <Loader2 size={size} strokeWidth={strokeWidth} />
    </span>
  );
}
