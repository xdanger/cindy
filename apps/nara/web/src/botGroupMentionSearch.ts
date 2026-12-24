import { useEffect, useMemo, useState } from 'react';
import type { BotGroupMemberView } from '@cindy/maker-shared/botGroupChat';
import { filterBotGroupMentionCandidates } from '@cindy/maker-shared/botGroupMentions';

type CreateSearch =
  (typeof import('@cindy/maker-shared/botGroupMemberSearch'))['createBotGroupMentionSearch'];

let loadedSearch: CreateSearch | null = null;
let searchLoading: Promise<CreateSearch> | null = null;

function loadMentionSearch(): Promise<CreateSearch> {
  if (!searchLoading) {
    const started = import('@cindy/maker-shared/botGroupMemberSearch').then((mod) => {
      if (!mod) throw new Error('Failed to fetch dynamically imported module');
      loadedSearch = mod.createBotGroupMentionSearch;
      return loadedSearch;
    });
    searchLoading = started;
    started.catch((error: unknown) => {
      console.warn('[nara-bot-group] mention search failed to load', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      if (searchLoading === started) searchLoading = null;
    });
  }
  return searchLoading;
}

export function preloadBotGroupMentionSearch(): void {
  loadMentionSearch().catch(() => undefined);
}

export function useBotGroupMentionSearch(
  members: readonly BotGroupMemberView[],
  contextIds: readonly string[],
  wanted: boolean,
): (query: string) => BotGroupMemberView[] {
  const [createSearch, setCreateSearch] = useState<CreateSearch | null>(() => loadedSearch);

  useEffect(() => {
    if (!wanted || createSearch) return undefined;
    let live = true;
    loadMentionSearch().then(
      (loaded) => {
        if (live) setCreateSearch(() => loaded);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [wanted, createSearch]);

  return useMemo(
    () =>
      createSearch
        ? createSearch(members, { contextIds })
        : (query: string) => filterBotGroupMentionCandidates(query, members),
    [createSearch, members, contextIds],
  );
}
