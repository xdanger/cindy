// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findOccurrences, findRanges } from './findText';
import { dropRemovedPrompts, mergePrompts, parsePromptPage } from './promptIndex';
import { countRowsAfter } from './unseenMessages';

const entry = (clientId: string) => ({ clientId, preview: clientId });

describe('prompt index', () => {
  it('keeps the user’s own questions and drops answers and other senders', () => {
    const page = parsePromptPage({
      entries: [
        { id: 'a', isOwn: true, preview: ' hello\n there ' },
        { id: 'b', isOwn: true, isAnswer: true, preview: 'yes' },
        { id: 'c', isOwn: false, preview: 'peer' },
        { id: 'd', isOwn: true, preview: '', attachmentsOnly: true },
      ],
      hasMore: true,
      nextCursor: { id: 'a' },
    });
    expect(page.entries.map((item) => item.clientId)).toEqual(['a', 'd']);
    expect(page.entries[0]!.preview).toBe('hello there');
    expect(page.before).toEqual({ id: 'a' });
  });

  it('tells your shared messages from other members’ by account', () => {
    const shared = (id: string, sender: Record<string, unknown>, extra = {}) => ({
      id,
      isOwn: false,
      preview: id,
      sender: { sharedAuthorName: 'Name', ...sender },
      ...extra,
    });
    const page = {
      entries: [
        shared('mine', { sharedAuthorAccountId: 'me' }),
        shared('mine-from-phone', { sharedAuthorAccountId: 'me', sourceDevice: { name: 'Phone' } }),
        shared('theirs', { sharedAuthorAccountId: 'mei' }),
        shared('theirs-unnamed', { sharedAuthorAccountId: 'mei', sharedAuthorName: undefined }, { isOwn: true }),
        shared('automated', { sharedAuthorAccountId: 'me', automationOrigin: { scheduleId: 's' } }),
        shared('worker', { sharedAuthorAccountId: 'me' }, { orcaSource: 'worker' }),
        shared('no-account', {}),
      ],
    };
    expect(parsePromptPage(page, 'me').entries.map((item) => item.clientId)).toEqual(['mine', 'mine-from-phone']);
    expect(parsePromptPage(page, null).entries.map((item) => item.clientId)).toEqual(['theirs-unnamed']);
  });

  it('accepts the bare list of an older host', () => {
    expect(parsePromptPage([{ id: 'a', preview: 'x' }])).toMatchObject({ before: null });
    expect(() => parsePromptPage({ ok: false })).toThrow();
  });

  it('puts newly loaded prompts on the correct side of the index', () => {
    const merged = mergePrompts([entry('b'), entry('c')], [entry('a'), entry('b'), entry('c'), entry('d')]);
    expect(merged.map((item) => item.clientId)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('forgets prompts that a rewind removed but keeps unloaded ones', () => {
    const indexed = ['old', 'b', 'c'].map(entry);
    const messages = [{ id: 'b', clientId: 'b', role: 'user' as const, content: 'b' }];
    expect(dropRemovedPrompts(indexed, messages, [entry('b')]).map((item) => item.clientId)).toEqual(['old', 'b']);
  });
});

describe('unseen messages', () => {
  it('counts messages after the last seen row, not work rows or older pages', () => {
    const row = (key: string, counts = true) => ({ key, counts });
    const seen = new Set(['b']);
    expect(countRowsAfter([row('a'), row('b')], seen)).toBe(0);
    expect(countRowsAfter([row('a'), row('b'), row('w', false), row('c'), row('d')], seen)).toBe(2);
  });
});

describe('find in conversation', () => {
  beforeEach(() => {
    Range.prototype.getClientRects = vi.fn(() => [{}] as unknown as DOMRectList);
  });

  it('ignores case and does not overlap matches', () => {
    expect(findOccurrences('Aaaa', 'aa')).toEqual([0, 2]);
    expect(findOccurrences('text', '')).toEqual([]);
  });

  it('matches across inline marks but not across blocks or controls', () => {
    document.body.innerHTML =
      '<div data-transcript-key="1"><p>set<code>ting</code>s</p><p>set</p><p>tings</p><button>settings</button></div><p>settings</p>';
    const ranges = findRanges(document.body, 'settings');
    expect(ranges).toHaveLength(1);
    expect(ranges[0]!.toString()).toBe('settings');
  });
});
