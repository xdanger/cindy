import { describe, expect, it } from 'vitest';
import { parseMessageTimestamp, unwrapMessages } from './messageOrder';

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
});
