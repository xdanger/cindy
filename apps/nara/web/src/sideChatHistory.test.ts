import { describe, expect, it } from 'vitest';
import { HISTORY_WORK_ROLE } from './historyView';
import {
  hasMessageAfterBoundary,
  historyAfterBoundary,
  sideChatCreatedAtOf,
  sideChatHistoryBoundary,
} from './sideChatHistory';
import type { RawMessage } from './types';

const BOUNDARY = Date.parse('2026-12-01T10:00:00.000Z');

function message(id: string, createdAt: RawMessage['createdAt']): RawMessage {
  return { id, clientId: id, role: 'user', content: id, createdAt };
}

function work(id: string, startedAtMs: number, endedAtMs: number): RawMessage {
  return {
    id,
    clientId: `nara-history-work:${id}`,
    role: HISTORY_WORK_ROLE,
    createdAt: new Date(startedAtMs).toISOString(),
    content: {
      kind: 'history_work',
      key: id,
      summary: {
        firstMessageId: `${id}-first`,
        lastMessageId: `${id}-last`,
        revision: 'r1',
        startedAtMs,
        endedAtMs,
      },
    },
  };
}

describe('sideChatCreatedAtOf', () => {
  const iso = new Date(BOUNDARY).toISOString();
  it.each([
    [{ source: 'side-chat', createdAt: iso }, BOUNDARY],
    [{ source: 'desktop', sideChatPromoted: true, createdAt: BOUNDARY }, BOUNDARY],
    [{ sideChatPromoted: true, createdAt: iso }, BOUNDARY],
    [{ source: 'desktop', createdAt: iso }, undefined],
    [{ source: 'desktop', sideChatPromoted: false, createdAt: iso }, undefined],
    [{ source: 'side-chat' }, undefined],
    [{ source: 'side-chat', createdAt: 'not a date' }, undefined],
    [{ source: 'side-chat', createdAt: 0 }, undefined],
    [{ source: 'desktop', sideChatPromoted: true, parentSessionId: 'parent' }, undefined],
  ])('reads the follow-up cutoff only from a host creation time (%o)', (session, expected) => {
    expect(sideChatCreatedAtOf(session)).toBe(expected);
  });

  it('has no cutoff before the session is known', () => {
    expect(sideChatCreatedAtOf(null)).toBeUndefined();
    expect(sideChatCreatedAtOf(undefined)).toBeUndefined();
  });
});

describe('sideChatHistoryBoundary', () => {
  it('uses the recorded follow-up creation time, never the display timestamp', () => {
    expect(sideChatHistoryBoundary({ id: 't', sideChatCreatedAt: BOUNDARY })).toBe(BOUNDARY);
    expect(sideChatHistoryBoundary({ id: 't' })).toBeUndefined();
    expect(sideChatHistoryBoundary(null)).toBeUndefined();
  });

  it('keeps a cutoff confirmed by a session read after a list refresh drops it', () => {
    const confirmed = new Map([['t', BOUNDARY]]);
    expect(sideChatHistoryBoundary({ id: 't' }, confirmed)).toBe(BOUNDARY);
    expect(sideChatHistoryBoundary({ id: 'other' }, confirmed)).toBeUndefined();
    expect(sideChatHistoryBoundary({ id: 't', sideChatCreatedAt: BOUNDARY + 1 }, confirmed)).toBe(
      BOUNDARY + 1,
    );
  });
});

describe('hasMessageAfterBoundary', () => {
  it('reports whether any follow-up row remains visible', () => {
    expect(hasMessageAfterBoundary([], undefined)).toBe(false);
    expect(hasMessageAfterBoundary([message('parent', BOUNDARY - 1)], undefined)).toBe(true);
    expect(hasMessageAfterBoundary([message('parent', BOUNDARY - 1)], BOUNDARY)).toBe(false);
    expect(
      hasMessageAfterBoundary([message('parent', BOUNDARY - 1), message('q', BOUNDARY)], BOUNDARY),
    ).toBe(true);
  });
});

describe('historyAfterBoundary', () => {
  it('passes history through untouched without a cutoff', () => {
    const messages = [message('parent', BOUNDARY - 1), message('follow-up', BOUNDARY)];
    const result = historyAfterBoundary(messages, undefined);
    expect(result.messages).toBe(messages);
    expect(result.reachedBoundary).toBe(false);
  });

  it('hides inherited rows and keeps the follow-up from its first message onward', () => {
    const messages = [
      message('parent-iso', new Date(BOUNDARY - 60_000).toISOString()),
      message('parent-seconds', (BOUNDARY - 1_000) / 1000),
      message('first-question', new Date(BOUNDARY).toISOString()),
      message('reply', BOUNDARY + 5_000),
    ];
    const result = historyAfterBoundary(messages, BOUNDARY);
    expect(result.messages.map((m) => m.id)).toEqual(['first-question', 'reply']);
    expect(result.reachedBoundary).toBe(true);
  });

  it('keeps rows without a readable timestamp', () => {
    const messages = [message('parent', BOUNDARY - 1), message('unstamped', undefined)];
    expect(historyAfterBoundary(messages, BOUNDARY).messages.map((m) => m.id)).toEqual([
      'unstamped',
    ]);
  });

  it('drops folded work that ended before the cutoff and keeps work that reaches it', () => {
    const messages = [
      work('parent-work', BOUNDARY - 10_000, BOUNDARY - 1),
      message('first-question', BOUNDARY),
      work('spanning-work', BOUNDARY - 5_000, BOUNDARY + 2_000),
      work('follow-up-work', BOUNDARY, BOUNDARY + 9_000),
    ];
    const result = historyAfterBoundary(messages, BOUNDARY);
    expect(result.messages.map((m) => m.id)).toEqual([
      'first-question',
      'spanning-work',
      'follow-up-work',
    ]);
    expect(result.reachedBoundary).toBe(true);
  });

  it('keeps the same array and paging open while only follow-up rows are loaded', () => {
    const messages = [message('first-question', BOUNDARY), message('reply', BOUNDARY + 1)];
    const result = historyAfterBoundary(messages, BOUNDARY);
    expect(result.messages).toBe(messages);
    expect(result.reachedBoundary).toBe(false);
  });

  it('stops paging at the page that crosses the cutoff instead of reading parent pages', () => {
    const all = [
      ...Array.from({ length: 30 }, (_, idx) => message(`parent-${idx}`, BOUNDARY - 30_000 + idx * 1000)),
      ...Array.from({ length: 12 }, (_, idx) => message(`follow-up-${idx}`, BOUNDARY + idx * 1000)),
    ];
    const pageSize = 10;
    let loaded = all.slice(all.length - pageSize);
    let pagesRead = 1;
    const hostHasMore = () => all.indexOf(loaded[0]) > 0;
    while (hostHasMore() && !historyAfterBoundary(loaded, BOUNDARY).reachedBoundary) {
      const end = all.indexOf(loaded[0]);
      loaded = [...all.slice(Math.max(0, end - pageSize), end), ...loaded];
      pagesRead += 1;
    }
    expect(pagesRead).toBe(2);
    expect(hostHasMore()).toBe(true);
    expect(historyAfterBoundary(loaded, BOUNDARY).messages.map((m) => m.id)).toEqual(
      Array.from({ length: 12 }, (_, idx) => `follow-up-${idx}`),
    );
  });
});
