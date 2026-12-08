const WORKER_ROW_SEPARATOR = '\u0000worker\u0000';

export function workerRowKey(leadId: string, workerSessionId: string): string {
  return `${leadId}${WORKER_ROW_SEPARATOR}${workerSessionId}`;
}

export function parseRowKey(key: string): { threadId: string; workerSessionId: string | null } {
  const at = key.indexOf(WORKER_ROW_SEPARATOR);
  return at < 0
    ? { threadId: key, workerSessionId: null }
    : { threadId: key.slice(0, at), workerSessionId: key.slice(at + WORKER_ROW_SEPARATOR.length) };
}

export function pickThreadAfterRemoval(
  orderBefore: readonly string[] | null,
  orderNow: readonly string[] | null,
  removedId: string,
  isAvailable: (threadId: string) => boolean,
): string | null {
  if (!orderBefore || !orderNow || !orderBefore.includes(removedId)) return null;
  const remaining = orderNow.filter(
    (id) => parseRowKey(id).threadId !== removedId && isAvailable(id),
  );
  if (remaining.length === 0) return null;
  const available = new Set(remaining);
  const anchor = orderBefore.indexOf(removedId);
  const following = orderBefore.slice(anchor + 1).find((id) => available.has(id));
  if (following) return following;
  for (let index = anchor - 1; index >= 0; index -= 1) {
    if (available.has(orderBefore[index]!)) return orderBefore[index]!;
  }
  return remaining[0]!;
}
