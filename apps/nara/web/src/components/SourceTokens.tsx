/**
 * Source text in syntax colours, shared by the file viewer and Markdown code blocks: how one
 * coloured line is drawn, and the colours of a short text that may still be growing.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { SOURCE_CHUNK_LINES, highlightSource, type SourceLine } from '../fileHighlight';

/** One coloured line as nodes: a run in the text colour is bare text, any other a span. */
export function sourceTokenNodes(tokens: SourceLine): ReactNode[] {
  return tokens.map((token, index) =>
    token.color || token.italic || token.bold || token.underline ? (
      <span
        key={index}
        style={{
          color: token.color,
          fontStyle: token.italic ? 'italic' : undefined,
          fontWeight: token.bold ? 600 : undefined,
          textDecoration: token.underline ? 'underline' : undefined,
        }}
      >
        {token.content}
      </span>
    ) : (
      token.content
    ),
  );
}

/** The colours of one line, kept with the text they were worked out for. */
export interface ColoredLine {
  text: string;
  tokens: SourceLine;
}

/** A text that keeps changing is coloured again no sooner than this after the last time. */
const RECOLOR_MIN_INTERVAL_MS = 150;

function sameTokens(a: SourceLine, b: SourceLine): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.content !== y.content ||
      x.color !== y.color ||
      x.italic !== y.italic ||
      x.bold !== y.bold ||
      x.underline !== y.underline
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Colours for `lines`, by line index; a line is coloured when its entry's text is that line's.
 *
 * Made for text that grows while it is read (a reply being written): lines keep their colours
 * while the text changes around them, and the text is coloured again at most once per interval,
 * which lengthens with the text so a long block does not cost more per second than a short one.
 */
export function useSourceColors(lines: readonly string[], lang: string | null): readonly (ColoredLine | undefined)[] {
  const [colored, setColored] = useState<{ lang: string; rows: readonly (ColoredLine | undefined)[] } | null>(null);
  const linesRef = useRef(lines);
  const requestRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!lang) return;
    const controller = new AbortController();
    const { signal } = controller;
    let running = false;
    let changedSince = false;
    let lastRun: number | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const run = () => {
      timer = null;
      running = true;
      changedSince = false;
      lastRun = Date.now();
      const runLines = linesRef.current;
      const finished = () => {
        running = false;
        if (changedSince && !signal.aborted) request();
      };
      // One run at a time, and a run is left to finish when the text changes under it: its
      // colours go only to lines that still read the same.
      void highlightSource({
        lang,
        lines: runLines,
        signal,
        onChunk: (chunkIndex, chunk) => {
          if (signal.aborted) return;
          const start = chunkIndex * SOURCE_CHUNK_LINES;
          setColored((prev) => {
            const before = prev?.lang === lang ? prev.rows : [];
            let rows: (ColoredLine | undefined)[] | null = null;
            chunk.forEach((tokens, offset) => {
              const index = start + offset;
              const text = runLines[index] ?? '';
              const old = before[index];
              // An unchanged line keeps its entry, so only lines that changed are drawn again.
              if (old && old.text === text && sameTokens(old.tokens, tokens)) return;
              rows ??= before.slice();
              rows[index] = { text, tokens };
            });
            return rows ? { lang, rows } : prev;
          });
        },
      }).then(finished, finished);
    };
    const request = () => {
      if (running) {
        changedSince = true;
        return;
      }
      if (timer !== null) return;
      const wait =
        lastRun === null ? 0 : lastRun + Math.max(RECOLOR_MIN_INTERVAL_MS, linesRef.current.length) - Date.now();
      if (wait <= 0) run();
      else timer = setTimeout(run, wait);
    };
    requestRef.current = request;
    return () => {
      controller.abort();
      if (timer !== null) clearTimeout(timer);
      requestRef.current = null;
    };
  }, [lang]);

  useEffect(() => {
    linesRef.current = lines;
    requestRef.current?.();
  }, [lang, lines]);

  return lang && colored?.lang === lang ? colored.rows : NO_ROWS;
}

const NO_ROWS: readonly (ColoredLine | undefined)[] = [];
