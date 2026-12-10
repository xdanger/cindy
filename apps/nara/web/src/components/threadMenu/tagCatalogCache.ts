import type { TaskTag } from '@cindy/maker-shared';

let tagCatalogAuthScope = '';
let tagCatalogGeneration = 0;
const tagCatalogCache = new Map<string, TaskTag[]>();

function tagCatalogCacheKey(authScopeKey: string, executorId: string): string {
  return `${authScopeKey}\0${executorId}`;
}

export function syncTagCatalogAuthScope(authScopeKey: string): void {
  if (authScopeKey === tagCatalogAuthScope) return;
  tagCatalogAuthScope = authScopeKey;
  tagCatalogGeneration += 1;
  tagCatalogCache.clear();
}

export function getTagCatalogGeneration(): number {
  return tagCatalogGeneration;
}

export function getCachedTagCatalog(authScopeKey: string, executorId: string): TaskTag[] {
  if (!authScopeKey || authScopeKey !== tagCatalogAuthScope) return [];
  return tagCatalogCache.get(tagCatalogCacheKey(authScopeKey, executorId)) ?? [];
}

export function updateCachedTagCatalog(
  authScopeKey: string,
  executorId: string,
  tags: TaskTag[],
  expectedGeneration?: number,
): void {
  if (!authScopeKey || authScopeKey !== tagCatalogAuthScope) return;
  if (expectedGeneration !== undefined && expectedGeneration !== tagCatalogGeneration) return;
  tagCatalogCache.set(tagCatalogCacheKey(authScopeKey, executorId), tags);
}
