import { createContext, useContext, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { prefersReducedMotion } from '../frameClock';
import { useI18n } from '../i18n';
import { useHorizontalScrollStrip } from '../useHorizontalScrollStrip';

/** The table is still being written: more rows or cells may follow. */
export const MarkdownTableGrowingContext = createContext(false);

/** Content widths, in ems, up to which a cell counts as a word, a phrase and a sentence. */
const WORD_EM = 10;
const PHRASE_EM = 14;
const SENTENCE_EM = 60;
const NARROW_CHAR_EM = 0.55;
const WIDE_CHAR_RE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;

function contentEm(node: unknown, room: number): number {
  if (!node || typeof node !== 'object') return 0;
  const { type, value, tagName, children } = node as {
    type?: unknown;
    value?: unknown;
    tagName?: unknown;
    children?: unknown;
  };
  if (tagName === 'img') return Infinity;
  let width = 0;
  if (type === 'text' && typeof value === 'string') {
    for (const char of value) {
      width += WIDE_CHAR_RE.test(char) ? 1 : NARROW_CHAR_EM;
      if (width > room) break;
    }
  } else if (Array.isArray(children)) {
    for (const child of children) {
      width += contentEm(child, room - width);
      if (width > room) break;
    }
  }
  return width;
}

/**
 * How much a cell may wrap, for markdown.css. Judged from the source rather than measured, so a
 * column's floor is right from the first paint and only moves when the content does.
 */
export function tableCellClass(node: unknown): string | undefined {
  const width = contentEm(node, SENTENCE_EM);
  if (width <= WORD_EM) return undefined;
  if (width <= PHRASE_EM) return 'is-phrase';
  return width <= SENTENCE_EM || width === Infinity ? 'is-sentence' : 'is-paragraph';
}

export function MarkdownTable({ children }: { children?: ReactNode }) {
  const { t } = useI18n();
  const growing = useContext(MarkdownTableGrowingContext);
  const { ref, edges, edgeClassName, onScroll } = useHorizontalScrollStrip<HTMLDivElement>(undefined, {
    wheel: false,
  });
  const scrollable = edges.left || edges.right;
  const page = (direction: -1 | 1) => {
    const box = ref.current;
    box?.scrollBy({
      left: direction * box.clientWidth * 0.7,
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
  };
  return (
    <div className={`nara-table-frame ${growing ? 'is-growing' : ''}`.trimEnd()}>
      <div className="nara-table-card">
        <div
          ref={ref}
          onScroll={onScroll}
          className={`nara-table-wrap ${edgeClassName}`.trimEnd()}
          role={scrollable ? 'group' : undefined}
          aria-label={scrollable ? t('thread.table') : undefined}
          tabIndex={scrollable ? 0 : undefined}
        >
          <table>{children}</table>
        </div>
        {/* Buttons for the mouse; to touch they are a hint only, and the keyboard scrolls the table itself. */}
        {scrollable && (
          <div className="nara-table-pagers" aria-hidden="true">
            <button type="button" tabIndex={-1} disabled={!edges.left} onClick={() => page(-1)}>
              <ChevronLeft size={14} />
            </button>
            <button type="button" tabIndex={-1} disabled={!edges.right} onClick={() => page(1)}>
              <ChevronRight size={14} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
