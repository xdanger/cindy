// Basis: Nara message ordering, pagination cursor resolution, device-link trim detection,
// and contiguous history reconciliation against live refreshes and `/clear`.
// Coverage gap: verifies `limit+1` probe pagination, `remoteRowsTrimmed` handling,
// missing-cursor fallback rejection, and preserving loaded older history across tail refreshes.
// Minimal failing input: exact page-size boundary, trimmed remote page, unknown `before` cursor
// returning newest rows, or tail refresh arriving while scrolled up in older history.
// Tier: unit
import { describe, expect, it } from 'vitest';
import {
  extractDeletedMessageIds,
  extractSessionClearedAt,
  filterStrictlyOlderMessages,
  findOldestMessageCursor,
  hasRemoteRowsTrimmed,
  mergeFreshLatestPage,
  mergeOlderMessages,
  parseMessageTimestamp,
  removeDeletedMessages,
  resolvePagedMessages,
  unwrapMessages,
} from './messageOrder';

describe('messageOrder', () => {
  it('parses ISO strings, epoch ms, and epoch seconds', () => {
    expect(parseMessageTimestamp('2026-11-28T22:00:00.000Z')).toBe(Date.parse('2026-11-28T22:00:00.000Z'));
    expect(parseMessageTimestamp(1_795_900_000_000)).toBe(1_795_900_000_000);
    expect(parseMessageTimestamp(1_795_900_000)).toBe(1_795_900_000_000);
    expect(parseMessageTimestamp('')).toBeNull();
    expect(parseMessageTimestamp(undefined)).toBeNull();
  });

  it('orders newest-first local-db:messages:list ISO payloads oldest-first and respects rowid ties', () => {
    const newestFirst = [
      { id: 'm4', rowid: 4, role: 'assistant', content: 'second answer', createdAt: '2026-11-28T22:02:00.000Z' },
      { id: 'm3', rowid: 3, role: 'user', content: 'second question', createdAt: '2026-11-28T22:01:00.000Z' },
      { id: 'm2', rowid: 2, role: 'assistant', content: 'first answer', createdAt: '2026-11-28T22:00:00.000Z' },
      { id: 'm1', rowid: 1, role: 'user', content: 'first question', createdAt: '2026-11-28T22:00:00.000Z' },
    ];

    const ordered = unwrapMessages(newestFirst);
    expect(ordered.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
  });

  it('reverses same-timestamp ties when newest-first input lacks rowid', () => {
    const newestFirstNoRowid = [
      { id: 'm3', role: 'assistant', content: 'reply', createdAt: '2026-11-28T22:05:00.000Z' },
      { id: 'm2', role: 'tool_result', content: 'ok', createdAt: '2026-11-28T22:00:00.000Z' },
      { id: 'm1', role: 'tool_use', content: 'run', createdAt: '2026-11-28T22:00:00.000Z' },
    ];

    expect(unwrapMessages(newestFirstNoRowid).map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
  });

  it('keeps already oldest-first payloads in order', () => {
    const oldestFirst = {
      messages: [
        { id: 'a', role: 'user', content: 'hi', createdAt: 1_795_900_000_000 },
        { id: 'b', role: 'assistant', content: 'hello', createdAt: 1_795_900_005_000 },
      ],
    };

    expect(unwrapMessages(oldestFirst).map((m) => m.id)).toEqual(['a', 'b']);
  });

  it('resolves paged messages using limit+1 probe and remoteRowsTrimmed metadata', () => {
    const makeRows = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        id: `m-${count - idx}`,
        rowid: count - idx,
        role: 'assistant',
        content: `msg-${count - idx}`,
        createdAt: 1000 + (count - idx) * 10,
      }));

    // Probe returned pageSize+1 -> drops oldest probe row and marks hasMoreOlder = true
    const hasMore = resolvePagedMessages(makeRows(5), 4, 5);
    expect(hasMore.hasMoreOlder).toBe(true);
    expect(hasMore.messages.map((m) => m.id)).toEqual(['m-2', 'm-3', 'm-4', 'm-5']);

    // Probe returned exact pageSize (not trimmed) -> reached beginning with zero extra round-trip
    const exactEnd = resolvePagedMessages(makeRows(4), 4, 5);
    expect(exactEnd.hasMoreOlder).toBe(false);
    expect(exactEnd.messages.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-3', 'm-4']);

    // Fewer rows than pageSize, but device-link trimmed the page -> still hasMoreOlder = true
    const trimmedRows = makeRows(2).map((r) => ({
      ...r,
      agentMeta: { remoteRowsTrimmed: true, remoteOriginalRowCount: 80 },
    }));
    expect(hasRemoteRowsTrimmed(trimmedRows)).toBe(true);
    const trimmed = resolvePagedMessages(trimmedRows, 4, 5);
    expect(trimmed.hasMoreOlder).toBe(true);
    expect(trimmed.messages.map((m) => m.id)).toEqual(['m-1', 'm-2']);
  });

  it('picks oldest persisted cursor and filters missing-cursor fallback rows', () => {
    const baseTs = 1_795_900_000_000;
    const cursor = findOldestMessageCursor([
      { clientId: 'opt-1', role: 'user', content: 'optimistic', createdAt: baseTs - 500 },
      { id: 'm-10', rowid: 10, role: 'user', content: 'persisted', createdAt: baseTs },
      { id: 'm-11', rowid: 11, role: 'assistant', content: 'reply', createdAt: baseTs + 1_000 },
    ]);
    expect(cursor).toEqual({ beforeId: 'm-10', beforeTs: baseTs, beforeRowid: 10 });

    const fallback = filterStrictlyOlderMessages(
      [
        { id: 'm-10', rowid: 10, role: 'user', content: 'dup', createdAt: baseTs },
        { id: 'm-11', rowid: 11, role: 'assistant', content: 'newer', createdAt: baseTs + 1_000 },
      ],
      cursor!,
    );
    expect(fallback.messages).toEqual([]);
    expect(fallback.rejectedNewerThanCursor).toBe(true);

    const valid = filterStrictlyOlderMessages(
      [
        { id: 'm-8', rowid: 8, role: 'user', content: 'older-1', createdAt: baseTs - 200 },
        { id: 'm-9', rowid: 9, role: 'assistant', content: 'older-2', createdAt: baseTs },
      ],
      cursor!,
    );
    expect(valid.messages.map((m) => m.id)).toEqual(['m-8', 'm-9']);
    expect(valid.rejectedNewerThanCursor).toBe(false);
  });

  it('prepends older messages without duplicates and preserves loaded history on contiguous refreshes', () => {
    const older = [
      { id: 'm-1', rowid: 1, role: 'user', content: 'one', createdAt: 100 },
      { id: 'm-2', rowid: 2, role: 'assistant', content: 'two', createdAt: 200 },
      { id: 'm-3', rowid: 3, role: 'user', content: 'dup', createdAt: 300 },
    ];
    const current = [
      { id: 'm-3', rowid: 3, role: 'user', content: 'three', createdAt: 300 },
      { id: 'm-4', rowid: 4, role: 'assistant', content: 'four', createdAt: 400 },
    ];
    const merged = mergeOlderMessages(older, current);
    expect(merged.addedCount).toBe(2);
    expect(merged.merged.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-3', 'm-4']);

    // Tail refresh overlaps with loaded m-1..m-4 and adds m-5 while preserving m-1..m-2 & reachedStart (false)
    const refreshed = mergeFreshLatestPage({
      prevMessages: merged.merged,
      prevHasMoreOlder: false,
      prevClearedAt: null,
      freshPage: [
        { id: 'm-3', rowid: 3, role: 'user', content: 'three', createdAt: 300 },
        { id: 'm-4', rowid: 4, role: 'assistant', content: 'four', createdAt: 400 },
        { id: 'm-5', rowid: 5, role: 'user', content: 'five', createdAt: 500 },
      ],
      freshHasMoreOlder: true,
      freshClearedAt: null,
    });
    expect(refreshed.preservedOlder).toBe(true);
    expect(refreshed.hasMoreOlder).toBe(false);
    expect(refreshed.messages.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-3', 'm-4', 'm-5']);

    // `/clear` changes clearedAt -> discards older history
    const clearedTs = extractSessionClearedAt({ clearedAt: '2026-11-30T10:00:00.000Z' });
    const afterClear = mergeFreshLatestPage({
      prevMessages: refreshed.messages,
      prevHasMoreOlder: false,
      prevClearedAt: null,
      freshPage: [{ id: 'm-6', rowid: 6, role: 'user', content: 'fresh', createdAt: 600 }],
      freshHasMoreOlder: false,
      freshClearedAt: clearedTs,
    });
    expect(afterClear.preservedOlder).toBe(false);
    expect(afterClear.hasMoreOlder).toBe(false);
    expect(afterClear.messages.map((m) => m.id)).toEqual(['m-6']);

    // Gap > 1 page (no overlap) -> replaces with fresh page and keeps hasMoreOlder = true
    const afterGap = mergeFreshLatestPage({
      prevMessages: refreshed.messages,
      prevHasMoreOlder: false,
      prevClearedAt: null,
      freshPage: [{ id: 'm-200', rowid: 200, role: 'user', content: 'far ahead', createdAt: 20_000 }],
      freshHasMoreOlder: true,
      freshClearedAt: null,
    });
    expect(afterGap.preservedOlder).toBe(false);
    expect(afterGap.hasMoreOlder).toBe(true);
    expect(afterGap.messages.map((m) => m.id)).toEqual(['m-200']);

    // Deleted message extraction and removal covers both clientId and clientIds
    const deleted = extractDeletedMessageIds({
      sessionId: 's1',
      clientId: 'c-1',
      clientIds: ['c-1', 'c-2'],
    });
    expect([...deleted]).toEqual(['c-1', 'c-2']);
    const remaining = removeDeletedMessages(
      [
        { id: 'm-1', clientId: 'c-1', role: 'user', content: 'del1' },
        { id: 'm-2', clientId: 'c-2', role: 'assistant', content: 'del2' },
        { id: 'm-3', clientId: 'c-3', role: 'user', content: 'keep' },
      ],
      deleted,
    );
    expect(remaining.map((m) => m.id)).toEqual(['m-3']);
  });
});
