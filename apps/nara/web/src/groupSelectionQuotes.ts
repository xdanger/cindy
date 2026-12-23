import { useCallback, useSyncExternalStore } from 'react';
import {
  clipBotGroupSelection,
  type BotGroupSelectionQuote,
} from '@cindy/maker-shared/botGroupChat';
import {
  extractCacheScope,
  isAccountScopeSigningOut,
  isGenerationStale,
  readInvalidationGenerations,
  registerAccountStoreInvalidator,
  type CacheInvalidationGenerations,
} from './scopedStorage';
import { readSelectionContent } from './selectionContent';

export type GroupSelectionQuotes = readonly BotGroupSelectionQuote[];

export type UpdateGroupSelectionQuotes = (
  change: (current: GroupSelectionQuotes) => GroupSelectionQuotes,
  expectedGenerations?: CacheInvalidationGenerations,
) => void;

const NO_QUOTES: GroupSelectionQuotes = [];
const drafts = new Map<
  string,
  { scope: string | null; generations: CacheInvalidationGenerations; quotes: GroupSelectionQuotes }
>();
const listeners = new Set<() => void>();

const notify = () => listeners.forEach((listener) => listener());

registerAccountStoreInvalidator('group-selection-quotes', (scope, onlyIfStale) => {
  for (const [key, draft] of drafts) {
    if (scope !== null && draft.scope !== scope) continue;
    if (onlyIfStale && !isGenerationStale(draft.generations, readInvalidationGenerations(draft.scope))) continue;
    drafts.delete(key);
  }
  notify();
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function useGroupSelectionQuotes(accountScope: string, groupId: string) {
  const key = JSON.stringify([accountScope, groupId]);
  const read = useCallback(() => drafts.get(key)?.quotes ?? NO_QUOTES, [key]);
  const quotes = useSyncExternalStore(subscribe, read, read);
  const captureGenerations = useCallback(
    () => readInvalidationGenerations(extractCacheScope(accountScope)),
    [accountScope],
  );
  const update = useCallback<UpdateGroupSelectionQuotes>(
    (change, expectedGenerations) => {
      const scope = extractCacheScope(accountScope);
      const current = readInvalidationGenerations(scope);
      if (isAccountScopeSigningOut(scope)) return;
      if (expectedGenerations && isGenerationStale(expectedGenerations, current)) return;
      const next = change(drafts.get(key)?.quotes ?? NO_QUOTES);
      if (next.length > 0) {
        drafts.set(key, { scope, generations: current, quotes: next });
      } else {
        drafts.delete(key);
      }
      notify();
    },
    [key, accountScope],
  );
  return { quotes, update, captureGenerations };
}

export function readGroupSelectionQuotes(root: Element, range: Range): BotGroupSelectionQuote[] {
  const quotes: BotGroupSelectionQuote[] = [];
  for (const body of root.querySelectorAll<HTMLElement>('[data-selection-quote-author]')) {
    if (!range.intersectsNode(body)) continue;
    const part = document.createRange();
    part.selectNodeContents(body);
    if (body.contains(range.startContainer)) part.setStart(range.startContainer, range.startOffset);
    if (body.contains(range.endContainer)) part.setEnd(range.endContainer, range.endOffset);
    if (part.collapsed) continue;
    const { text } = readSelectionContent(part, body);
    if (!text.trim()) continue;
    const authorName = body.dataset.selectionQuoteAuthor!;
    const previous = quotes.at(-1);
    if (previous?.authorName === authorName) previous.text += `\n${text}`;
    else quotes.push({ authorName, text });
  }
  return quotes.map((quote) => ({ ...quote, text: clipBotGroupSelection(quote.text) }));
}
