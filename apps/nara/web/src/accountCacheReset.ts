export type AccountCacheResetScope = 'auth' | 'user';

interface RegisteredReset {
  reset: () => void;
  scope: AccountCacheResetScope;
}

let activeAuthScope = '';
let activeUserScope = '';
const resetters = new Set<RegisteredReset>();

export function formatUserCacheScope(
  auth: { authenticated: boolean; region: string; user?: { id?: string | null } | null } | null | undefined,
): string {
  return auth?.authenticated ? JSON.stringify([auth.region, auth.user?.id ?? '']) : '';
}

export function registerAccountCacheReset(
  reset: () => void,
  options: { scope?: AccountCacheResetScope } = {},
): void {
  resetters.add({ reset, scope: options.scope ?? 'auth' });
}

export function clearAccountCaches(scope?: AccountCacheResetScope): void {
  for (const entry of [...resetters]) {
    if (scope && entry.scope !== scope) continue;
    entry.reset();
  }
}

export function syncAccountCacheScope(nextAuthScope: string, nextUserScope: string): void {
  const prevAuthScope = activeAuthScope;
  const prevUserScope = activeUserScope;
  if (prevAuthScope === nextAuthScope && prevUserScope === nextUserScope) return;
  activeAuthScope = nextAuthScope;
  activeUserScope = nextUserScope;
  const authChanged = Boolean(prevAuthScope && prevAuthScope !== nextAuthScope);
  const userChanged = Boolean(prevUserScope && prevUserScope !== nextUserScope);
  if (userChanged) {
    clearAccountCaches();
  } else if (authChanged) {
    clearAccountCaches('auth');
  }
}
