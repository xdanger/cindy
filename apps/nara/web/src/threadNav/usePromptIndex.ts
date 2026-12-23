import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { ViewerAccountContext } from '../viewerAccount';
import type { RawMessage } from '../types';
import type { TranscriptItem } from '../transcriptModel';
import {
  PROMPT_PAGE,
  dropRemovedPrompts,
  loadedPrompts,
  mergePrompts,
  parsePromptPage,
  type PromptEntry,
} from './promptIndex';

interface IndexState {
  threadId: string;
  viewerAccountId: string | null;
  entries: PromptEntry[];
  before: unknown;
  clearedAtMs: number | undefined;
}

export function usePromptIndex({
  threadId,
  items,
  messages,
  online,
  wanted,
}: {
  threadId: string;
  items: readonly TranscriptItem[];
  messages: readonly RawMessage[];
  online: boolean;
  wanted: boolean;
}): { prompts: PromptEntry[]; hasEarlier: boolean; loading: boolean; loadEarlier: () => void } {
  const viewerAccountId = useContext(ViewerAccountContext);
  const [index, setIndex] = useState<IndexState | null>(null);
  const [loading, setLoading] = useState(false);
  const requestRef = useRef(0);
  const current =
    index?.threadId === threadId && index.viewerAccountId === viewerAccountId ? index : null;

  const load = useCallback(
    async (from: IndexState | null) => {
      const request = ++requestRef.current;
      setLoading(true);
      try {
        const page = parsePromptPage(
          await api.readMessageNavIndex(threadId, {
            limit: PROMPT_PAGE,
            ...(from?.before ? { before: from.before } : {}),
            ...(from?.before && from.clearedAtMs !== undefined
              ? { clearedAtMs: from.clearedAtMs }
              : {}),
          }),
          viewerAccountId,
        );
        if (requestRef.current !== request) return;
        setIndex({
          threadId,
          viewerAccountId,
          entries: from
            ? [
                ...page.entries.filter(
                  (entry) => !from.entries.some((known) => known.clientId === entry.clientId),
                ),
                ...from.entries,
              ]
            : page.entries,
          before: page.before,
          clearedAtMs: page.clearedAtMs,
        });
      } catch {
      } finally {
        if (requestRef.current === request) setLoading(false);
      }
    },
    [threadId, viewerAccountId],
  );

  useEffect(() => {
    requestRef.current += 1;
    setLoading(false);
  }, [threadId, viewerAccountId]);

  useEffect(() => {
    if (wanted && online) void load(null);
  }, [wanted, online, load]);

  const loaded = useMemo(() => loadedPrompts(items, viewerAccountId), [items, viewerAccountId]);
  const prompts = useMemo(
    () =>
      current ? mergePrompts(dropRemovedPrompts(current.entries, messages, loaded), loaded) : loaded,
    [current, messages, loaded],
  );
  const loadEarlier = useCallback(() => {
    if (current?.before) void load(current);
  }, [current, load]);

  return { prompts, hasEarlier: Boolean(current?.before), loading, loadEarlier };
}
