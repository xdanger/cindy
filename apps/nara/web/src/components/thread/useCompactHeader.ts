import { useLayoutEffect, useState, type RefObject } from 'react';

const COMPACT_HEADER_WIDTH = 760;

export function useCompactHeader(
  headerRef: RefObject<HTMLElement | null>,
  enabled: boolean,
): boolean {
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!enabled || !header) return;
    const measure = () =>
      setCompact(header.clientWidth > 0 && header.clientWidth < COMPACT_HEADER_WIDTH);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => observer.disconnect();
  }, [headerRef, enabled]);
  return compact;
}
