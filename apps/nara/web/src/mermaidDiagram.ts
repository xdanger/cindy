/**
 * Mermaid diagrams, for answer components and for `mermaid` code blocks in Markdown. The library
 * loads the first time a diagram is drawn.
 */
import { useEffect, useId, useRef, useState } from 'react';

type Mermaid = (typeof import('mermaid'))['default'];
type Repair = (typeof import('@cindy/maker-shared/mermaid-autofix'))['repairMermaidSource'];

interface MermaidTools {
  mermaid: Mermaid;
  repair: Repair;
}

let toolsLoading: Promise<MermaidTools> | null = null;

function loadMermaid(): Promise<MermaidTools> {
  if (!toolsLoading) {
    const started = Promise.all([import('mermaid'), import('@cindy/maker-shared/mermaid-autofix')]).then(
      ([mod, fix]) => ({ mermaid: mod.default, repair: fix.repairMermaidSource }),
    );
    toolsLoading = started;
    // A failed download is tried again by the next diagram drawn.
    started.catch(() => {
      if (toolsLoading === started) toolsLoading = null;
    });
  }
  return toolsLoading;
}

const systemDark = (): MediaQueryList | null =>
  typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;

/** Nara marks an explicit choice on the root element; with none, the system setting decides. */
function isDark(): boolean {
  const chosen = document.documentElement.getAttribute('data-theme');
  return chosen ? chosen === 'dark' : Boolean(systemDark()?.matches);
}

/** Follows the light / dark switch, whether the viewer flips it in Nara or in the system. */
function useDarkTheme(): boolean {
  const [dark, setDark] = useState(isDark);
  useEffect(() => {
    const update = () => setDark(isDark());
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const system = systemDark();
    system?.addEventListener('change', update);
    return () => {
      observer.disconnect();
      system?.removeEventListener('change', update);
    };
  }, []);
  return dark;
}

/**
 * Mermaid's own limit on a diagram's source. Past it Mermaid draws a notice in place of the
 * diagram instead of failing, so such a source is never handed over and stays readable as text.
 */
const MERMAID_MAX_SOURCE_CHARS = 50_000;

/**
 * Whether a diagram's source asks for a picture, as far as its text tells: an image node
 * (`img:`), or markup or a style in a label that loads one. Mermaid has the browser fetch such a
 * picture itself while it lays the diagram out, from whatever address the source gives and, for a
 * relative path, from the site the page came from: past the device's media route either way. A
 * diagram that asks for one is not drawn and reads as its source.
 *
 * This is the first of three checks. Image nodes are also looked for in what Mermaid parsed (a
 * quoted or escaped key reads the same there), and labels are stripped of picture markup when
 * drawn. A style written to slip past this one can still name an address; that reaches no further
 * than a Markdown picture in the same text already does.
 */
function namesPicture(source: string): boolean {
  return /<\s*(?:img|image|picture|source|video|audio|object|embed|iframe|link)\b|\bimg\b\s*["']?\s*:|\burl\s*\(/i.test(source);
}

/** Markup a label may not carry: each of these loads something from an address the label gives. */
const LABEL_FORBIDDEN_TAGS = ['style', 'img', 'image', 'picture', 'source', 'video', 'audio', 'object', 'embed', 'iframe', 'link'];

/** Whether any node of a parsed diagram is an image node. */
function hasPictureNode(diagram: unknown): boolean {
  try {
    const db = (diagram as { db?: { getData?: () => { nodes?: readonly { img?: unknown }[] } } }).db;
    return Boolean(db?.getData?.().nodes?.some((node) => Boolean(node?.img)));
  } catch {
    return false;
  }
}

/** The width Mermaid drew a diagram for, in px, read from the SVG it returned. */
export function mermaidNaturalWidth(svg: string): number | null {
  const width = /^<svg\b[^>]*\bstyle="[^"]*\bmax-width:\s*([\d.]+)px/.exec(svg)?.[1];
  const value = width ? Number(width) : Number.NaN;
  return Number.isFinite(value) && value > 0 ? value : null;
}

// Mermaid keeps one global configuration, so diagrams are drawn one at a time.
let mermaidQueue: Promise<unknown> = Promise.resolve();
// Each drawing gets its own element id: Mermaid removes whatever already carries the id it is
// given, which would take a diagram off the page while its replacement is drawn.
let drawings = 0;

async function drawMermaid(mermaid: Mermaid, id: string, source: string, dark: boolean): Promise<string> {
  mermaid.initialize({
    startOnLoad: false,
    maxTextSize: MERMAID_MAX_SOURCE_CHARS,
    // Labels are sanitized and cannot carry scripts, links or raw HTML.
    securityLevel: 'strict',
    theme: dark ? 'dark' : 'default',
    suppressErrorRendering: true,
    dompurifyConfig: { FORBID_TAGS: LABEL_FORBIDDEN_TAGS },
  });
  await mermaid.parse(source);
  if (hasPictureNode(await mermaid.mermaidAPI.getDiagramFromText(source))) throw new Error('picture');
  return (await mermaid.render(id, source)).svg;
}

export interface MermaidDrawing {
  /** The diagram of this exact source; null while it is not drawn yet or cannot be drawn. */
  svg: string | null;
  /** Still to be drawn for the current source and theme. */
  busy: boolean;
}

/**
 * Draws `text` as a diagram in the current theme. With `settleMs`, a changed source is drawn only
 * once it has stopped changing for that long, so one still being written is not drawn at every
 * step. After a theme switch the diagram of the other theme stays until the new one is ready.
 */
export function useMermaidSvg(text: string, settleMs = 0): MermaidDrawing {
  const baseId = `nara-mermaid-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const dark = useDarkTheme();
  const [drawn, setDrawn] = useState<{ text: string; dark: boolean; svg: string | null } | null>(null);
  const settleRef = useRef(settleMs);
  settleRef.current = settleMs;
  useEffect(() => {
    let alive = true;
    const source = text.trim();
    const done = (svg: string | null) => {
      if (alive) setDrawn({ text, dark, svg });
    };
    if (!source || source.length > MERMAID_MAX_SOURCE_CHARS || namesPicture(source)) {
      done(null);
      return;
    }
    const draw = () => {
      mermaidQueue = mermaidQueue
        .then(() => loadMermaid())
        .then(async ({ mermaid, repair }) => {
          if (!alive) return;
          const id = `${baseId}-${(drawings += 1)}`;
          try {
            done(await drawMermaid(mermaid, id, source, dark));
          } catch {
            // Common slips in model-written diagrams have deterministic repairs.
            const repaired = repair(source);
            if (!repaired || repaired === source) throw new Error('diagram');
            done(await drawMermaid(mermaid, id, repaired, dark));
          }
        })
        .catch(() => done(null));
    };
    const wait = settleRef.current;
    if (wait <= 0) {
      draw();
      return () => {
        alive = false;
      };
    }
    const timer = setTimeout(draw, wait);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [baseId, text, dark]);
  const sameText = drawn?.text === text;
  return { svg: sameText ? drawn.svg : null, busy: !(sameText && drawn.dark === dark) };
}
