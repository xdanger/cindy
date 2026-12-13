import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { loadKatex, loadedKatex, onKatexLoaded, type Katex } from '../katexLoader';

interface Drawing {
  tex: string;
  html: string;
}

const LINE_BLOCK_SELECTOR = 'p, li, td, th, h1, h2, h3, h4, h5, h6';

const heightBeforeTypeset = new WeakMap<HTMLElement, number>();

function typeset(katex: Katex, tex: string, display: boolean): string | null {
  try {
    return katex.renderToString(tex, { displayMode: display, throwOnError: true, trust: false, strict: 'ignore' });
  } catch {
    return null;
  }
}

export function MarkdownMath({
  tex,
  display,
  writing,
  onResized,
}: {
  tex: string;
  display: boolean;
  writing: boolean;
  onResized?: ((block: HTMLElement, grewBy: number) => void) | null;
}) {
  const [katex, setKatex] = useState(loadedKatex);
  useEffect(() => {
    if (katex) return;
    const unsubscribe = onKatexLoaded((loaded) => setKatex(() => loaded));
    loadKatex().catch(() => {});
    return unsubscribe;
  }, [katex]);

  const html = useMemo(() => (katex ? typeset(katex, tex, display) : null), [katex, tex, display]);
  const lastDrawing = useRef<Drawing | null>(null);
  if (html) lastDrawing.current = { tex, html };
  const shown: Drawing | null = html ? { tex, html } : writing ? lastDrawing.current : null;
  const shownHtml = shown?.html ?? null;

  const ref = useRef<HTMLElement | null>(null);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    const line = el?.parentElement?.closest<HTMLElement>(LINE_BLOCK_SELECTOR);
    if (display || !el || !line || shownHtml === null) return;
    const measure = () => {
      const room = line.clientWidth;
      const widest = Math.max(0, ...Array.from(el.querySelectorAll('.katex-base'), (base) => base.getBoundingClientRect().width));
      setWide(room > 0 && widest > room);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(line);
    return () => observer.disconnect();
  }, [shownHtml, display]);

  const showedSource = useRef(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const block = display ? el : (el.parentElement?.closest<HTMLElement>(LINE_BLOCK_SELECTOR) ?? el);
    if (shownHtml === null) {
      showedSource.current = true;
      heightBeforeTypeset.set(block, block.offsetHeight);
      return;
    }
    if (!showedSource.current) return;
    showedSource.current = false;
    const before = heightBeforeTypeset.get(block);
    if (before === undefined) return;
    const height = block.offsetHeight;
    heightBeforeTypeset.set(block, height);
    if (height !== before) onResized?.(block, height - before);
  }, [shownHtml, tex, display, onResized]);

  const setRef = (el: HTMLElement | null) => {
    ref.current = el;
  };
  const Tag = display ? 'div' : 'span';
  const className = display ? 'nara-math-block' : 'nara-math-inline';
  if (shown) {
    return (
      <Tag
        ref={setRef}
        className={wide ? `${className} is-wide` : className}
        data-math-source={shown.tex}
        dangerouslySetInnerHTML={{ __html: shown.html }}
      />
    );
  }
  return (
    <Tag ref={setRef} className={`${className} nara-math-source${writing ? ' is-writing' : ''}`} data-math-source={tex}>
      {tex}
    </Tag>
  );
}
