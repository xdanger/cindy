import { useCallback, useRef, type RefObject } from 'react';
import type { TranscriptItem } from '../../transcriptModel';
import type { MarkdownComposerHandle } from '../MarkdownComposer';

interface HistoryCursor {
  threadId: string;
  entries: readonly string[];
  index: number;
  shown: string;
}

export function collectSentPrompts(items: readonly TranscriptItem[]): string[] {
  const prompts: string[] = [];
  for (const item of items) {
    if (item.kind !== 'user' || item.sender || item.automationOrigin || item.followUpEvent) continue;
    if (item.hookSource || item.ghostDirective) continue;
    const text = item.text.trim();
    if (text && prompts[prompts.length - 1] !== text) prompts.push(text);
  }
  return prompts;
}

export function usePromptHistory({
  threadId,
  itemsRef,
  draftRef,
  blocked,
  composerRef,
}: {
  threadId: string;
  itemsRef: RefObject<readonly TranscriptItem[]>;
  draftRef: RefObject<string>;
  blocked: boolean;
  composerRef: RefObject<MarkdownComposerHandle | null>;
}): (event: KeyboardEvent) => boolean {
  const cursorRef = useRef<HistoryCursor | null>(null);
  return useCallback(
    (event) => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return false;
      if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
      const composer = composerRef.current;
      if (!composer) return false;
      const draft = draftRef.current;
      let cursor = cursorRef.current;
      if (!cursor || cursor.threadId !== threadId || cursor.shown !== draft) {
        cursorRef.current = null;
        if (event.key !== 'ArrowUp' || blocked || draft.trim()) return false;
        const entries = collectSentPrompts(itemsRef.current);
        if (entries.length === 0) return false;
        cursor = { threadId, entries, index: entries.length, shown: draft };
      } else if (!composer.isCaretAtEdge(event.key === 'ArrowUp' ? 'up' : 'down')) {
        return false;
      }
      const index = cursor.index + (event.key === 'ArrowUp' ? -1 : 1);
      if (index >= 0) {
        const shown = composer.replaceText(cursor.entries[index] ?? '');
        if (shown === null) return false;
        cursorRef.current = index < cursor.entries.length ? { ...cursor, index, shown } : null;
      }
      event.preventDefault();
      return true;
    },
    [blocked, composerRef, draftRef, itemsRef, threadId],
  );
}
