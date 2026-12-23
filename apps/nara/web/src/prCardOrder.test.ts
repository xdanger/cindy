import { describe, expect, it } from 'vitest';
import { arrangePrEntries, keepPrCardLayout, layOutPrCards } from './prCardOrder';
import { mostUrgentPrEntry, unreadBesidePrEntry } from './prSignal';
import type { ThreadPrEntry } from './prStatus';

function pr(prNumber: number, patch: Record<string, unknown> | null = {}): ThreadPrEntry {
  const id = { owner: 'acme', repo: 'app', prNumber };
  return {
    ref: { ...id, id: `r${prNumber}`, sessionId: 's1', url: '' },
    status: patch && { ...id, ok: true, status: 'open', ...patch },
  } as unknown as ThreadPrEntry;
}

const numbers = (entries: readonly ThreadPrEntry[]) => entries.map((entry) => entry.ref.prNumber);

describe('pull request card order', () => {
  it('keeps the shown order while held, with fresh values, and puts new requests last', () => {
    const held = layOutPrCards([pr(1), pr(2), pr(3)]);
    const next = [pr(9), pr(3, { conflicts: true }), pr(1)];
    const arranged = arrangePrEntries(next, keepPrCardLayout(held, next));
    expect(numbers(arranged)).toEqual([1, 3, 9]);
    expect(arranged[1]!.status).toMatchObject({ conflicts: true });
    expect(numbers(arrangePrEntries(next, layOutPrCards(next)))).toEqual([9, 3, 1]);
  });

  it('does not fold a card away while held', () => {
    const merged = { status: 'merged' };
    const before = [pr(1), pr(2, merged), pr(3, merged), pr(4, merged)];
    const after = [pr(1, merged), ...before.slice(1)];
    const held = layOutPrCards(before);
    expect(held.folded.size).toBe(0);
    expect(layOutPrCards(after).folded.size).toBe(2);
    expect(keepPrCardLayout(held, after).folded.size).toBe(0);
  });

  it('names the request that speaks for the task only when it is not already first', () => {
    const conflict = pr(4, { conflicts: true });
    const calm = [pr(1), pr(2), pr(3)];
    expect(layOutPrCards([...calm, conflict]).showsLead).toBe(true);
    expect(layOutPrCards([conflict, ...calm]).showsLead).toBe(false);
    expect(layOutPrCards([pr(1), conflict]).showsLead).toBe(false);
    expect(mostUrgentPrEntry([...calm, conflict])).toBe(conflict);
  });

  it('counts unread requests beside a lead that looks fine, not beside one that already asks for help', () => {
    const ready = pr(1, { mergeState: 'CLEAN' });
    const conflict = pr(2, { conflicts: true });
    const unread = pr(3, null);
    expect(unreadBesidePrEntry([ready, unread], ready)).toBe(1);
    expect(unreadBesidePrEntry([conflict, unread], conflict)).toBe(0);
    expect(unreadBesidePrEntry([ready], ready)).toBe(0);
  });
});
