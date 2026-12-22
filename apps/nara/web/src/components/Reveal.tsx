import { useEffect, useRef, useState, type ReactNode } from 'react';

const CLOSE_FALLBACK_MS = 260;
const OPEN_FALLBACK_MS = 400;

type RevealPhase = 'closed' | 'opening' | 'open' | 'closing';

export function Reveal({
  open,
  children,
  className,
  id,
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  const [phase, setPhase] = useState<RevealPhase>(open ? 'open' : 'closed');
  const rootRef = useRef<HTMLDivElement>(null);
  const wanted = useRef(open);

  if (wanted.current !== open) {
    wanted.current = open;
    setPhase(open ? 'opening' : 'closing');
  }

  useEffect(() => {
    if (phase !== 'opening' && phase !== 'closing') return;
    if (phase === 'opening') {
      void rootRef.current?.offsetHeight;
      rootRef.current?.classList.add('is-open');
    }
    const settled = phase === 'opening' ? 'open' : 'closed';
    const timer = window.setTimeout(
      () => setPhase(settled),
      phase === 'opening' ? OPEN_FALLBACK_MS : CLOSE_FALLBACK_MS,
    );
    return () => window.clearTimeout(timer);
  }, [phase]);

  if (phase === 'closed') return null;

  const state = phase === 'open' ? ' is-open is-settled' : '';
  return (
    <div
      ref={rootRef}
      id={id}
      className={`nara-reveal${state}${className ? ` ${className}` : ''}`}
      inert={!open}
    >
      <div className="nara-reveal-clip">{children}</div>
    </div>
  );
}
