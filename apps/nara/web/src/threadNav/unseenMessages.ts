import { useRef } from 'react';

export interface CountableRow {
  key: string;
  counts: boolean;
}

export function countRowsAfter(rows: readonly CountableRow[], seen: ReadonlySet<string>): number {
  let count = 0;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (seen.has(row.key)) break;
    if (row.counts) count += 1;
  }
  return count;
}

export function useUnseenMessages(
  threadId: string,
  rows: readonly CountableRow[],
  awayFromBottom: boolean,
): number {
  const seenRef = useRef<{ threadId: string; keys: ReadonlySet<string> } | null>(null);
  if (!awayFromBottom) {
    seenRef.current = null;
    return 0;
  }
  if (seenRef.current?.threadId !== threadId) {
    seenRef.current = { threadId, keys: new Set(rows.map((row) => row.key)) };
  }
  return countRowsAfter(rows, seenRef.current.keys);
}
